"""Cluster planning: group nearby water bodies into work clusters.

Method (transparent, on metric coordinates):

1. **Neighbourhood grouping** (PostGIS ST_ClusterDBSCAN on each water body's
   representative point). Two water bodies are in the same group when they
   are linked by a chain of neighbours no more than `radius_m` apart, and a
   group needs at least `min_size` members. Water bodies without enough
   neighbours stay *unclustered* (they are reported, never hidden).
   With `within` set, groups never cross that admin boundary (block by
   default), so every cluster belongs to one block team. `village`: one
   village per cluster, named after it, to send a team village by village.
2. **Limits** (cluster_engine.py, the same code as the browser planner): a group
   larger than `max_size` or wider than `max_span_m` is cut into compact parts
   until every cluster keeps both limits; a part left under `min_size` joins a
   neighbouring part or is reported as unclustered. Optionally, unclustered
   water bodies within `attach_m` of a cluster with room join it.

Each cluster gets a suggested visit order (nearest-neighbour route from the
member closest to a road, shortened with 2-opt). Distances are straight-line.
"""
from __future__ import annotations

from collections import Counter
from typing import Any

from pydantic import BaseModel, Field, model_validator

from .. import db
from ..units import acres
from ..filters import WaterbodyFilter, build_where
from . import cluster_engine as eng

MAX_INPUT = 30_000          # water bodies per clustering run (keeps a run under a few seconds)
MAX_LEFT_LISTED = 5_000     # unclustered water bodies returned for the map / list (largest first)
MAX_VILLAGES = 1500         # villages returned with a preview, the ones with most water first (a district has up to about 2,000)

def village_stats(rows: list[dict], members: list[list[int]]) -> tuple[list[dict], int]:
    """The villages of the clustered water bodies, for the village charts: how many water bodies, how much water area and
    where (the mean position). Water bodies outside every village make one row per block. Largest water area first, at
    most MAX_VILLAGES; the second figure is how many villages there are in all."""
    acc: dict[tuple, dict] = {}
    for c in members:
        for i in c:
            r = rows[i]
            v = acc.setdefault((r["vil"], None if r["vil"] is not None else r["blk"]), {
                "id": r["vil"], "blks": [], "ponds": 0, "area_ha": 0.0, "x": 0.0, "y": 0.0})
            v["blks"].append(r["blk"])
            v["ponds"] += 1
            v["area_ha"] += r["a"] or 0.0
            v["x"] += r["lon"]
            v["y"] += r["lat"]
    out = [{"id": v["id"], "block_id": _mode(v["blks"]), "ponds": v["ponds"], "area_ha": v["area_ha"],
            "lon": v["x"] / v["ponds"], "lat": v["y"] / v["ponds"]} for v in acc.values()]
    out.sort(key=lambda v: (-v["area_ha"], -v["ponds"], v["id"] or 0, v["block_id"] or 0))
    return out[:MAX_VILLAGES], len(out)
WITHIN = {"none": "0", "district": "coalesce(w.calc_district_id, -1)",
          "block": "coalesce(w.calc_block_id, -1)", "panchayat": "coalesce(w.calc_panchayat_id, -1)",
          "village": "coalesce(w.calc_village_id, -1)"}


class ClusterParams(BaseModel):
    radius_m: float = Field(1000, ge=50, le=20_000, description="max distance between neighbouring water bodies")
    min_size: int = Field(3, ge=2, le=200, description="minimum water bodies per cluster")
    max_size: int | None = Field(25, ge=2, le=2000, description="split clusters larger than this")
    max_span_m: float | None = Field(None, ge=200, le=100_000, description="split clusters wider than this")
    within: str = Field("block", pattern="^(none|district|block|panchayat|village)$")
    attach_m: float | None = Field(None, ge=50, le=10_000,
                                   description="add an unclustered water body to the nearest cluster within this distance that has room")
    min_area_ha: float | None = Field(None, ge=0, le=1e9,
                                      description="a cluster whose water bodies add up to less than this is dropped (its water "
                                                  "bodies are listed as not clustered, reason 'area')")

    @model_validator(mode="after")
    def _check(self):
        if self.max_size is not None and self.max_size < self.min_size:
            raise ValueError("max_size must be at least min_size")
        return self


class TooMany(ValueError):
    pass


def _mode(values) -> Any:
    """Most common non-null value, the smallest on a tie (PostgreSQL's mode())."""
    c = Counter(v for v in values if v is not None)
    return min(c, key=lambda v: (-c[v], v)) if c else None


def utm_srid(lon: float | None, lat: float | None = None) -> int | None:
    """WGS 84 / UTM zone containing this longitude (EPSG:326xx north, 327xx south)."""
    if lon is None:
        return None
    zone = min(max(int((lon + 180) // 6) + 1, 1), 60)
    return (32700 if lat is not None and lat < 0 else 32600) + zone


def compute(flt: WaterbodyFilter, p: ClusterParams, summary: bool = False) -> dict[str, Any]:
    """Clusters for the filtered water bodies. `summary`: counts and lengths only (no outlines,
    no unclustered list), for comparing settings."""
    wh = build_where(flt)
    head = db.fetch_one(f"SELECT count(*) AS n, avg(ST_X(w.rep_point)) AS lon, avg(ST_Y(w.rep_point)) AS lat "
                        f"FROM waterbody w WHERE {wh.sql}", wh.params)
    n_in = head["n"]
    if n_in > MAX_INPUT:
        raise TooMany(f"{n_in:,} water bodies match these filters. Cluster planning works on up to "
                      f"{MAX_INPUT:,} at a time: select a district or block, or add criteria (e.g. area, road distance).")
    # metres in the UTM zone of the planned area: one fixed zone for every state is 2 % out in
    # Maharashtra with Bihar's UTM 45N (Bihar itself stays in 45N, so its plans are unchanged)
    srid = utm_srid(head["lon"], head["lat"]) or int(db.fetch_one("SELECT jj_setting('distance_srid') AS s")["s"])
    rows = db.fetch_all(
        f"""
        WITH base AS (
            SELECT w.id, w.analysis_area_ha AS a, w.road_dist_m AS road, w.calc_district_id AS dist,
                   w.calc_block_id AS blk, w.calc_village_id AS vil, {WITHIN[p.within]} AS part,
                   ST_X(w.rep_point) AS lon, ST_Y(w.rep_point) AS lat,
                   ST_Transform(w.rep_point, %(srid)s::int) AS pm
            FROM waterbody w WHERE {wh.sql}
        )
        SELECT id, a, road, dist, blk, vil, part, lon, lat, ST_X(pm) AS x, ST_Y(pm) AS y,
               ST_ClusterDBSCAN(pm, eps := %(eps)s, minpoints := %(minp)s) OVER (PARTITION BY part) AS gid
        FROM base ORDER BY id
        """,
        {**wh.params, "eps": p.radius_m, "minp": p.min_size, "srid": srid},
    )
    # indices into rows, which are in id order: every list below stays in id order
    X, Y = [r["x"] for r in rows], [r["y"] for r in rows]
    road, part = [r["road"] for r in rows], [r["part"] for r in rows]
    lim = eng.Limits(p.min_size, p.max_size, p.max_span_m)
    groups: dict[tuple, list[int]] = {}
    few: list[int] = []
    for i, r in enumerate(rows):
        if r["gid"] is None:
            few.append(i)
        else:
            groups.setdefault((r["part"], r["gid"]), []).append(i)
    members: list[list[int]] = []
    cut: list[int] = []
    for g in groups.values():
        kept, left = eng.settle_small(eng.split_to_limits(g, X, Y, lim), X, Y, lim)
        members += kept
        cut += left
    members = sorted((sorted(c) for c in members), key=lambda c: c[0])
    left = sorted(few + cut)
    if p.attach_m and members and left:
        left = eng.attach(members, left, X, Y, part, p.attach_m, lim)
        members = [sorted(c) for c in members]
    few_set = set(few)
    area_set: set[int] = set()
    if p.min_area_ha:        # too little water between them: not worth a team's trip (after attaching, which adds area)
        kept = []
        for c in members:
            if sum(rows[i]["a"] or 0 for i in c) >= p.min_area_ha:
                kept.append(c)
            else:
                area_set.update(c)
        members = kept
        left = sorted(left + sorted(area_set))

    clusters = []
    for c in members:
        order, route = eng.visit_order(c, X, Y, road)
        area = [rows[i]["a"] for i in c if rows[i]["a"] is not None]
        rd = [road[i] for i in c if road[i] is not None]
        clusters.append({
            "wb_count": len(c), "total_area_ha": sum(area) if area else None,
            "avg_road_dist_m": sum(rd) / len(rd) if rd else None,
            "span_m": eng.span(c, X, Y), "route_m": route,
            "villages": len({rows[i]["vil"] for i in c} - {None}),
            "_vil": Counter(rows[i]["vil"] for i in c if rows[i]["vil"] is not None),
            "district_id": _mode(rows[i]["dist"] for i in c), "block_id": _mode(rows[i]["blk"] for i in c),
            "member_ids": [rows[i]["id"] for i in order], "_idx": c,
        })
    listed = [] if summary else sorted(left, key=lambda i: (-(rows[i]["a"] or 0), i))[:MAX_LEFT_LISTED]
    villages, villages_total = ([], 0) if summary else village_stats(rows, members)

    # admin names for labels
    ids = ({c["district_id"] for c in clusters} | {c["block_id"] for c in clusters}
           | {v for c in clusters for v in c["_vil"]}
           | {v["id"] for v in villages} | {v["block_id"] for v in villages}
           | {rows[i]["blk"] for i in listed} | {rows[i]["vil"] for i in listed}) - {None}
    names = {u["id"]: u["name"] for u in db.fetch_all(
        "SELECT id, name FROM admin_unit WHERE id = ANY(%s)", (list(ids),))} if ids else {}
    # its villages, the one with most of its water bodies first (the same order as a saved plan's)
    for c in clusters:
        c["village_names"] = [names[v] for v in sorted(c["_vil"], key=lambda v: (-c["_vil"][v], names.get(v) or "", v))
                              if names.get(v)]

    by_village = p.within == "village"
    clusters.sort(key=lambda c: (names.get(c["district_id"]) or "~", names.get(c["block_id"]) or "~",
                                 ((c["village_names"] or ["~"])[0] if by_village else ""),
                                 -(c["total_area_ha"] or 0), c["_idx"][0]))
    per_name: dict[Any, int] = {}
    for seq, c in enumerate(clusters, start=1):
        blk = names.get(c["block_id"]) or names.get(c["district_id"]) or "Cluster"
        # one village per cluster: named after the village (numbered within the village of that block)
        head, key = ((c["village_names"][0], (c["block_id"], c["village_names"][0])) if by_village and c["village_names"]
                     else (blk, blk))
        per_name[key] = per_name.get(key, 0) + 1
        c.update(seq=seq, name=f"{head} C{per_name[key]:02d}",
                 district=names.get(c["district_id"]), block=names.get(c["block_id"]))
    if not summary and clusters:
        ks, wids = [], []
        for k, c in enumerate(clusters):
            ks += [k] * len(c["_idx"])
            wids += [rows[i]["id"] for i in c["_idx"]]
        geo = {g["k"]: g for g in db.fetch_all(
            """SELECT k, ST_AsGeoJSON(ST_Transform(ST_Centroid(ST_Collect(pm)), 4326), 6)::json AS centroid,
                      ST_AsGeoJSON(ST_Transform(ST_SimplifyPreserveTopology(
                          ST_Buffer(ST_ConvexHull(ST_Collect(pm)), %(buf)s, 'quad_segs=4'), 10), 4326), 6)::json AS hull
               FROM (SELECT u.k, ST_Transform(w.rep_point, %(srid)s::int) AS pm
                     FROM unnest(%(w)s::bigint[], %(k)s::int[]) AS u(id, k) JOIN waterbody w ON w.id = u.id) s
               GROUP BY k""", {"w": wids, "k": ks, "buf": min(p.radius_m / 2, 250), "srid": srid})}
        for k, c in enumerate(clusters):
            c["centroid"], c["hull"] = geo[k]["centroid"], geo[k]["hull"]
    for c in clusters:
        del c["_idx"], c["_vil"]

    clustered = sum(c["wb_count"] for c in clusters)
    out = {
        "params": p.model_dump(), "input_count": len(rows), "clustered": clustered,
        "unclustered": len(rows) - clustered,
        "unclustered_few": sum(1 for i in left if i in few_set),       # too few neighbours
        "unclustered_limit": sum(1 for i in left if i not in few_set and i not in area_set),  # cut off by the size / width limits
        "unclustered_area": len(area_set),                                # in a group below the minimum combined area
        "cluster_count": len(clusters),
        "clustered_area_ha": sum(c["total_area_ha"] or 0 for c in clusters),
        "clustered_area_acres": acres(sum(c["total_area_ha"] or 0 for c in clusters)),
        "route_m": sum(c["route_m"] for c in clusters),
        "clusters": clusters,
    }
    if not summary:
        for v in villages:
            v["name"], v["block"] = names.get(v["id"]) or "Outside mapped villages", names.get(v["block_id"])
        out["villages"], out["villages_total"] = villages, villages_total
        out["unclustered_items"] = [{
            "id": rows[i]["id"], "lon": rows[i]["lon"], "lat": rows[i]["lat"], "area_ha": rows[i]["a"], "area_acres": acres(rows[i]["a"]),
            "road_dist_m": rows[i]["road"], "village": names.get(rows[i]["vil"]), "block": names.get(rows[i]["blk"]),
            "why": "few" if i in few_set else "area" if i in area_set else "limit"} for i in listed]
    return out


def parts(flt: WaterbodyFilter) -> dict[str, Any]:
    """A selection larger than one run (MAX_INPUT) is planned in parts: whole districts, or the blocks of a
    district that is too large. Clusters never cross a block (or panchayat, or district) boundary, so planning
    part by part gives exactly the clusters of one run; with "No boundary rule" they stop at district borders.
    Water bodies outside every mapped district (or, in a split district, outside every block) are counted in
    `outside`: no part holds them."""
    wh = build_where(flt)
    rows = db.fetch_all(f"""SELECT w.calc_state_id AS s, w.calc_district_id AS d, w.calc_block_id AS b, count(*) AS n
                           FROM waterbody w WHERE {wh.sql} GROUP BY 1, 2, 3""", wh.params)
    total = sum(r["n"] for r in rows)
    outside = sum(r["n"] for r in rows if r["d"] is None)
    by_d: dict[tuple, list[dict]] = {}
    for r in rows:
        if r["d"] is not None:
            by_d.setdefault((r["s"], r["d"]), []).append(r)
    out: list[dict] = []
    for (s, d), rs in by_d.items():
        n = sum(r["n"] for r in rs)
        if n <= MAX_INPUT:
            out.append({"state_id": s, "district_id": d, "block_id": None, "count": n})
            continue
        for r in rs:
            if r["b"] is None:
                outside += r["n"]
            else:
                out.append({"state_id": s, "district_id": d, "block_id": r["b"], "count": r["n"],
                            "too_big": r["n"] > MAX_INPUT})
    ids = {p[k] for p in out for k in ("state_id", "district_id", "block_id")} - {None}
    names = {u["id"]: u["name"] for u in db.fetch_all("SELECT id, name FROM admin_unit WHERE id = ANY(%s)",
                                                       (list(ids),))} if ids else {}
    for p in out:
        p.update(state=names.get(p["state_id"]), district=names.get(p["district_id"]), block=names.get(p["block_id"]))
    out.sort(key=lambda p: (p["state"] or "~", p["district"] or "~", p["block"] or ""))
    return {"total": total, "limit": MAX_INPUT, "outside": outside, "parts": out}


def part_key(flt: WaterbodyFilter) -> str:
    """Which part of a selection a request plans (its district, and block when a district was split)."""
    return f"d{','.join(map(str, flt.district or []))}:b{','.join(map(str, flt.block or []))}"


def unclustered_geojson(items: list[dict]) -> list[dict]:
    """Map points for the water bodies not in any cluster (overlay kind 'loose')."""
    return [{"type": "Feature", "properties": {"kind": "loose", "wb": it["id"], "why": it["why"]},
             "geometry": {"type": "Point", "coordinates": [round(it["lon"], 6), round(it["lat"], 6)]}} for it in items]


def to_geojson(clusters: list[dict], extra: dict | None = None) -> dict:
    """Hull polygons + label points for the map."""
    feats = []
    for c in clusters:
        props = {"id": c.get("id") or c["seq"], "seq": c["seq"], "name": c["name"], "n": c["wb_count"],
                 "village_names": ", ".join(c.get("village_names") or []),
                 "area_ha": c["total_area_ha"], "area_acres": acres(c["total_area_ha"]), "status": c.get("status", "proposed"),
                 **(extra or {})}
        if c.get("hull"):
            feats.append({"type": "Feature", "properties": {**props, "kind": "hull"}, "geometry": c["hull"]})
        feats.append({"type": "Feature", "properties": {**props, "kind": "label"}, "geometry": c["centroid"]})
    return {"type": "FeatureCollection", "features": feats}
