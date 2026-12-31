"""One site, several databases.

Free databases are small, so the states are kept in more than one. Each database is served by its own
deployment of this app, next to it (a page makes many database trips, so the server must be close). People use
one site only: this one. Every /api request is looked at first:

  * it is about states of one database only: answered there (here, or passed on unchanged to that database's
    deployment, REMOTE_SITES);
  * it is about states of several (the state list, a search, "all states", a map tile on a border between
    states of two databases): answered by each, and the answers joined into one.

Which database a request is about comes from the ids in it, because ids carry their state: water bodies,
boundaries and layer features of state block b (b = id // 10,000,000: Bihar 0, Maharashtra 1, Telangana 2,
Madhya Pradesh 3, see tools/add_state.py) and datasets with id // 1000 = b belong to the database of that
state; rows made online in another database (plans, surveys, photos, assignments, interventions) are numbered
from that database's own `online_from` (1,000,000,000 in the first, 1,100,000,000 in the next, ...). Sign-in is shared: every deployment has the same JWT secret and the same users
(copied on every change, `replicate_user`).
"""
from __future__ import annotations

import asyncio
import json
import logging
import math
import re
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from functools import lru_cache
from typing import Any, Callable
from urllib.parse import parse_qs, urlencode

from . import mvt
from .config import get_settings

log = logging.getLogger("jaljeevika")

BLOCK = 10_000_000              # ids of one state (water bodies, boundaries, layer features, the state itself)
DATASET_BLOCK = 1_000           # dataset ids of one state
REMOTE_ID_BASE = 1_000_000_000  # rows made online in the other databases start here
ONLINE_SPAN = 100_000_000       # ... each database its own range: online_from .. online_from + ONLINE_SPAN
TIMEOUT_S = 55                  # below Vercel's 60 s limit of this function
EXPORT_PHASE = 10 ** 12         # export cursor: values from here on page through the other database


@dataclass(frozen=True)
class Remote:
    url: str
    states: frozenset
    database_url: str = ""
    bboxes: tuple = ()          # [west, south, east, north] of each of its states (map tiles)
    online_from: int = REMOTE_ID_BASE   # its rows made online are numbered from here (cloud ids-from)

    @property
    def blocks(self) -> frozenset:
        return frozenset(s // BLOCK for s in self.states)


@lru_cache(maxsize=4)
def _parse(raw: str) -> tuple[Remote, ...]:
    if not raw.strip():
        return ()
    out = []
    for r in json.loads(raw):
        out.append(Remote(url=r["url"].rstrip("/"), states=frozenset(int(s) for s in r["states"]),
                          database_url=r.get("database_url", ""), bboxes=tuple(tuple(b) for b in r.get("bboxes", [])),
                          online_from=int(r.get("online_from", REMOTE_ID_BASE))))
    return tuple(out)


def remotes() -> tuple[Remote, ...]:
    return _parse(get_settings().remote_sites)


# ---------------------------------------------------------------------------
# who holds what (None = this database)
# ---------------------------------------------------------------------------
def owner_of_block(b: int) -> Remote | None:
    return next((r for r in remotes() if b in r.blocks), None)


def owner_of_id(i: int) -> Remote | None:
    """A water body, boundary, layer feature or state id."""
    return owner_of_block(i // BLOCK)


def owner_of_dataset(i: int) -> Remote | None:
    return owner_of_block(i // DATASET_BLOCK)


def owner_of_online(i: int) -> Remote | None:
    """A plan, cluster, survey, photo, assignment or intervention made online (each other database has its own
    range of numbers)."""
    return next((r for r in remotes() if r.online_from <= i < r.online_from + ONLINE_SPAN), None)


def _ints(values: list[str]) -> list[int]:
    out = []
    for v in values:
        for p in v.split(","):
            p = p.strip()
            if p.lstrip("-").isdigit():
                out.append(int(p))
    return out


UNIT_KEYS = ("state", "state_id", "district", "district_id", "block", "block_id", "village", "village_id",
             "panchayat", "ids")
# the most specific place named decides (a part of "Bihar + Maharashtra" names both states and one district)
LEVELS = (("village", "village_id"), ("panchayat",), ("block", "block_id"), ("district", "district_id"), ("state", "state_id"))
DATASET_KEYS = ("datasets", "dataset_id")
ONLINE_KEYS = ("cluster", "cluster_plan")


HINTS = ((UNIT_KEYS, owner_of_id), (DATASET_KEYS, owner_of_dataset), (ONLINE_KEYS, owner_of_online))


def site_query(q: dict[str, list[str]], site) -> dict | None:
    """The request as one database gets it when it is asked together with others: only its own states, districts,
    datasets, ... (so a state's numbers are the same alone and together); None when it holds none of them."""
    out = dict(q)
    deepest = next((keys for keys in LEVELS if any(_ints(q.get(k, [])) for k in keys)), ())
    for keys, owner in HINTS:
        for k in keys:
            ids = _ints(q.get(k, []))
            if not ids:
                continue
            mine = [i for i in ids if owner(i) is site]
            if not mine:
                if keys is UNIT_KEYS and k not in deepest and k != "ids":
                    out.pop(k, None)               # a wider level naming only other databases' units: not here
                    continue
                return None
            out[k] = [",".join(str(i) for i in mine)]
    return out


def owners_in_query(q: dict[str, list[str]]) -> set:
    """Databases the ids of a request belong to (empty: the request names none)."""
    owners: set = set()
    for keys in LEVELS:
        ids = [i for k in keys for i in _ints(q.get(k, []))]
        if ids:
            owners |= {owner_of_id(i) for i in ids}
            break
    owners |= {owner_of_id(i) for i in _ints(q.get("ids", []))}
    for k in DATASET_KEYS:
        owners |= {owner_of_dataset(i) for i in _ints(q.get(k, []))}
    for k in ONLINE_KEYS:
        owners |= {owner_of_online(i) for i in _ints(q.get(k, []))}
    return owners


# ---------------------------------------------------------------------------
# what to do with a request
# ---------------------------------------------------------------------------
@dataclass
class Plan:
    kind: str                                   # local | remote | merge | refuse
    site: Remote | None = None
    merge: str | None = None
    sites: list = field(default_factory=list)   # merge: None (here) and remotes
    status: int = 200
    message: str = ""


LOCAL = Plan("local")
ID_PATHS = [
    (re.compile(r"^/api/water-bodies/(\d+)(/.*)?$"), owner_of_id),
    (re.compile(r"^/api/admin-units/(\d+)$"), owner_of_id),
    (re.compile(r"^/api/state-packs/(\d+)/"), owner_of_id),
    (re.compile(r"^/api/tiles/layers/(\d+)/"), owner_of_dataset),
    (re.compile(r"^/api/datasets/(\d+)(/.*)?$"), owner_of_dataset),
    (re.compile(r"^/api/(?:cluster-plans|clusters|surveys|photos|interventions|assignments)/(\d+)(/.*)?$"), owner_of_online),
    (re.compile(r"^/api/analytics/cluster-jobs/(\d+)(/.*)?$"), owner_of_online),
]
# drawn boundaries are all kept in this database (019_drawn_boundary.sql)
LOCAL_ONLY = ("/api/auth/", "/api/users", "/api/saved-queries", "/api/boundaries", "/api/health", "/api/docs", "/api/redoc",
              "/api/openapi.json", "/api/datasets/upload", "/api/water-bodies/recompute")
# answered by every database and joined, when the request names no state (or states of several databases)
MERGED_GET = {
    "/api/states": "units", "/api/districts": "units", "/api/blocks": "units", "/api/villages": "units",
    "/api/panchayats": "units", "/api/admin-units/search": "search", "/api/admin-units/outlines": "outlines",
    "/api/meta": "meta", "/api/layers": "datasets", "/api/datasets": "datasets", "/api/state-packs": "packs",
    "/api/assignments": "concat", "/api/cluster-plans": "plans", "/api/surveys/points": "features",
    "/api/cluster-plans/parts": "parts",
    "/api/water-bodies": "list", "/api/candidate-water-bodies": "list", "/api/water-bodies/near-road": "list",
    "/api/water-bodies/stats": "stats", "/api/water-bodies/breakdown": "breakdown",
    "/api/water-bodies/by-type": "by_type", "/api/water-bodies/extent": "extent", "/api/export": "export",
    "/api/analytics/locations": "locations", "/api/analytics/cluster-jobs": "plans",
}
TILE = re.compile(r"^/api/tiles/(waterbodies|admin|analytics)/(\d+)/(\d+)/(\d+)\.pbf$")
NOT_ACROSS = "Choose states that are planned together (this works for the states of one region at a time)."


def _in_order(owners) -> list:
    """This database first, then the others in REMOTE_SITES order: the same order on every request (a paged list
    or an export goes through the databases one after the other)."""
    return ([None] if None in owners else []) + [r for r in remotes() if r in owners]


def plan(method: str, path: str, q: dict[str, list[str]], body: bytes = b"") -> Plan:
    rs = remotes()
    if not rs or not path.startswith("/api/") or path.startswith(LOCAL_ONLY):
        return LOCAL
    for rx, owner in ID_PATHS:
        m = rx.match(path)
        if m:
            r = owner(int(m.group(1)))
            return Plan("remote", site=r) if r else LOCAL
    if method == "POST" and path == "/api/assignments":
        return _split_assignments(body)
    if method == "POST" and path == "/api/cluster-plans/import":
        return _route_plan_file(body)
    if path.startswith("/api/admin-units/at/"):
        return Plan("merge", merge="concat", sites=[None, *rs])
    owners = owners_in_query(q)
    if len(owners) == 1:
        r = next(iter(owners))
        return Plan("remote", site=r) if r else LOCAL
    m = TILE.match(path)
    if m:
        sites = _in_order(owners) if owners else _tile_sites(*map(int, m.groups()[1:]))
        if len(sites) == 1:
            return Plan("remote", site=sites[0]) if sites[0] else LOCAL
        return Plan("merge", merge="tile", sites=sites)
    if method == "GET" and path in MERGED_GET:
        return Plan("merge", merge=MERGED_GET[path], sites=_in_order(owners) if owners else [None, *rs])
    if owners:                               # e.g. cluster planning across two databases
        return Plan("refuse", status=422, message=NOT_ACROSS)
    return LOCAL


def _first_point(g):
    """A [lon, lat] of a GeoJSON geometry (its first coordinate)."""
    c = (g or {}).get("coordinates")
    while isinstance(c, list) and c and isinstance(c[0], list):
        c = c[0]
    return c if isinstance(c, list) and len(c) >= 2 and all(isinstance(v, (int, float)) for v in c[:2]) else None


def _owners_at(points: list) -> set:
    """Databases holding these points: the database of the state whose outline holds a point (this database keeps
    the outline of every state it lists, also those another database answers for), else the other database whose
    states' boxes hold it (boxes of neighbouring states overlap: outlines first)."""
    from . import db
    rows = db.fetch_all(
        """SELECT p.n, (SELECT u.id FROM admin_unit u WHERE u.level = 'state'
                          AND ST_Intersects(u.geom, ST_SetSRID(ST_MakePoint(p.x, p.y), 4326)) LIMIT 1) AS state
           FROM unnest(%(x)s::float8[], %(y)s::float8[]) WITH ORDINALITY AS p(x, y, n)""",
        {"x": [pt[0] for pt in points], "y": [pt[1] for pt in points]})
    out: set = set()
    for r in rows:
        if r["state"] is not None:
            out.add(owner_of_id(r["state"]))
            continue
        lon, lat = points[r["n"] - 1][:2]
        out.add(next((x for x in remotes() if any(b[0] <= lon <= b[2] and b[1] <= lat <= b[3] for b in x.bboxes)), None))
    return out


def _route_plan_file(body: bytes) -> Plan:
    """A plan file / a plan made in the browser: saved in the database of its ponds (by their app ids, else by
    where they are); a plan over states of two databases is refused (plan one region at a time)."""
    try:
        feats = (json.loads(body or b"{}").get("package") or {}).get("features") or []
    except (ValueError, AttributeError):
        return LOCAL
    wbs = [f for f in feats if isinstance(f, dict) and (f.get("properties") or {}).get("layer") == "waterbody"]
    owners = {owner_of_id(int(w["properties"]["waterbody_id"])) for w in wbs
              if str((w.get("properties") or {}).get("waterbody_id") or "").isdigit()}
    if not owners:
        pts = [pt for pt in (_first_point(w.get("geometry")) for w in wbs) if pt]
        owners = _owners_at(pts[:500]) if pts else set()
    if len(owners) > 1:
        return Plan("refuse", status=422, message=NOT_ACROSS)
    r = next(iter(owners), None)
    return Plan("remote", site=r) if r else LOCAL


def _split_assignments(body: bytes) -> Plan:
    try:
        ids = json.loads(body or b"{}").get("waterbody_ids") or []
    except ValueError:
        return LOCAL
    owners = {owner_of_id(int(i)) for i in ids if str(i).lstrip("-").isdigit()}
    if len(owners) <= 1:
        r = next(iter(owners), None)
        return Plan("remote", site=r) if r else LOCAL
    return Plan("merge", merge="assign", sites=_in_order(owners))


# ---------------------------------------------------------------------------
# map tiles: which databases have states under this tile
# ---------------------------------------------------------------------------
def tile_bbox(z: int, x: int, y: int) -> tuple[float, float, float, float]:
    n = 2 ** z

    def lat(t):
        return math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * t / n))))
    return x / n * 360 - 180, lat(y + 1), (x + 1) / n * 360 - 180, lat(y)


_local_boxes: list = []


def _boxes_here() -> list:
    """Boxes of the states held here (read once; states are added rarely)."""
    if not _local_boxes:
        from . import db
        rows = db.fetch_all("SELECT id, bbox FROM admin_unit WHERE level = 'state' AND bbox IS NOT NULL")
        _local_boxes.extend(tuple(r["bbox"]) for r in rows if owner_of_id(r["id"]) is None)
    return _local_boxes


def _tile_sites(z: int, x: int, y: int) -> list:
    w, s, e, n = tile_bbox(z, x, y)
    pad = (e - w) / 16                        # clusters and labels reach a little past the tile's edge

    def hits(boxes):
        return any(b[0] <= e + pad and b[2] >= w - pad and b[1] <= n + pad and b[3] >= s - pad for b in boxes)
    try:
        here = hits(_boxes_here())
    except Exception:                         # noqa: BLE001 - no boxes known: ask here as well
        here = True
    sites = ([None] if here else []) + [r for r in remotes() if not r.bboxes or hits(r.bboxes)]
    return sites or [None]


# ---------------------------------------------------------------------------
# joining answers
# ---------------------------------------------------------------------------
def _keep(items: list, owner: Callable[[int], Any], site, key: str = "id") -> list:
    """Items a database returned that it really holds (an unloaded copy of another database's state may remain)."""
    return [i for i in items if not isinstance(i, dict) or i.get(key) is None or owner(int(i[key])) is site]


def _sum(a, b):
    if a is None:
        return b
    if b is None:
        return a
    if isinstance(a, bool) or isinstance(b, bool):
        return bool(a) or bool(b)
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a + b
    if isinstance(a, dict) and isinstance(b, dict):
        return {k: _sum(a.get(k), b.get(k)) for k in {**a, **b}}
    return a


def merge_stats(parts: list[dict]) -> dict:
    out: dict = {}
    for p in parts:
        out = _sum(out, p) if out else dict(p)
    known = [p for p in parts if p.get("total")]
    n_area = sum((p.get("total") or 0) - (p.get("area_unknown") or 0) for p in known)
    out["avg_area_ha"] = (sum(p.get("total_area_ha") or 0 for p in known) / n_area) if n_area else None
    big = [p["largest"] for p in parts if p.get("largest")]
    small = [p["smallest"] for p in parts if p.get("smallest")]
    out["largest"] = max(big, key=lambda r: r["area_ha"]) if big else None
    out["smallest"] = min(small, key=lambda r: r["area_ha"]) if small else None
    regions = [p.get("region_area_ha") for p in parts if p.get("region_area_ha") is not None]
    out["region_area_ha"] = sum(regions) if regions else None
    return out


def merge_breakdown(parts: list[dict]) -> dict:
    rows: dict = {}
    for p in parts:
        for r in p.get("rows") or []:
            if r["id"] in rows:                # a unit both databases count ponds in (a border)
                rows[r["id"]] = {**rows[r["id"]], "count": rows[r["id"]]["count"] + r["count"],
                                 "area_ha": (rows[r["id"]]["area_ha"] or 0) + (r["area_ha"] or 0)}
            else:
                rows[r["id"]] = r
    level = next((p.get("level") for p in parts if p.get("level")), None)
    return {"level": level, "rows": sorted(rows.values(), key=lambda r: (-r["count"], r["name"] or "")),
            "unassigned": sum(p.get("unassigned") or 0 for p in parts)}


def merge_by_type(parts: list[list]) -> list:
    by: dict = {}
    for p in parts:
        for r in p:
            t = by.setdefault(r["type"], {"type": r["type"], "count": 0, "area_ha": 0.0})
            t["count"] += r["count"]
            t["area_ha"] += r.get("area_ha") or 0
    return sorted(by.values(), key=lambda r: -r["count"])[:30]


def merge_extent(parts: list) -> list | None:
    boxes = [p for p in parts if p]
    if not boxes:
        return None
    return [min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes)]


SORT_KEYS: dict[str, Callable[[dict], tuple]] = {
    "id": lambda r: (r["id"],),
    "area_desc": lambda r: (r.get("area_ha") is None, -(r.get("area_ha") or 0), r["id"]),
    "area_asc": lambda r: (r.get("area_ha") is None, r.get("area_ha") or 0, r["id"]),
    "road_asc": lambda r: (r.get("road_dist_m") is None, r.get("road_dist_m") or 0, r["id"]),
    "village": lambda r: (r.get("village") is None, r.get("village") or "", r["id"]),
}
LIST_MAX = 5000                               # rows asked of each database to join one page
LOC_MAX = 2000                                # the same for /analytics/locations (its pages are at most this long)


def merge_list(parts: list[dict], sort: str, limit: int, offset: int) -> dict:
    items = sorted((i for p in parts for i in p.get("items") or []), key=SORT_KEYS.get(sort, SORT_KEYS["id"]))
    out = {k: v for k, v in parts[0].items() if k not in ("items",)}
    out.update({"total": sum(p.get("total") or 0 for p in parts),
                "total_area_ha": sum(p.get("total_area_ha") or 0 for p in parts),
                "limit": limit, "offset": offset, "items": items[offset:offset + limit]})
    return out


LOC_SORT: dict[str, Callable[[dict], Any]] = {
    "name": lambda r: (r.get("name") or "").lower(), "count": lambda r: r.get("water_bodies") or 0,
    "area": lambda r: r.get("area_ha") or 0, "avg": lambda r: r.get("avg_area_ha") or 0,
    "state": lambda r: (r.get("state") or "").lower(), "district": lambda r: (r.get("district") or "").lower(),
    "block": lambda r: (r.get("block") or "").lower(), "villages": lambda r: r.get("villages") or 0,
}


def merge_locations(parts: list[dict], sort: str, direction: str, limit: int, offset: int) -> dict:
    """/analytics/locations answered by several databases: locations are whole units of one database (ids carry
    their state), so rows are joined and ordered as each database orders its own, and the totals add up."""
    rows = [r for p in parts for r in p.get("rows") or []]
    rows.sort(key=lambda r: r["id"])                                                   # ties: by id, as each database does
    rows.sort(key=LOC_SORT.get(sort, LOC_SORT["count"]), reverse=direction != "asc")  # (a stable sort keeps the tie order)

    def add(key: str, fields: tuple[str, ...]) -> dict:
        out = {f: sum((p.get(key) or {}).get(f) or 0 for p in parts) for f in fields}
        return out
    totals = add("totals", ("locations", "water_bodies", "area_ha", "area_acres"))
    vil = [(p.get("totals") or {}).get("villages") for p in parts]
    totals["villages"] = None if all(v is None for v in vil) else sum(v or 0 for v in vil)
    strategies = {p.get("strategy") for p in parts}
    out = {k: v for k, v in parts[0].items() if k not in ("rows",)}
    out.update(rows=rows[offset:offset + limit], limit=limit, offset=offset, total=sum(p.get("total") or 0 for p in parts),
               totals=totals, scope=add("scope", ("locations", "water_bodies", "area_ha", "area_acres")),
               level_available=any(p.get("level_available") for p in parts),
               strategy=strategies.pop() if len(strategies) == 1 else "mixed", ms=max((p.get("ms") or 0) for p in parts))
    return out


def merge_meta(parts: list[dict]) -> dict:
    out = dict(parts[0])
    counts: dict = {}
    for p in parts:
        for cat, c in (p.get("dataset_counts") or {}).items():
            cur = counts.setdefault(cat, {"category": cat, "active": 0, "total": 0})
            cur["active"] += c.get("active") or 0
            cur["total"] += c.get("total") or 0
    types: dict = {}
    for p in parts:
        for t in p.get("waterbody_types") or []:
            types[t["type"]] = types.get(t["type"], 0) + t["count"]
    out["dataset_counts"] = counts
    out["waterbody_types"] = [{"type": k, "count": v} for k, v in sorted(types.items(), key=lambda kv: -kv[1])][:40]
    return out


# ---------------------------------------------------------------------------
# the middleware
# ---------------------------------------------------------------------------
PASS_HEADERS = ("content-type", "cache-control", "x-cache", "x-export-next", "x-export-done", "content-disposition",
                "retry-after")


@dataclass
class Answer:
    status: int
    headers: dict
    body: bytes

    def json(self):
        return json.loads(self.body or b"null")


def _forward(site: Remote, method: str, path: str, query: str, headers: dict, body: bytes) -> Answer:
    req = urllib.request.Request(site.url + path + (f"?{query}" if query else ""), data=body if body else None,
                                 method=method)
    for k in ("authorization", "content-type", "accept"):
        if headers.get(k):
            req.add_header(k, headers[k])
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_S) as r:
            return Answer(r.status, {k.lower(): v for k, v in r.headers.items()}, r.read())
    except urllib.error.HTTPError as e:
        return Answer(e.code, {k.lower(): v for k, v in e.headers.items()}, e.read())
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        log.warning("other database's site unreachable: %s", e)
        return Answer(503, {"content-type": "application/json", "retry-after": "5"},
                      json.dumps({"detail": "Part of the data is not reachable right now. Please try again in a moment.",
                                  "busy": True}).encode())


class Federation:
    """ASGI middleware: answers here, passes on, or asks several databases and joins (see the module text)."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or not remotes():
            return await self.app(scope, receive, send)
        method, path = scope["method"], scope["path"]
        query = scope.get("query_string", b"").decode()
        q = parse_qs(query, keep_blank_values=True)
        body = b""
        if method in ("POST", "PATCH", "PUT", "DELETE"):
            body = await _read_body(receive)
        p = plan(method, path, q, body)
        if p.kind == "local":
            return await self.app(scope, _replay(body), send)
        headers = {k.decode().lower(): v.decode() for k, v in scope.get("headers", [])}
        if p.kind == "refuse":
            return await _send(send, Answer(p.status, {"content-type": "application/json"},
                                            json.dumps({"detail": p.message}).encode()))
        if p.kind == "remote":
            a = await asyncio.to_thread(_forward, p.site, method, path, query, headers, body)
            return await _send(send, a)
        a = await self._merge(p, scope, method, path, q, headers, body)
        return await _send(send, a)

    # -- one call per database ------------------------------------------------
    async def _ask(self, site, scope, method, path, q, headers, body=b"") -> Answer:
        query = urlencode(q, doseq=True)
        if site is None:
            return await self._local(scope, method, path, query, body)
        return await asyncio.to_thread(_forward, site, method, path, query, headers, body)

    async def _local(self, scope, method, path, query, body) -> Answer:
        sub = dict(scope)
        sub["method"], sub["path"], sub["raw_path"] = method, path, path.encode()
        sub["query_string"] = query.encode()
        sub["headers"] = [(k, v) for k, v in scope.get("headers", []) if k.lower() not in (b"accept-encoding",
                                                                                              b"content-length")]
        out: dict = {"status": 500, "headers": {}, "body": bytearray()}

        async def capture(msg):
            if msg["type"] == "http.response.start":
                out["status"] = msg["status"]
                out["headers"] = {k.decode().lower(): v.decode() for k, v in msg.get("headers", [])}
            elif msg["type"] == "http.response.body":
                out["body"] += msg.get("body", b"")
        await self.app(sub, _replay(body), capture)
        return Answer(out["status"], out["headers"], bytes(out["body"]))

    async def _all(self, sites, scope, method, path, qs, headers, body=b"") -> list[Answer]:
        return list(await asyncio.gather(*(self._ask(s, scope, method, path, qq, headers, body)
                                           for s, qq in zip(sites, qs))))

    async def _merge(self, p: Plan, scope, method, path, q, headers, body) -> Answer:
        kind = p.merge
        pairs = [(s, site_query(q, s)) for s in p.sites] if kind != "assign" else [(s, q) for s in p.sites]
        pairs = [(s, sq) for s, sq in pairs if sq is not None] or [(p.sites[0], q)]
        sites, qs = [s for s, _ in pairs], [sq for _, sq in pairs]
        if kind == "list":
            limit, offset = int((q.get("limit") or ["50"])[0]), int((q.get("offset") or ["0"])[0])
            if offset + limit > LIST_MAX:
                return _json(422, {"detail": "This page is too far down the list: narrow the filters (choose a state "
                                             "or a district) to go further."})
            qs = [{**sq, "offset": ["0"], "limit": [str(offset + limit)]} for sq in qs]
        elif kind == "locations":
            limit, offset = int((q.get("limit") or ["50"])[0]), int((q.get("offset") or ["0"])[0])
            if offset + limit > LOC_MAX:     # each database is asked for the first offset + limit rows (at most LOC_MAX)
                return _json(422, {"detail": "These locations come from several databases and only the first "
                                             f"{LOC_MAX:,} can be listed together: choose a state to see more."})
            qs = [{**sq, "offset": ["0"], "limit": [str(offset + limit)]} for sq in qs]
        elif kind == "export":
            return await self._export(sites, qs, scope, path, q, headers)
        elif kind == "assign":
            ids = json.loads(body).get("waterbody_ids") or []
            parts = []
            for s in sites:
                sub = json.dumps({**json.loads(body), "waterbody_ids": [i for i in ids if owner_of_id(int(i)) is s]})
                parts.append(await self._ask(s, scope, method, path, {}, headers, sub.encode()))
            bad = next((a for a in parts if a.status >= 400), None)
            return bad or _json(201, {"assigned": sum(a.json().get("assigned", 0) for a in parts)})

        answers = await self._all(sites, scope, method, path, qs, headers)
        bad = next((a for a in answers if a.status >= 400), None)
        if bad:
            return bad
        if kind == "tile":
            return Answer(200, {"content-type": "application/vnd.mapbox-vector-tile",
                                "cache-control": answers[0].headers.get("cache-control", "private, max-age=120")},
                          mvt.merge([a.body for a in answers]))
        parts = [a.json() for a in answers]
        if kind == "units":
            data = sorted((u for part, s in zip(parts, sites) for u in _keep(part, owner_of_id, s)),
                          key=lambda u: (u.get("name") or "").lower())
        elif kind == "search":                      # one list ranked as each database ranks its own
            limit = int((q.get("limit") or ["20"])[0])
            needle = (q.get("q") or [""])[0].strip().lower()
            levels = ["state", "district", "block", "panchayat", "village"]
            hits = [u for part, s in zip(parts, sites) for u in _keep(part, owner_of_id, s)]
            data = sorted(hits, key=lambda u: ((u.get("name") or "").lower() != needle,
                                               not (u.get("name") or "").lower().startswith(needle),
                                               levels.index(u["level"]) if u.get("level") in levels else 9,
                                               u.get("name") or ""))[:max(1, min(limit, 50))]
        elif kind == "outlines":
            by = {u["id"]: u for part in parts for u in part}
            data = [by[i] for i in dict.fromkeys(_ints(q.get("ids", []))) if i in by]
        elif kind == "datasets":
            data = sorted((d for part, s in zip(parts, sites) for d in _keep(part, owner_of_dataset, s)),
                          key=lambda d: (d.get("category") or "", d.get("name") or ""))
        elif kind == "packs":
            data = {**parts[0], "states": [st for part, s in zip(parts, sites)
                                           for st in _keep(part.get("states") or [], owner_of_id, s)]}
        elif kind == "parts":                      # a large selection over states of several databases
            data = {"total": sum(x.get("total") or 0 for x in parts), "limit": parts[0].get("limit"),
                    "outside": sum(x.get("outside") or 0 for x in parts),
                    "parts": sorted((pt for x in parts for pt in x.get("parts") or []),
                                    key=lambda pt: (pt.get("state") or "~", pt.get("district") or "~", pt.get("block") or ""))}
        elif kind == "plans":
            data = sorted((x for part in parts for x in part), key=lambda x: str(x.get("created_at") or ""), reverse=True)
        elif kind == "features":
            data = {"type": "FeatureCollection", "features": [f for part in parts for f in part.get("features") or []]}
        elif kind == "concat":
            data = [x for part in parts for x in part]
        elif kind == "meta":
            data = merge_meta(parts)
        elif kind == "stats":
            data = merge_stats(parts)
        elif kind == "breakdown":
            data = merge_breakdown(parts)
        elif kind == "by_type":
            data = merge_by_type(parts)
        elif kind == "extent":
            data = merge_extent(parts)
        elif kind == "list":
            data = merge_list(parts, (q.get("sort") or [_default_sort(path)])[0],
                              int((q.get("limit") or ["50"])[0]), int((q.get("offset") or ["0"])[0]))
        elif kind == "locations":
            for part, s in zip(parts, sites):                 # an unloaded copy of another database's state may remain
                part["rows"] = _keep(part.get("rows") or [], owner_of_id, s)
            data = merge_locations(parts, (q.get("sort") or ["count"])[0], (q.get("dir") or ["desc"])[0],
                                   int((q.get("limit") or ["50"])[0]), int((q.get("offset") or ["0"])[0]))
        else:
            data = parts[0]
        return _json(200, data)

    async def _export(self, sites, qs, scope, path, q, headers) -> Answer:
        """Export pages: this database's water bodies first, then each other database's (the cursor says which:
        after_id below EXPORT_PHASE pages here, k * EXPORT_PHASE + n pages through database k)."""
        part = (q.get("part") or ["all"])[0]
        if part in ("head", "tail"):
            return await self._ask(sites[0], scope, "GET", path, qs[0], headers)
        if part == "count":
            answers = await self._all(sites, scope, "GET", path, qs, headers)
            bad = next((a for a in answers if a.status >= 400), None)
            if bad:
                return bad
            js = [a.json() for a in answers]
            return _json(200, {**js[0], "count": sum(j.get("count") or 0 for j in js)})
        if part != "body":
            return _json(422, {"detail": "Export these states page by page (the export page does this)."})
        after = int((q.get("after_id") or ["0"])[0])
        k, n = divmod(after, EXPORT_PHASE)
        if k >= len(sites):
            return _json(422, {"detail": "This export page does not exist: start the export again."})
        a = await self._ask(sites[k], scope, "GET", path, {**qs[k], "after_id": [str(n)], "first": ["1" if after == 0 else "0"]},
                            headers)
        if a.status >= 400:
            return a
        nxt, done = a.headers.get("x-export-next", ""), a.headers.get("x-export-done", "1") == "1"
        if done and k + 1 < len(sites):
            nxt, done = str((k + 1) * EXPORT_PHASE), False       # the next database, from its start
        elif nxt:
            nxt = str(k * EXPORT_PHASE + int(nxt))
        return Answer(200, {**a.headers, "x-export-next": nxt, "x-export-done": "1" if done else "0"}, a.body)


def _default_sort(path: str) -> str:
    return "road_asc" if path.endswith("near-road") else "area_desc"


def _json(status: int, data) -> Answer:
    return Answer(status, {"content-type": "application/json"},
                  json.dumps(data, ensure_ascii=False, separators=(",", ":"), default=str).encode())


async def _read_body(receive) -> bytes:
    out = bytearray()
    while True:
        msg = await receive()
        out += msg.get("body", b"")
        if not msg.get("more_body"):
            return bytes(out)


def _replay(body: bytes):
    sent = False

    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.disconnect"}
    return receive


async def _send(send, a: Answer) -> None:
    headers = [(k.encode(), v.encode()) for k, v in a.headers.items() if k in PASS_HEADERS]
    headers.append((b"content-length", str(len(a.body)).encode()))
    if "x-export-next" in a.headers:
        headers.append((b"access-control-expose-headers", b"X-Export-Next, X-Export-Done"))
    await send({"type": "http.response.start", "status": a.status, "headers": headers})
    await send({"type": "http.response.body", "body": a.body})


# ---------------------------------------------------------------------------
# one login everywhere
# ---------------------------------------------------------------------------
def replicate_user(user_id: int) -> None:
    """Copy one user (same id, email, password, role, active) into every other database, so a person signed in
    here is the same person there. Called after every change of a user."""
    rs = [r for r in remotes() if r.database_url]
    if not rs:
        return
    import psycopg
    from psycopg import sql

    from . import db
    row = db.fetch_one("SELECT * FROM app_user WHERE id = %s", (user_id,))
    if not row:
        return
    for r in rs:
        with psycopg.connect(r.database_url, prepare_threshold=None, connect_timeout=15) as c:
            have = {x[0] for x in c.execute(
                "SELECT column_name FROM information_schema.columns WHERE table_name = 'app_user'")}
            cols = [k for k in row if k in have]
            c.execute(sql.SQL("INSERT INTO app_user ({}) VALUES ({}) ON CONFLICT (id) DO UPDATE SET {}").format(
                sql.SQL(", ").join(map(sql.Identifier, cols)), sql.SQL(", ").join(sql.Placeholder() * len(cols)),
                sql.SQL(", ").join(sql.SQL("{0} = EXCLUDED.{0}").format(sql.Identifier(k)) for k in cols if k != "id")),
                [json.dumps(row[k]) if isinstance(row[k], (dict, list)) else row[k] for k in cols])
            c.execute("SELECT setval(pg_get_serial_sequence('app_user', 'id'), greatest((SELECT max(id) FROM app_user), 1))")
