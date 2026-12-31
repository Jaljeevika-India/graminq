"""Analytics: water bodies counted and added up per location, and the locations that meet a criterion.

What is counted (the rule of services/stats.py, so every screen agrees):
    count  a water body is counted once per level, in the unit that contains its representative point;
    area   the full area of the water bodies counted in the unit that lie wholly inside it, plus the share of every
           water body that crosses its boundary (waterbody_admin_split). A state has no shares.
    Only locations with at least one water body are listed.

Two ways to get the numbers, with the same result:
    summary  admin_wb_summary (migration 020), rebuilt after every import / state load. Used when the selection is
             only places (state, district, block, village) and the summary is not out of date: milliseconds.
    live     a PostGIS aggregation of the selected water bodies, used for everything else (survey status, pond size,
             road distance...) or while the summary is out of date. Its answer is kept per data version.
`strategy` in every answer says which one was used.

The criteria themselves (criteria.py) are part of the shared water-body filter (filters.WaterbodyFilter.loc), so
the map's tiles, the statistics, the list, the export and cluster planning all see "only water bodies in locations
that qualify" through `_resolve`, registered at the end of this module.
"""
from __future__ import annotations

import logging
import os
import statistics
import threading
import time
from collections import deque
from typing import Any

import psycopg

from .. import cache, db
from ..config import get_settings
from ..criteria import LEVELS, LocationCriteria, criteria_sql
from ..filters import ADMIN_LEVELS, Where, WaterbodyFilter, build_where, set_location_resolver
from ..units import ACRES_PER_HA

log = logging.getLogger("jaljeevika")

SLOW_MS = 3000
# The units of loaded states of active boundary datasets: what routers/admin_units.ACTIVE says, but with the unloaded
# states as one small set instead of a correlated subquery per unit (that alone cost ~1 s per 150,000 villages).
ACTIVE_UNIT = ("u.dataset_id IN (SELECT id FROM dataset WHERE category = 'admin' AND is_active AND status <> 'deleted') "
               "AND (u.level = 'state' OR u.state_id NOT IN (SELECT state_unit_id FROM state_pack WHERE status <> 'loaded'))")
HIER = {"state": 0, "district": 1, "block": 2, "village": 3}      # panchayats are not in this chain (see _unit_scope)
SORTS = ("name", "count", "area", "avg", "state", "district", "block", "villages")
MAX_PAGE = 2000


def _order(sort: str, desc: bool, p: str, u: str) -> str:
    """ORDER BY for one stage of the locations query: numbers are columns of `p`, names of `u`; ties by id."""
    col = {"name": f"{u}.name", "state": f"{u}.state_name", "district": f"{u}.district_name", "block": f"{u}.block_name",
           "count": f"{p}.n", "area": f"{p}.area_ha", "avg": f"({p}.area_ha / nullif({p}.n, 0))", "villages": f"{p}.villages"}[sort]
    return f"{col} {'DESC' if desc else 'ASC'} NULLS LAST, {p}.uid"


# ---------------------------------------------------------------------------
# timings (this server only: a serverless instance keeps its own, which is enough to see what is slow)
# ---------------------------------------------------------------------------
_TIMINGS: deque = deque(maxlen=300)
_TIMINGS_LOCK = threading.Lock()


def record(kind: str, ms: float, strategy: str, rows: int = 0, level: str | None = None) -> None:
    with _TIMINGS_LOCK:
        _TIMINGS.append((time.time(), kind, ms, strategy, rows, level))
    (log.warning if ms > SLOW_MS else log.info)("analytics %s level=%s strategy=%s rows=%d %.0f ms", kind, level, strategy, rows, ms)


def timing_report() -> dict:
    with _TIMINGS_LOCK:
        data = list(_TIMINGS)
    out: dict[str, Any] = {"samples": len(data), "slow_ms": SLOW_MS, "by_kind": {}}
    kinds = {t[1] for t in data}
    for k in sorted(kinds):
        ms = sorted(t[2] for t in data if t[1] == k)
        out["by_kind"][k] = {"n": len(ms), "p50_ms": round(statistics.median(ms)), "p95_ms": round(ms[min(len(ms) - 1, int(len(ms) * .95))]),
                             "max_ms": round(ms[-1]), "slow": sum(1 for m in ms if m > SLOW_MS)}
    return out


# ---------------------------------------------------------------------------
# summary: is it usable for this selection?
# ---------------------------------------------------------------------------
def summary_fresh() -> bool:
    """The summary was built at the current version of the data it is made of (020_analytics.sql)."""
    try:
        r = db.fetch_one("SELECT (SELECT value FROM app_state WHERE key = 'admin_summary_version') = jj_summary_version()::text AS ok")
    except (psycopg.errors.UndefinedTable, psycopg.errors.UndefinedFunction):
        return False
    return bool(r and r["ok"])


def has_attribute_filters(flt: WaterbodyFilter) -> bool:
    """Any filter on the water bodies themselves (not only on where they are): the summary knows none of them."""
    d = flt.model_dump(exclude={*ADMIN_LEVELS, "loc"})
    return any(v is not None for v in d.values())


def _unit_scope(flt: WaterbodyFilter, level: str, param, alias: str = "u") -> str | None:
    """Conditions on the admin units of `level` that mean "inside the chosen places"; None when only a count of the
    water bodies can answer (a chosen place deeper than the level; a panchayat and a village are tied to each other by
    position only). A panchayat sits inside a block, so state / district / block / panchayat choices scope it directly."""
    if level == "panchayat":
        if flt.village:
            return None
        conds = [f"{alias}.{lvl}_id = ANY({param(getattr(flt, lvl))}::int[])" for lvl in ("state", "district", "block") if getattr(flt, lvl)]
        if flt.panchayat:
            conds.append(f"{alias}.id = ANY({param(flt.panchayat)}::int[])")
        return " AND ".join(conds) or "TRUE"
    if flt.panchayat:
        return None
    conds = []
    for lvl in ("state", "district", "block", "village"):
        ids = getattr(flt, lvl)
        if not ids:
            continue
        if HIER[lvl] > HIER[level]:
            return None
        conds.append(f"{alias}.id = ANY({param(ids)}::int[])" if lvl == level else f"{alias}.{lvl}_id = ANY({param(ids)}::int[])")
    return " AND ".join(conds) or "TRUE"


def summary_usable(flt: WaterbodyFilter, level: str) -> bool:
    return (not has_attribute_filters(flt)) and _unit_scope(flt, level, lambda v: "%s") is not None and summary_fresh()


_PANCH: dict = {"at": 0.0, "has": False}


def panchayats_loaded() -> bool:
    """Whether any gram-panchayat boundaries are loaded (checked at most every 15 seconds, and after a summary rebuild)."""
    if time.time() - _PANCH["at"] > 15:
        r = db.fetch_one(f"SELECT EXISTS (SELECT 1 FROM admin_unit u WHERE u.level = 'panchayat' AND {ACTIVE_UNIT}) AS ok")
        _PANCH.update(at=time.time(), has=bool(r and r["ok"]))
    return _PANCH["has"]


# ---------------------------------------------------------------------------
# the aggregate, both ways: a CTE `agg (uid, n, area_ha, villages, blocks, panchayat_id)`
# ---------------------------------------------------------------------------
def _agg_summary(flt: WaterbodyFilter, level: str) -> tuple[str, dict]:
    wh = Where(prefix="s")
    scope = _unit_scope(flt, level, wh.param)
    wh.params["lvl"] = level
    return (f"""agg AS (SELECT s.unit_id AS uid, s.wb_count AS n, s.area_ha, s.villages, s.blocks, s.panchayat_id
                       FROM admin_wb_summary s JOIN admin_unit u ON u.id = s.unit_id
                       WHERE s.level = %(lvl)s AND {scope} AND {ACTIVE_UNIT})""", wh.params)


def _agg_live(flt: WaterbodyFilter, level: str, has_panchayats: bool | None = None) -> tuple[str, dict]:
    """The selection counted per unit. Counts: ponds that match every filter (including the chosen places); area: whole
    ponds counted there + shares of ponds on its boundary, which come from any pond matching the filters without
    the chosen places (a pond just across the border of the selection still lends its area to the unit it touches).
    Only units inside the chosen places are kept (a pond the data puts in a state but whose district is a neighbour's
    is not a row of this state: as in /water-bodies/breakdown)."""
    wh = build_where(flt)
    whn = build_where(flt.without_region(), alias="w2", prefix="g")
    sw = Where(prefix="s")
    scope = _unit_scope(flt, level, sw.param) or "TRUE"
    cross = f"w.cross_{level}" if level != "state" else "FALSE"
    villages = "count(DISTINCT f.vid)::int" if level in ("state", "district", "block") else "NULL::int"
    blocks = "count(DISTINCT f.bid)::int" if level in ("state", "district") else "NULL::int"
    if has_panchayats is None:          # callers that already hold a connection pass it (asking needs another one)
        has_panchayats = level == "village" and panchayats_loaded()
    panch = "mode() WITHIN GROUP (ORDER BY f.pid)" if level == "village" and has_panchayats else "NULL::int"
    sql = f"""
    f AS (SELECT w.calc_{level}_id AS uid, w.analysis_area_ha AS a, {cross} AS x, w.calc_village_id AS vid,
                 w.calc_block_id AS bid, w.calc_panchayat_id AS pid
          FROM waterbody w WHERE {wh.sql} AND w.calc_{level}_id IS NOT NULL),
    cnt AS (SELECT f.uid, count(*)::int AS n, coalesce(sum(f.a) FILTER (WHERE NOT f.x), 0) AS a_whole,
                   {villages} AS villages, {blocks} AS blocks, {panch} AS pid
            FROM f GROUP BY f.uid),
    split AS (SELECT s.admin_unit_id AS uid, sum(s.area_ha) AS a_split
              FROM waterbody_admin_split s JOIN waterbody w2 ON w2.id = s.waterbody_id
              WHERE s.level = %(lvl)s AND s.admin_unit_id IN (SELECT uid FROM cnt) AND {whn.sql}
              GROUP BY s.admin_unit_id),
    agg AS (SELECT c.uid, c.n, c.a_whole + coalesce(sp.a_split, 0) AS area_ha, c.villages, c.blocks, c.pid AS panchayat_id
            FROM cnt c LEFT JOIN split sp ON sp.uid = c.uid JOIN admin_unit u ON u.id = c.uid
            WHERE {scope} AND {ACTIVE_UNIT})"""
    return sql, {**wh.params, **whn.params, **sw.params, "lvl": level}


def _timeout() -> int:
    return get_settings().analytics_timeout_ms


def _run(sql: str, params: dict) -> dict | None:
    with db.long_transaction(_timeout()) as conn:
        return conn.execute(sql, params).fetchone()


# ---------------------------------------------------------------------------
# locations (the table)
# ---------------------------------------------------------------------------
def locations(flt: WaterbodyFilter, level: str, *, q: str | None = None, sort: str = "count", desc: bool = True,
              limit: int = 50, offset: int = 0) -> dict:
    """One page of the locations of `level` that meet the criteria in flt.loc (all of them without), with totals.
    Raises ValueError for an unknown level / sort / paging."""
    if level not in LEVELS:
        raise ValueError(f"Aggregation level must be one of {', '.join(LEVELS)}")
    if sort not in SORTS:
        raise ValueError(f"Sort by one of {', '.join(SORTS)}")
    if not 1 <= limit <= MAX_PAGE or offset < 0:
        raise ValueError(f"limit must be 1 to {MAX_PAGE} and offset 0 or more")
    lc = flt.loc if flt.loc is not None and flt.loc.active else None
    base = flt.model_copy(update={"loc": None})
    t0 = time.perf_counter()

    strategy = "summary" if summary_usable(base, level) else "live"
    agg, params = (_agg_summary if strategy == "summary" else _agg_live)(base, level)
    wh = Where(prefix="c")
    crit = criteria_sql(lc, "a.n", "a.area_ha", wh.param) if lc else "TRUE"
    params.update(wh.params)
    searching = bool(q and q.strip())
    # Names are needed for every matching location only to search or to sort by them; ordering by a number needs
    # none, and then only the rows of the page are joined to the unit table (150,000 villages: 7 s -> 0.2 s).
    by_name = sort in ("name", "state", "district", "block")
    if searching or by_name:
        params["q"], params["like"] = (q or "").strip(), f"%{(q or '').strip()}%"
        qsql = ("(u.name ILIKE %(like)s OR u.district_name ILIKE %(like)s OR u.block_name ILIKE %(like)s OR u.code = %(q)s)"
                if searching else "TRUE")
        ranked = f"""ranked AS (
        SELECT h.*, u.name, u.state_name, u.district_name, u.block_name
        FROM hit h JOIN admin_unit u ON u.id = h.uid WHERE {qsql})"""
    else:
        ranked = "ranked AS (SELECT h.* FROM hit h)"
    params.update(lim=limit, off=offset)

    sql = f"""
    WITH {agg},
    hit AS (SELECT a.* FROM agg a WHERE {crit}),
    {ranked},
    page AS (SELECT r.uid, r.n, r.area_ha, r.villages, r.blocks, r.panchayat_id FROM ranked r
             ORDER BY {_order(sort, desc, "r", "r")} LIMIT %(lim)s OFFSET %(off)s),
    detail AS (
        SELECT p.uid, p.n, p.area_ha, p.villages, p.blocks, u.name, u.code, u.level, u.state_id, u.district_id, u.block_id,
               u.state_name, u.district_name, u.block_name, pu.name AS panchayat, u.bbox,
               coalesce(ST_X(u.label_point), (u.bbox[1] + u.bbox[3]) / 2) AS lon,
               coalesce(ST_Y(u.label_point), (u.bbox[2] + u.bbox[4]) / 2) AS lat,
               row_number() OVER (ORDER BY {_order(sort, desc, "p", "u")}) AS rn
        FROM page p JOIN admin_unit u ON u.id = p.uid LEFT JOIN admin_unit pu ON pu.id = p.panchayat_id)
    SELECT (SELECT count(*) FROM agg) AS all_locations,
           (SELECT coalesce(sum(n), 0) FROM agg) AS all_wb,
           (SELECT coalesce(sum(area_ha), 0) FROM agg) AS all_area,
           (SELECT count(*) FROM hit) AS m_locations,
           (SELECT coalesce(sum(n), 0) FROM hit) AS m_wb,
           (SELECT coalesce(sum(area_ha), 0) FROM hit) AS m_area,
           (SELECT coalesce(sum(villages), 0) FROM hit) AS m_villages,
           (SELECT count(*) FROM ranked) AS total,
           (SELECT coalesce(json_agg(row_to_json(d) ORDER BY d.rn), '[]'::json) FROM detail d) AS rows
    """
    r = _run(sql, params)
    rows = [_row(x, level) for x in (r["rows"] if r else [])]
    available = True
    if not r or not r["all_locations"]:
        available = _level_available(level)
    ms = (time.perf_counter() - t0) * 1000
    record("locations", ms, strategy, len(rows), level)
    return {
        "level": level, "rows": rows, "total": r["total"] if r else 0, "limit": limit, "offset": offset,
        "totals": {"locations": r["m_locations"], "water_bodies": int(r["m_wb"]), "area_ha": r["m_area"], "area_acres": r["m_area"] * ACRES_PER_HA,
                   "villages": r["m_locations"] if level == "village" else (int(r["m_villages"]) if level in ("state", "district", "block") else None)},
        "scope": {"locations": r["all_locations"], "water_bodies": int(r["all_wb"]), "area_ha": r["all_area"], "area_acres": r["all_area"] * ACRES_PER_HA},
        "level_available": available, "strategy": strategy, "criteria": lc.words() if lc else None, "ms": round(ms),
    }


def _row(x: dict, level: str) -> dict:
    n, a = x["n"], x["area_ha"]
    return {"id": x["uid"], "level": x["level"], "name": x["name"], "code": x["code"],
            "state": x["state_name"] if level != "state" else x["name"], "state_id": x["state_id"] if level != "state" else x["uid"],
            "district": x["district_name"] if level != "district" else x["name"],
            "district_id": x["district_id"] if level != "district" else x["uid"],
            "block": x["block_name"] if level != "block" else x["name"], "block_id": x["block_id"] if level != "block" else x["uid"],
            "panchayat": x["panchayat"], "water_bodies": n, "area_ha": a, "area_acres": a * ACRES_PER_HA,
            "avg_area_ha": a / n if n else None, "avg_area_acres": a * ACRES_PER_HA / n if n else None,
            "villages": x["villages"], "blocks": x["blocks"], "lon": x["lon"], "lat": x["lat"], "bbox": x["bbox"]}


def _level_available(level: str) -> bool:
    r = db.fetch_one(f"SELECT EXISTS (SELECT 1 FROM admin_unit u WHERE u.level = %s AND {ACTIVE_UNIT}) AS ok", (level,))
    return bool(r and r["ok"])


# ---------------------------------------------------------------------------
# the eligible locations as a condition on water bodies (filters.WaterbodyFilter.loc)
# ---------------------------------------------------------------------------
def _eligible_live(conn: psycopg.Connection, base: WaterbodyFilter, lc: LocationCriteria,
                   has_panchayats: bool) -> tuple[list[int], list[int], list[float]]:
    agg, params = _agg_live(base, lc.level, has_panchayats)
    wh = Where(prefix="c")
    sql = f"""WITH {agg} SELECT a.uid, a.n, a.area_ha FROM agg a WHERE {criteria_sql(lc, 'a.n', 'a.area_ha', wh.param)}"""
    rows = conn.execute(sql, {**params, **wh.params}).fetchall()
    return [r["uid"] for r in rows], [r["n"] for r in rows], [r["area_ha"] for r in rows]


_HIT = """SELECT jj_data_version() AS v,
                 EXISTS (SELECT 1 FROM analytics_eligible e WHERE e.key = %s AND e.version = jj_data_version()) AS ok"""


def ensure_eligible(base: WaterbodyFilter, lc: LocationCriteria) -> str:
    """The eligible units of a selection worked out by counting live, kept per data version: the key to read them.
    A map asks for ten tiles at once: one of them counts (it takes an advisory lock, for that transaction only, so it also
    works through the database pooler); the others do NOT wait on the lock holding a connection (a pool of four would be
    used up by waiters while the counter needs another one): they poll for the answer, which is read from the table."""
    key = cache.key("eligible", base, lc.model_dump())
    hit = db.fetch_one(_HIT, (key,))
    if hit and hit["ok"]:
        return key
    has_panchayats = lc.level == "village" and panchayats_loaded()          # asked before any transaction is open
    t0 = time.perf_counter()
    deadline = time.monotonic() + _timeout() / 1000
    while True:
        with db.long_transaction(_timeout()) as conn:
            if conn.execute("SELECT pg_try_advisory_xact_lock(hashtextextended(%s, 0)) AS ok", (key,)).fetchone()["ok"]:
                again = conn.execute(_HIT, (key,)).fetchone()
                if again["ok"]:
                    return key
                version = again["v"]                  # read before counting: an answer is never older than its version
                ids, counts, areas = _eligible_live(conn, base, lc, has_panchayats)
                conn.execute("""INSERT INTO analytics_eligible (key, version, level, unit_ids, counts, areas)
                                VALUES (%s, %s, %s, %s, %s, %s)
                                ON CONFLICT (key) DO UPDATE SET version = EXCLUDED.version, unit_ids = EXCLUDED.unit_ids,
                                    counts = EXCLUDED.counts, areas = EXCLUDED.areas, created_at = now()""",
                             (key, version, lc.level, ids, counts, areas))
                conn.execute("DELETE FROM analytics_eligible WHERE version < %s AND created_at < now() - interval '1 hour'", (version,))
                record("eligible", (time.perf_counter() - t0) * 1000, "live", len(ids), lc.level)
                return key
        time.sleep(0.3)                               # someone else is counting this selection: their answer will do
        hit = db.fetch_one(_HIT, (key,))
        if hit and hit["ok"]:
            return key
        if time.monotonic() > deadline:
            raise psycopg.errors.QueryCanceled("waited too long for the same count in another request")


def eligible_units(flt: WaterbodyFilter) -> tuple[str, list[int]]:
    """(level, ids) of the units that meet the criteria of flt.loc inside the selection (cluster jobs keep this list)."""
    lc = flt.loc
    if lc is None or not lc.active:
        raise ValueError("No location criteria are set")
    base = flt.model_copy(update={"loc": None})
    if summary_usable(base, lc.level):
        agg, params = _agg_summary(base, lc.level)
        wh = Where(prefix="c")
        sql = f"""WITH {agg} SELECT a.uid FROM agg a WHERE {criteria_sql(lc, 'a.n', 'a.area_ha', wh.param)} ORDER BY a.uid"""
        with db.long_transaction(_timeout()) as conn:
            return lc.level, [r["uid"] for r in conn.execute(sql, {**params, **wh.params}).fetchall()]
    has_panchayats = lc.level == "village" and panchayats_loaded()
    with db.long_transaction(_timeout()) as conn:
        ids, _, _ = _eligible_live(conn, base, lc, has_panchayats)
    return lc.level, sorted(ids)


def _resolve(f: WaterbodyFilter, w: Where) -> None:
    """filters._locations: the water body lies in a location that meets the criteria."""
    lc = f.loc
    assert lc is not None
    base = f.model_copy(update={"loc": None})
    if summary_usable(base, lc.level):
        sub = (f"SELECT s.unit_id FROM admin_wb_summary s WHERE s.level = {w.param(lc.level)} AND "
               + criteria_sql(lc, "s.wb_count", "s.area_ha", w.param))
    else:
        sub = f"SELECT unnest(e.unit_ids) FROM analytics_eligible e WHERE e.key = {w.param(ensure_eligible(base, lc))}"
    w.add(f"{w.alias}.calc_{lc.level}_id IN ({sub})")


set_location_resolver(_resolve)


# ---------------------------------------------------------------------------
# map tiles: the locations that qualify
# ---------------------------------------------------------------------------
WORLD = 20037508.342789244
EXTENT = 4096
POLY_MIN_Z = {"state": 0, "district": 0, "block": 6, "panchayat": 8, "village": 9}
TILE_MAX_FEATURES = 4000


def _tile_size_m(z: int) -> float:
    return 2 * WORLD / (2 ** z)


def location_tile(z: int, x: int, y: int, flt: WaterbodyFilter, level: str) -> bytes:
    """Polygons of the qualifying locations (points below POLY_MIN_Z[level], where polygons would be too many),
    with their count and area: the map draws them and shows them in popups without another request."""
    if level not in LEVELS:
        raise ValueError(f"Aggregation level must be one of {', '.join(LEVELS)}")
    lc = flt.loc if flt.loc is not None and flt.loc.active else None
    base = flt.model_copy(update={"loc": None})
    t0 = time.perf_counter()
    if summary_usable(base, level):
        agg, params = _agg_summary(base, level)
        wh = Where(prefix="c")
        hit = f"hit AS (SELECT a.uid, a.n, a.area_ha FROM agg a WHERE {criteria_sql(lc, 'a.n', 'a.area_ha', wh.param) if lc else 'TRUE'})"
        params.update(wh.params)
        pre, strategy = f"{agg}, {hit}", "summary"
    else:       # counted live once per data version (also without criteria: only filters on the ponds), then read per tile
        params = {"ek": ensure_eligible(base, lc or LocationCriteria(level=level))}
        pre = ("hit AS (SELECT t.uid, t.n, t.a AS area_ha FROM analytics_eligible e, "
               "unnest(e.unit_ids, e.counts, e.areas) AS t(uid, n, a) WHERE e.key = %(ek)s)")
        strategy = "live"
    as_points = z < POLY_MIN_Z[level]
    params.update(z=z, x=x, y=y, tol=_tile_size_m(z) / 256 / 2, cap=TILE_MAX_FEATURES, acres=ACRES_PER_HA)
    geom = (f"ST_AsMVTGeom(ST_Transform(u.label_point, 3857), env.e, {EXTENT}, 64, true)" if as_points else
            f"ST_AsMVTGeom(ST_SimplifyPreserveTopology(ST_Transform(u.geom, 3857), %(tol)s), env.e, {EXTENT}, 64, true)")
    where_geo = "u.label_point && env.e4" if as_points else "u.geom && env.e4"
    sql = f"""
    WITH env AS (SELECT ST_TileEnvelope(%(z)s, %(x)s, %(y)s) AS e, ST_Transform(ST_TileEnvelope(%(z)s, %(x)s, %(y)s), 4326) AS e4),
    {pre},
    f AS (SELECT u.id, u.name, u.level, h.n AS count, round((h.area_ha * %(acres)s)::numeric, 3)::float8 AS acres,
                 u.state_name AS state, u.district_name AS district, u.block_name AS block, {geom} AS geom
          FROM hit h JOIN admin_unit u ON u.id = h.uid, env
          WHERE {where_geo} AND {ACTIVE_UNIT}
          ORDER BY h.n DESC, u.id LIMIT %(cap)s)
    SELECT coalesce((SELECT ST_AsMVT(f, '{'points' if as_points else 'locations'}', {EXTENT}, 'geom') FROM f WHERE geom IS NOT NULL), ''::bytea) AS tile
    """
    row = _run(sql, params)
    record("tile", (time.perf_counter() - t0) * 1000, strategy, 0, level)
    return bytes(row["tile"]) if row and row["tile"] else b""


# ---------------------------------------------------------------------------
# keeping the summary current
# ---------------------------------------------------------------------------
# The summary is not rebuilt inside the import / state-load requests (they already run close to a serverless
# function's time limit). Any change to what it is made of marks it out of date (summary_change), the API counts live
# meanwhile, and the Dashboard asks for a rebuild in the background (POST /analytics/refresh?if_stale=1).
SUMMARY_LOCK = 7_010_002
RETRY_AFTER_FAILURE_S = 600
_refresh_failed_at = 0.0


def _refresh_budget_ms() -> int:
    """A deployed function stops at 60 s (vercel.json), so a rebuild there gets 55 s; anywhere else (a laptop, a server)
    nothing stops it, and six states with panchayats take about 90 s."""
    return 55_000 if os.environ.get("VERCEL") else 600_000


def refresh_summary(budget_ms: int | None = None, force: bool = True) -> int | None:
    """Rebuild admin_wb_summary. Returns its row count; None when it could not be done (another rebuild is running,
    the time ran out, ...): the summary then stays out of date and the API keeps counting live. With force=False a
    summary that is current is left alone, and a rebuild that ran out of time is not tried again for ten minutes
    (so every Dashboard visit does not repeat a rebuild that cannot finish)."""
    global _refresh_failed_at
    budget_ms = budget_ms or _refresh_budget_ms()
    if not force:
        if summary_fresh():
            return -1
        if time.time() - _refresh_failed_at < RETRY_AFTER_FAILURE_S:
            return None
    t0 = time.perf_counter()
    try:
        with db.long_transaction(budget_ms) as conn:
            if not conn.execute("SELECT pg_try_advisory_xact_lock(%s, 0) AS ok", (SUMMARY_LOCK,)).fetchone()["ok"]:
                return None                                  # someone else is rebuilding it right now
            rows = conn.execute("SELECT jj_refresh_admin_summary() AS n").fetchone()["n"]
        record("refresh", (time.perf_counter() - t0) * 1000, "summary", rows)
        _PANCH["at"] = 0.0                                   # panchayats may have been loaded since it was last asked
        return rows
    except psycopg.Error as e:
        _refresh_failed_at = time.time()
        log.warning("admin_wb_summary could not be rebuilt (the API counts live until it is): %s", e)
        return None


def status() -> dict:
    """What an admin wants to know: is the summary current, how big, how long it took, how the queries behave."""
    kv = {r["key"]: r["value"] for r in db.fetch_all(
        "SELECT key, value FROM app_state WHERE key IN ('admin_summary_built_at', 'admin_summary_ms', 'admin_summary_version')")}
    by = db.fetch_all("SELECT level, count(*)::int AS locations, coalesce(sum(wb_count), 0)::bigint AS water_bodies "
                      "FROM admin_wb_summary GROUP BY level")
    return {"summary": {"fresh": summary_fresh(), "built_at": kv.get("admin_summary_built_at"),
                        "build_ms": int(kv["admin_summary_ms"]) if kv.get("admin_summary_ms") else None,
                        "by_level": {r["level"]: {"locations": r["locations"], "water_bodies": int(r["water_bodies"])} for r in by}},
            "panchayats_loaded": panchayats_loaded(), "timings": timing_report(), "timeout_ms": _timeout()}
