"""The villages of a saved cluster plan, for sending teams: which villages to visit, how many ponds in each, which
clusters and field workers, and every pond with its village, stop and map link. Optionally for one field worker
(user_id; 0 = clusters nobody has yet) or the villages whose name contains a text (village)."""
from __future__ import annotations

import csv
import datetime as dt
import io
from typing import Any

from .. import db
from ..units import acres
from . import xlsx

NO_VILLAGE = "Outside mapped villages"
SURVEY = {"not_surveyed": "Not surveyed", "surveyed": "Surveyed", "needs_verification": "Needs verification"}


def maps_link(lat: float | None, lon: float | None) -> str | None:
    return None if lat is None or lon is None else f"https://www.google.com/maps/?q={lat:.6f},{lon:.6f}"


def _where(user_id: int | None) -> tuple[str, dict]:
    if user_id is None:
        return "", {}
    if user_id == 0:
        return " AND c.assigned_user_id IS NULL", {}
    return " AND c.assigned_user_id = %(uid)s", {"uid": user_id}


def _match(name: str | None, q: str | None) -> bool:
    q = (q or "").strip().lower()
    return not q or (name is not None and q in name.lower())


def villages(pid: int, user_id: int | None = None, q: str | None = None) -> list[dict[str, Any]]:
    """One row per village of the plan (water bodies outside every village: one row per block), A to Z by state,
    district, block, village."""
    extra, params = _where(user_id)
    rows = db.fetch_all(
        f"""SELECT w.calc_village_id AS village_id, vi.name AS village, vi.code AS village_code,
                   bl.name AS block, di.name AS district, st.name AS state,
                   count(*)::int AS ponds,
                   count(*) FILTER (WHERE w.survey_status = 'surveyed')::int AS surveyed,
                   sum(w.analysis_area_ha) AS area_ha,
                   array_agg(DISTINCT c.name ORDER BY c.name) AS clusters,
                   coalesce(array_agg(DISTINCT u.full_name ORDER BY u.full_name) FILTER (WHERE u.full_name IS NOT NULL), '{{}}') AS field_workers,
                   min(c.due_date) AS due_date,
                   avg(ST_Y(w.rep_point)) AS lat, avg(ST_X(w.rep_point)) AS lon
            FROM plan_cluster c JOIN plan_cluster_member m ON m.cluster_id = c.id
            JOIN waterbody w ON w.id = m.waterbody_id
            LEFT JOIN app_user u ON u.id = c.assigned_user_id
            LEFT JOIN admin_unit vi ON vi.id = w.calc_village_id
            LEFT JOIN admin_unit bl ON bl.id = w.calc_block_id
            LEFT JOIN admin_unit di ON di.id = w.calc_district_id
            LEFT JOIN admin_unit st ON st.id = w.calc_state_id
            WHERE c.plan_id = %(pid)s{extra}
            GROUP BY w.calc_village_id, vi.name, vi.code, bl.name, di.name, st.name
            ORDER BY st.name NULLS LAST, di.name NULLS LAST, bl.name NULLS LAST, vi.name NULLS LAST""",
        {"pid": pid, **params})
    out = []
    for r in rows:
        if not _match(r["village"], q):
            continue
        r["area_ha"] = float(r["area_ha"]) if r["area_ha"] is not None else None
        r["area_acres"] = acres(r["area_ha"])
        r["to_visit"] = r["ponds"] - r["surveyed"]
        r["map"] = maps_link(r["lat"], r["lon"])           # lat / lon stay in the row: the village charts place the village on a map
        out.append(r)
    return out


def ponds(pid: int, user_id: int | None = None, q: str | None = None) -> list[dict[str, Any]]:
    """Every pond of the plan with its village, cluster and stop, A to Z by village, then cluster and visit order."""
    extra, params = _where(user_id)
    rows = db.fetch_all(
        f"""SELECT vi.name AS village, vi.code AS village_code, bl.name AS block, di.name AS district, st.name AS state,
                   c.name AS cluster, c.seq AS cluster_no, m.visit_order AS stop, c.wb_count AS stops,
                   w.id AS waterbody_id, w.source_id, w.source_type AS waterbody_type,
                   w.analysis_area_ha AS area_ha, w.road_dist_m, w.survey_status,
                   ST_Y(w.rep_point) AS lat, ST_X(w.rep_point) AS lon,
                   u.full_name AS field_worker, c.due_date,
                   d.farmer_name, d.phone AS farmer_phone
            FROM plan_cluster c JOIN plan_cluster_member m ON m.cluster_id = c.id
            JOIN waterbody w ON w.id = m.waterbody_id
            LEFT JOIN app_user u ON u.id = c.assigned_user_id
            LEFT JOIN waterbody_detail d ON d.waterbody_id = w.id
            LEFT JOIN admin_unit vi ON vi.id = w.calc_village_id
            LEFT JOIN admin_unit bl ON bl.id = w.calc_block_id
            LEFT JOIN admin_unit di ON di.id = w.calc_district_id
            LEFT JOIN admin_unit st ON st.id = w.calc_state_id
            WHERE c.plan_id = %(pid)s{extra}
            ORDER BY st.name NULLS LAST, di.name NULLS LAST, bl.name NULLS LAST, vi.name NULLS LAST, c.seq, m.visit_order""",
        {"pid": pid, **params})
    out = []
    for r in rows:
        if not _match(r["village"], q):
            continue
        r["area_ha"] = float(r["area_ha"]) if r["area_ha"] is not None else None
        r["map"] = maps_link(r["lat"], r["lon"])
        out.append(r)
    return out


# ---- files ---------------------------------------------------------------------------------------------------------
def _round(v: float | None, n: int) -> float | None:
    return None if v is None else round(float(v), n)


VILLAGE_COLS = [("Village", 24), ("Village code", 13), ("Block", 18), ("District", 18), ("State", 15),
                ("Ponds in plan", 13), ("Already surveyed", 15), ("Still to visit", 13), ("Area (acres)", 12),
                ("Clusters", 30), ("Field worker", 24), ("Due date", 12), ("Map", 12)]
POND_COLS = [("Village", 24), ("Block", 18), ("District", 18), ("Cluster", 22), ("Stop", 7), ("Water body ID", 14),
             ("Source ID", 14), ("Type", 14), ("Area (acres)", 12), ("Latitude", 11), ("Longitude", 11), ("Map", 12),
             ("Nearest road (m)", 15), ("Survey status", 18), ("Field worker", 22), ("Due date", 12),
             ("Farmer", 20), ("Farmer phone", 16)]


def _village_row(r: dict, link) -> list:
    return [r["village"] or NO_VILLAGE, r["village_code"], r["block"], r["district"], r["state"], r["ponds"], r["surveyed"],
            r["to_visit"], _round(r["area_acres"], 2), ", ".join(r["clusters"]), ", ".join(r["field_workers"]),
            r["due_date"], link(r["map"])]


def _pond_row(r: dict, link) -> list:
    return [r["village"] or NO_VILLAGE, r["block"], r["district"], r["cluster"], f'{r["stop"]} of {r["stops"]}',
            r["waterbody_id"], r["source_id"], r["waterbody_type"], _round(acres(r["area_ha"]), 2), _round(r["lat"], 6),
            _round(r["lon"], 6), link(r["map"]), _round(r["road_dist_m"], 0), SURVEY.get(r["survey_status"], r["survey_status"]),
            r["field_worker"], r["due_date"], r["farmer_name"], r["farmer_phone"]]


def _safe(v: Any) -> Any:
    """A text that a spreadsheet would run as a formula (=, +, -, @ first) is kept as text."""
    if isinstance(v, str) and v[:1] in ("=", "+", "-", "@") and not v.lstrip("+").replace(" ", "").replace("-", "").isdigit():
        return "'" + v
    return v


def to_csv(columns: list[tuple[str, int]], rows: list[list]) -> str:
    buf = io.StringIO()
    buf.write("﻿")                          # Excel opens UTF-8 (Hindi, Bengali, Telugu names) correctly
    w = csv.writer(buf)
    w.writerow([c for c, _ in columns])
    w.writerows([_safe(v) for v in row] for row in rows)
    return buf.getvalue()


def workbook(plan: dict, vs: list[dict], ps: list[dict], scope: str) -> bytes:
    link = lambda u: (u, "Open map") if u else None  # noqa: E731
    about = [["Plan", plan["name"]], ["For", scope], ["Villages", len(vs)], ["Ponds", len(ps)],
             ["Still to visit", sum(v["to_visit"] for v in vs)], ["Exported", dt.date.today().isoformat()],
             ["How to use", "Villages: where to go. Ponds by village: every pond in visit order, with a map link."]]
    return xlsx.workbook([
        ("Villages", VILLAGE_COLS, [_village_row(r, link) for r in vs]),
        ("Ponds by village", POND_COLS, [_pond_row(r, link) for r in ps]),
        ("About this plan", [("Item", 16), ("Value", 70)], about),
    ])


def villages_csv(vs: list[dict]) -> str:
    return to_csv(VILLAGE_COLS, [_village_row(r, lambda u: u) for r in vs])


def ponds_csv(ps: list[dict]) -> str:
    return to_csv(POND_COLS, [_pond_row(r, lambda u: u) for r in ps])
