"""Dashboard statistics — every number comes from PostGIS.

Counting rule (documented, see docs/DATA_MODEL.md)
    A water body is counted once per admin level: in the unit that contains
    its representative point (ST_PointOnSurface, always inside the polygon).

Area rule
    Area of a region = full area of counted water bodies that lie wholly in
    one unit at that level + the intersected share (waterbody_admin_split) of
    every water body that straddles the region's boundary.
"""
from __future__ import annotations

from .. import db
from ..filters import AREA_CLASSES, ROAD_BUCKETS, WaterbodyFilter, build_where

CHILD_LEVEL = {None: "district", "state": "district", "district": "block", "block": "village",
               "panchayat": "village", "village": None}


def _summary(flt: WaterbodyFilter) -> dict:
    wh = build_where(flt)
    area_cases = ",\n".join(
        f"count(*) FILTER (WHERE a {'>= ' + str(lo) if lo is not None else 'IS NOT NULL'}"
        f"{' AND a < ' + str(hi) if hi is not None else ''}) AS \"area_{k}\""
        for k, (lo, hi, _) in AREA_CLASSES.items()
    )
    road_cases = ",\n".join(
        f"count(*) FILTER (WHERE r >= {lo}{' AND r < ' + str(hi) if hi is not None else ''}) AS \"road_{k}\""
        for k, lo, hi, _ in ROAD_BUCKETS
    )
    sql = f"""
    WITH f AS (
        SELECT w.id, w.analysis_area_ha AS a, w.road_dist_m AS r, w.survey_status AS s,
               w.intervention_status AS i, w.cross_boundary_flag AS x, w.admin_assign_method AS m,
               w.river_dist_m AS rv, w.canal_dist_m AS cn
        FROM waterbody w WHERE {wh.sql}
    )
    SELECT count(*) AS total,
           coalesce(sum(a), 0) AS total_area_ha,
           avg(a) AS avg_area_ha,
           count(*) FILTER (WHERE a IS NULL) AS area_unknown,
           count(*) FILTER (WHERE a >= 1) AS gt1,
           count(*) FILTER (WHERE a >= 3) AS gt3,
           count(*) FILTER (WHERE a >= 5) AS gt5,
           {area_cases},
           {road_cases},
           count(*) FILTER (WHERE r < 100)  AS road_lt100,
           count(*) FILTER (WHERE r < 500)  AS road_lt500,
           count(*) FILTER (WHERE r < 1000) AS road_lt1000,
           count(*) FILTER (WHERE r IS NULL) AS road_unknown,
           count(*) FILTER (WHERE rv < 500) AS river_lt500,
           count(*) FILTER (WHERE rv < 1000) AS river_lt1000,
           count(*) FILTER (WHERE cn < 500) AS canal_lt500,
           count(*) FILTER (WHERE cn < 1000) AS canal_lt1000,
           count(*) FILTER (WHERE s = 'surveyed') AS surveyed,
           count(*) FILTER (WHERE s = 'not_surveyed') AS not_surveyed,
           count(*) FILTER (WHERE s = 'needs_verification') AS needs_verification,
           count(*) FILTER (WHERE i = 'required') AS intervention_required,
           count(*) FILTER (WHERE i = 'in_progress') AS intervention_in_progress,
           count(*) FILTER (WHERE i = 'completed') AS intervention_completed,
           count(*) FILTER (WHERE x) AS cross_boundary,
           count(*) FILTER (WHERE m = 'none') AS unassigned_admin
    FROM f
    """
    return db.fetch_one(sql, wh.params)


def _extremes(flt: WaterbodyFilter) -> dict:
    wh = build_where(flt)
    q = """SELECT w.id, w.source_id, w.analysis_area_ha AS area_ha, v.name AS village
           FROM waterbody w LEFT JOIN admin_unit v ON v.id = w.calc_village_id
           WHERE {} AND w.analysis_area_ha IS NOT NULL ORDER BY w.analysis_area_ha {} LIMIT 1"""
    return {
        "largest": db.fetch_one(q.format(wh.sql, "DESC"), wh.params),
        "smallest": db.fetch_one(q.format(wh.sql, "ASC"), wh.params),
    }


def _allocated_area(flt: WaterbodyFilter) -> float | None:
    """Area that lies inside the selected region (cross-boundary aware)."""
    reg = flt.region()
    if not reg or reg[0] == "state":
        return None
    lvl, uids = reg
    wh = build_where(flt)
    whn = build_where(flt.without_region(), prefix="g")
    params = {**wh.params, **whn.params, "uid": uids}
    whn_sql = whn.sql
    sql = f"""
    SELECT
      (SELECT coalesce(sum(w.analysis_area_ha), 0) FROM waterbody w
        WHERE {wh.sql} AND NOT w.cross_{lvl})
    + (SELECT coalesce(sum(s.area_ha), 0) FROM waterbody_admin_split s
        JOIN waterbody w ON w.id = s.waterbody_id
        WHERE s.admin_unit_id = ANY(%(uid)s::int[]) AND {whn_sql}) AS area
    """
    row = db.fetch_one(sql, params)
    return row["area"] if row else None


def breakdown(flt: WaterbodyFilter, level: str | None = None, limit: int = 1000) -> dict:
    """Counts and allocated area per child admin unit of the current selection."""
    reg = flt.region()
    cur = reg[0] if reg else None
    child = level or CHILD_LEVEL.get(cur)
    if child is None:
        return {"level": None, "rows": [], "unassigned": 0}

    wh = build_where(flt)
    whn = build_where(flt.without_region(), alias="w2", prefix="g")
    params = {**wh.params, **whn.params, "child": child, "lim": limit}
    whn_sql = whn.sql

    unit_where = "u.level = %(child)s"
    if reg:
        params["parent"] = reg[1]
        if cur == "panchayat":
            unit_where += (" AND EXISTS (SELECT 1 FROM admin_unit p WHERE p.id = ANY(%(parent)s::int[])"
                           " AND ST_Intersects(p.geom, u.label_point))")
        else:
            unit_where += f" AND u.{cur}_id = ANY(%(parent)s::int[])"

    sql = f"""
    WITH f AS (
        SELECT w.calc_{child}_id AS uid, w.analysis_area_ha AS a, w.cross_{child} AS x
        FROM waterbody w WHERE {wh.sql}
    ),
    units AS (SELECT u.id, u.name, u.code FROM admin_unit u
              JOIN dataset d ON d.id = u.dataset_id AND d.is_active AND d.status <> 'deleted'
              WHERE {unit_where}),
    cnt AS (SELECT uid, count(*) AS n, coalesce(sum(a) FILTER (WHERE NOT x), 0) AS a_whole
            FROM f GROUP BY uid),
    split AS (SELECT s.admin_unit_id AS uid, sum(s.area_ha) AS a_split
              FROM waterbody_admin_split s JOIN waterbody w2 ON w2.id = s.waterbody_id
              WHERE s.level = %(child)s AND s.admin_unit_id IN (SELECT id FROM units) AND {whn_sql}
              GROUP BY s.admin_unit_id)
    SELECT u.id, u.name, u.code, coalesce(c.n, 0) AS count,
           coalesce(c.a_whole, 0) + coalesce(sp.a_split, 0) AS area_ha
    FROM units u
    LEFT JOIN cnt c ON c.uid = u.id
    LEFT JOIN split sp ON sp.uid = u.id
    ORDER BY count DESC, u.name
    LIMIT %(lim)s
    """
    rows = db.fetch_all(sql, params)
    un = db.fetch_one(f"SELECT count(*) AS n FROM waterbody w WHERE {wh.sql} AND w.calc_{child}_id IS NULL", wh.params)
    return {"level": child, "rows": rows, "unassigned": un["n"] if un else 0}


def by_type(flt: WaterbodyFilter) -> list[dict]:
    wh = build_where(flt)
    return db.fetch_all(
        f"""SELECT coalesce(w.source_type, 'Unknown') AS type, count(*) AS count,
                   coalesce(sum(w.analysis_area_ha), 0) AS area_ha
            FROM waterbody w WHERE {wh.sql} GROUP BY 1 ORDER BY 2 DESC LIMIT 30""",
        wh.params,
    )


def full_stats(flt: WaterbodyFilter) -> dict:
    s = _summary(flt)
    total = s["total"]
    area = {k: s.pop(f"area_{k}") for k in AREA_CLASSES}
    road = {k: s.pop(f"road_{k}") for k, *_ in ROAD_BUCKETS}
    loaded = {r["category"] for r in db.fetch_all(
        "SELECT DISTINCT category FROM dataset WHERE category IN ('road', 'river', 'canal') "
        "AND is_active AND status <> 'deleted'")}
    # a road layer, or road distances stored with the ponds (a state prepared with its roads keeps only the
    # distances: its road lines are drawn from OpenStreetMap tiles, see pack_exclude_categories)
    roads_loaded = "road" in loaded or s["road_unknown"] < total
    return {
        "total": total,
        "total_area_ha": s["total_area_ha"],
        "region_area_ha": _allocated_area(flt),
        "avg_area_ha": s["avg_area_ha"],
        **_extremes(flt),
        "gt1": s["gt1"], "gt3": s["gt3"], "gt5": s["gt5"],
        "area_unknown": s["area_unknown"],
        "area_classes": area,
        "area_summary": {
            "lt1": area["lt0.1"] + area["0.1-0.5"] + area["0.5-1"],
            "1-3": area["1-3"], "3-5": area["3-5"], "gt5": area["gt5"],
        },
        "roads_loaded": roads_loaded,
        "road_buckets": road,
        "road": {"lt100": s["road_lt100"], "lt500": s["road_lt500"], "lt1000": s["road_lt1000"],
                 "unknown": s["road_unknown"]},
        "river": {"loaded": "river" in loaded, "lt500": s["river_lt500"], "lt1000": s["river_lt1000"]},
        "canal": {"loaded": "canal" in loaded, "lt500": s["canal_lt500"], "lt1000": s["canal_lt1000"]},
        "survey": {"surveyed": s["surveyed"], "not_surveyed": s["not_surveyed"],
                   "needs_verification": s["needs_verification"]},
        "intervention": {"required": s["intervention_required"], "in_progress": s["intervention_in_progress"],
                         "completed": s["intervention_completed"]},
        "cross_boundary": s["cross_boundary"],
        "unassigned_admin": s["unassigned_admin"],
    }
