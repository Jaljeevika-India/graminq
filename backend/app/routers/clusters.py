"""Cluster planning: preview, save, manage and assign work clusters of water bodies."""
from __future__ import annotations

import base64
import csv
import datetime as dt
import io
import json
import re
from xml.sax.saxutils import escape

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field, ValidationError

from .. import db
from ..units import acres, fmt_acres
from ..auth import User, analyst_or_admin
from ..deps import parse_filter
from ..filters import FILTER_PARAM_KEYS, WaterbodyFilter, describe
from ..services import clusters as svc
from ..services import plan_package
from ..services import village_sheet

router = APIRouter(tags=["cluster planning"])

CLUSTER_STATUSES = ("proposed", "approved", "assigned", "in_progress", "completed", "dropped")
PARAM_KEYS = ("radius_m", "min_size", "max_size", "max_span_m", "within", "attach_m", "min_area_ha")


def _params(request: Request) -> svc.ClusterParams:
    q = request.query_params
    raw = {k: q[k] for k in PARAM_KEYS if q.get(k) not in (None, "")}
    for k in ("max_size", "max_span_m", "attach_m"):         # "none": no limit (left out: the default)
        if str(raw.get(k, "")).lower() in ("none", "null"):
            raw[k] = None
    try:
        return svc.ClusterParams(**raw)
    except ValidationError as e:
        raise HTTPException(422, "; ".join(
            (f"{'.'.join(map(str, x['loc']))}: " if x["loc"] else "") + x["msg"].removeprefix("Value error, ")
            for x in e.errors()))


def _filter_dict(request: Request) -> dict:
    return {k: v for k, v in request.query_params.items() if k in FILTER_PARAM_KEYS and v != ""}


def _wide_criteria(flt: WaterbodyFilter) -> WaterbodyFilter:
    """Dashboard criteria judged per state or district cannot be planned here: a large selection is planned part by
    part (a district, or a block of one), and a part would judge the criteria on its own share of the state or district.
    Cluster generation on the Dashboard works the criteria out once for the whole selection."""
    if flt.loc is not None and flt.loc.active and flt.loc.level in ("state", "district"):
        raise HTTPException(422, f"Criteria judged per {flt.loc.level} cannot be used here, because a large selection is planned in "
                                 "parts. Use Dashboard -> Cluster generation, or judge the criteria per block, gram panchayat or village.")
    return flt


def _run(request: Request, user: User, summary: bool = False) -> tuple[WaterbodyFilter, svc.ClusterParams, dict]:
    flt, p = _wide_criteria(parse_filter(request, user)), _params(request)
    if flt.cluster is not None or flt.cluster_plan is not None:
        raise HTTPException(422, "Cannot cluster the members of another cluster plan")
    try:
        out = svc.compute(flt, p, summary=summary)
    except svc.TooMany as e:
        raise HTTPException(422, str(e))
    out["criteria"] = list(describe(flt, unit="acres"))
    return flt, p, out


def _public(c: dict) -> dict:
    return {k: v for k, v in c.items() if k not in ("member_ids", "hull", "centroid")}


# ---------------------------------------------------------------------------
@router.get("/cluster-plans/preview")
def preview(request: Request, user: User = Depends(analyst_or_admin)):
    """Group the water bodies matching the filters (same URL keys as /water-bodies) into clusters.
    Grouping rules: radius_m, min_size, max_size, max_span_m, within (none|district|block|panchayat|village), attach_m.
    summary=1: only the counts and route lengths (to compare settings side by side)."""
    summary = request.query_params.get("summary") in ("1", "true")
    _, _, out = _run(request, user, summary=summary)
    if summary:
        sizes = [c["wb_count"] for c in out.pop("clusters")]
        return {**out, "largest": max(sizes, default=0), "smallest": min(sizes, default=0)}
    out["geojson"] = svc.to_geojson(out["clusters"])
    out["geojson"]["features"] += svc.unclustered_geojson(out["unclustered_items"])
    out["clusters"] = [_public(c) for c in out["clusters"]]
    return out


@router.get("/cluster-plans/parts")
def plan_parts(request: Request, user: User = Depends(analyst_or_admin)):
    """How a selection larger than one run is planned: in parts of whole districts (or the blocks of a district
    that is too large), one after another. See services/clusters.parts."""
    return svc.parts(_wide_criteria(parse_filter(request, user)))


class PlanIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    note: str | None = None
    # planned in parts (/cluster-plans/parts): this request is the first part; `filters` is the whole selection
    part: bool = False
    filters: dict[str, str] | None = None


@router.post("/cluster-plans", status_code=201)
def create_plan(body: PlanIn, request: Request, user: User = Depends(analyst_or_admin)):
    """Compute clusters for the filters + rules in the query string and save them as a plan."""
    flt, p, out = _run(request, user)
    if not out["clusters"] and not body.part:
        raise HTTPException(422, "No clusters found with these rules: increase the distance or lower the minimum size.")
    params = {**p.model_dump(), **({"parts_done": [svc.part_key(flt)]} if body.part else {})}
    filters = {k: v for k, v in (body.filters or {}).items() if k in FILTER_PARAM_KEYS and v != ""} if body.filters \
        else _filter_dict(request)
    with db.long_transaction() as conn:
        plan = conn.execute(
            """INSERT INTO cluster_plan (name, filters, params, note, input_count, created_by)
               VALUES (%s, %s, %s, %s, %s, %s) RETURNING id""",
            (body.name, Jsonb(filters), Jsonb(params), body.note, out["input_count"], user.id),
        ).fetchone()
        pid = plan["id"]
        _insert_clusters(conn, pid, out["clusters"], 0)
    return {"id": pid, "cluster_count": len(out["clusters"]), "clustered": out["clustered"],
            "unclustered": out["unclustered"]}


@router.post("/cluster-plans/{pid}/parts", status_code=201)
def add_part(pid: int, request: Request, user: User = Depends(analyst_or_admin)):
    """Add one more part of a large selection to the plan made from its first part, with the plan's own rules.
    A part sent again (e.g. after a lost connection) is not added twice."""
    flt = _wide_criteria(parse_filter(request, user))
    with db.long_transaction() as conn:
        plan = conn.execute("SELECT id, params FROM cluster_plan WHERE id = %s FOR UPDATE", (pid,)).fetchone()
        if not plan:
            raise HTTPException(404, "Cluster plan not found")
        key = svc.part_key(flt)
        done = (plan["params"] or {}).get("parts_done") or []
        if key in done:
            return {"id": pid, "cluster_count": 0, "clustered": 0, "unclustered": 0, "already": True}
        p = svc.ClusterParams(**{k: v for k, v in (plan["params"] or {}).items() if k in PARAM_KEYS})
        try:
            out = svc.compute(flt, p)
        except svc.TooMany as e:
            raise HTTPException(422, str(e))
        seq0 = conn.execute("SELECT coalesce(max(seq), 0) AS s FROM plan_cluster WHERE plan_id = %s", (pid,)).fetchone()["s"]
        _insert_clusters(conn, pid, out["clusters"], seq0)
        conn.execute("""UPDATE cluster_plan SET input_count = input_count + %s, updated_at = now(),
                            params = params || jsonb_build_object('parts_done', %s::jsonb) WHERE id = %s""",
                     (out["input_count"], json.dumps(done + [key]), pid))
    return {"id": pid, "cluster_count": len(out["clusters"]), "clustered": out["clustered"],
            "unclustered": out["unclustered"]}


def _insert_clusters(conn, pid: int, clusters: list[dict], seq0: int) -> None:
    cids, wids, orders = [], [], []
    for c in clusters:
        cid = conn.execute(
            """INSERT INTO plan_cluster (plan_id, seq, name, wb_count, total_area_ha, span_m, route_m,
                   avg_road_dist_m, villages, district_id, block_id, centroid, hull)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s,
                       ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326), ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326))
               RETURNING id""",
            (pid, seq0 + c["seq"], c["name"], c["wb_count"], c["total_area_ha"], c["span_m"], c["route_m"],
             c["avg_road_dist_m"], c["villages"], c["district_id"], c["block_id"],
             json.dumps(c["centroid"]), json.dumps(c["hull"]) if c["hull"] else None),
        ).fetchone()["id"]
        for i, w in enumerate(c["member_ids"], start=1):
            cids.append(cid); wids.append(w); orders.append(i)
    if cids:
        conn.execute(
            """INSERT INTO plan_cluster_member (cluster_id, waterbody_id, visit_order)
               SELECT * FROM unnest(%s::int[], %s::bigint[], %s::int[])""", (cids, wids, orders))


@router.get("/cluster-plans")
def list_plans(_: User = Depends(analyst_or_admin)):
    return db.fetch_all(
        """SELECT p.id, p.name, p.status, p.note, p.filters, p.params, p.input_count, p.created_at, p.updated_at,
                  u.full_name AS created_by,
                  count(c.id)::int AS cluster_count, coalesce(sum(c.wb_count), 0)::int AS wb_count,
                  coalesce(sum(c.total_area_ha), 0) AS total_area_ha,
                  count(c.id) FILTER (WHERE c.status = 'completed')::int AS completed,
                  count(c.id) FILTER (WHERE c.assigned_user_id IS NOT NULL)::int AS assigned
           FROM cluster_plan p LEFT JOIN plan_cluster c ON c.plan_id = p.id
           LEFT JOIN app_user u ON u.id = p.created_by
           GROUP BY p.id, u.full_name ORDER BY p.created_at DESC"""
    )


def _plan(pid: int) -> dict:
    plan = db.fetch_one(
        """SELECT p.*, u.full_name AS created_by_name FROM cluster_plan p
           LEFT JOIN app_user u ON u.id = p.created_by WHERE p.id = %s""", (pid,))
    if not plan:
        raise HTTPException(404, "Cluster plan not found")
    return plan


@router.get("/cluster-plans/{pid}")
def get_plan(pid: int, _: User = Depends(analyst_or_admin)):
    plan = _plan(pid)
    rows = db.fetch_all(
        """SELECT c.id, c.seq, c.name, c.status, c.assigned_user_id, u.full_name AS assigned_to, c.due_date, c.note,
                  c.wb_count, c.total_area_ha, c.span_m, c.route_m, c.avg_road_dist_m, c.villages,
                  c.district_id, c.block_id, di.name AS district, bl.name AS block,
                  ST_AsGeoJSON(c.centroid, 6)::json AS centroid, ST_AsGeoJSON(c.hull, 6)::json AS hull,
                  ARRAY[ST_XMin(coalesce(c.hull, c.centroid)), ST_YMin(coalesce(c.hull, c.centroid)),
                        ST_XMax(coalesce(c.hull, c.centroid)), ST_YMax(coalesce(c.hull, c.centroid))] AS bbox,
                  s.present, s.surveyed, s.intervention, coalesce(v.names, '{}') AS village_names
           FROM plan_cluster c
           LEFT JOIN app_user u ON u.id = c.assigned_user_id
           LEFT JOIN admin_unit di ON di.id = c.district_id
           LEFT JOIN admin_unit bl ON bl.id = c.block_id
           LEFT JOIN LATERAL (
               SELECT count(*)::int AS present,
                      count(*) FILTER (WHERE w.survey_status = 'surveyed')::int AS surveyed,
                      count(*) FILTER (WHERE w.intervention_status <> 'none')::int AS intervention
               FROM plan_cluster_member m JOIN waterbody w ON w.id = m.waterbody_id WHERE m.cluster_id = c.id) s ON true
           LEFT JOIN LATERAL (          -- its villages, the one with most of its water bodies first
               SELECT array_agg(vi.name ORDER BY x.n DESC, vi.name, vi.id) AS names
               FROM (SELECT w.calc_village_id AS vid, count(*) AS n
                     FROM plan_cluster_member m JOIN waterbody w ON w.id = m.waterbody_id
                     WHERE m.cluster_id = c.id AND w.calc_village_id IS NOT NULL GROUP BY 1) x
               JOIN admin_unit vi ON vi.id = x.vid) v ON true
           WHERE c.plan_id = %s ORDER BY c.seq""", (pid,))
    geo = svc.to_geojson(rows)
    for r in rows:
        r.pop("hull"); r.pop("centroid")
    ext = db.fetch_one(
        "SELECT ST_XMin(e) x0, ST_YMin(e) y0, ST_XMax(e) x1, ST_YMax(e) y1 FROM "
        "(SELECT ST_Extent(coalesce(hull, centroid))::geometry e FROM plan_cluster WHERE plan_id = %s) s", (pid,))
    plan["bbox"] = [ext["x0"], ext["y0"], ext["x1"], ext["y1"]] if ext and ext["x0"] is not None else None
    plan["criteria"] = list(describe(WaterbodyFilter.from_params(plan["filters"]), unit="acres"))
    plan["clusters"] = rows
    plan["geojson"] = geo
    return plan


class PlanPatch(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=120)
    status: str | None = Field(None, pattern="^(draft|approved|archived)$")
    note: str | None = None


@router.patch("/cluster-plans/{pid}")
def update_plan(pid: int, body: PlanPatch, _: User = Depends(analyst_or_admin)):
    _plan(pid)
    sets = {k: v for k, v in body.model_dump(exclude_unset=True).items()}
    if not sets:
        raise HTTPException(400, "Nothing to update")
    cols = ", ".join(f"{k} = %({k})s" for k in sets)
    with db.long_transaction() as conn:
        row = conn.execute(f"UPDATE cluster_plan SET {cols}, updated_at = now() WHERE id = %(id)s "
                           "RETURNING id, name, status, note", {**sets, "id": pid}).fetchone()
        # archiving frees water bodies that exist only for plans (browser plans), unless surveyed / assigned
        row["released_waterbodies"] = plan_package.release_planned(conn) if sets.get("status") == "archived" else 0
    return row


@router.delete("/cluster-plans/{pid}", status_code=204)
def delete_plan(pid: int, _: User = Depends(analyst_or_admin)):
    """Deletes the plan and its clusters. Field assignments already made are kept; water bodies that
    existed only for this plan (made in the browser) are removed unless they have field work."""
    with db.long_transaction() as conn:
        conn.execute("DELETE FROM cluster_plan WHERE id = %s", (pid,))
        plan_package.release_planned(conn)
    return Response(status_code=204)


# ---------------------------------------------------------------------------
class ClusterPatch(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=120)
    status: str | None = None
    due_date: dt.date | None = None
    note: str | None = None


@router.patch("/clusters/{cid}")
def update_cluster(cid: int, body: ClusterPatch, _: User = Depends(analyst_or_admin)):
    sets = body.model_dump(exclude_unset=True)
    if "status" in sets and sets["status"] not in CLUSTER_STATUSES:
        raise HTTPException(422, f"status must be one of {', '.join(CLUSTER_STATUSES)}")
    if not sets:
        raise HTTPException(400, "Nothing to update")
    cols = ", ".join(f"{k} = %({k})s" for k in sets)
    row = db.fetch_one(f"UPDATE plan_cluster SET {cols} WHERE id = %(id)s RETURNING id, plan_id, name, status, due_date, note",
                       {**sets, "id": cid})
    if not row:
        raise HTTPException(404, "Cluster not found")
    db.execute("UPDATE cluster_plan SET updated_at = now() WHERE id = %s", (row["plan_id"],))
    return row


class ClusterAssign(BaseModel):
    user_id: int
    due_date: dt.date | None = None


@router.post("/clusters/{cid}/assign")
def assign_cluster(cid: int, body: ClusterAssign, user: User = Depends(analyst_or_admin)):
    """Assign every water body of the cluster to one field worker, in visit order."""
    c = db.fetch_one("SELECT c.id, c.name, c.wb_count, p.name AS plan FROM plan_cluster c "
                     "JOIN cluster_plan p ON p.id = c.plan_id WHERE c.id = %s", (cid,))
    if not c:
        raise HTTPException(404, "Cluster not found")
    if not db.fetch_one("SELECT 1 FROM app_user WHERE id = %s AND is_active", (body.user_id,)):
        raise HTTPException(404, "User not found")
    with db.long_transaction() as conn:
        n = conn.execute(
            """INSERT INTO field_assignment (waterbody_id, user_id, assigned_by, due_date, note)
               SELECT m.waterbody_id, %(u)s, %(by)s, %(due)s,
                      format('Cluster %%s (%%s) · stop %%s of %%s', %(name)s::text, %(plan)s::text, m.visit_order, %(n)s::int)
               FROM plan_cluster_member m WHERE m.cluster_id = %(cid)s
               ON CONFLICT (waterbody_id, user_id) DO UPDATE
                 SET status = 'open', due_date = EXCLUDED.due_date, note = EXCLUDED.note""",
            {"u": body.user_id, "by": user.id, "due": body.due_date, "name": c["name"], "plan": c["plan"],
             "n": c["wb_count"], "cid": cid},
        ).rowcount
        conn.execute(
            """UPDATE plan_cluster SET assigned_user_id = %s, due_date = %s,
                      status = CASE WHEN status IN ('proposed', 'approved') THEN 'assigned' ELSE status END
               WHERE id = %s""", (body.user_id, body.due_date, cid))
        # surveys done before the assignment count (012_functions_cluster_progress.sql)
        conn.execute("SELECT jj_cluster_progress(array_agg(waterbody_id)) FROM plan_cluster_member WHERE cluster_id = %s",
                     (cid,))
    return {"assigned": n}


@router.get("/clusters/{cid}/members")
def cluster_members(cid: int, _: User = Depends(analyst_or_admin)):
    from .waterbodies import LIST_COLS, LIST_JOINS
    return db.fetch_all(
        f"""SELECT m.visit_order, {LIST_COLS} FROM plan_cluster_member m
            JOIN waterbody w ON w.id = m.waterbody_id {LIST_JOINS}
            WHERE m.cluster_id = %s ORDER BY m.visit_order""", (cid,))


# ---------------------------------------------------------------------------
def _scope(user_id: int | None, village: str | None) -> str:
    """Who and where a village list is for, in words (the "About this plan" sheet)."""
    if user_id is None:
        who = "Every field worker"
    elif user_id == 0:
        who = "Clusters not assigned yet"
    else:
        u = db.fetch_one("SELECT full_name, email FROM app_user WHERE id = %s", (user_id,))
        who = (u["full_name"] or u["email"]) if u else f"User {user_id}"
    return who + (f' · villages matching "{village.strip()}"' if village and village.strip() else "")


MAX_DOWNLOAD = 4_300_000      # bytes: the hosting sends at most 4.5 MB in one answer


def _fits(size: int) -> None:
    if size > MAX_DOWNLOAD:
        raise HTTPException(413, f"This download is too big to send ({size / 1e6:.1f} MB; the most is 4 MB). "
                                 "Choose one field worker or type a village name, then download again.")


@router.get("/cluster-plans/{pid}/villages")
def plan_villages(pid: int, user_id: int | None = None, village_name: str | None = None, _: User = Depends(analyst_or_admin)):
    """The plan's villages, for sending teams: ponds in each, already surveyed, clusters, field workers, due date
    and a map link. user_id: one field worker's clusters (0: clusters nobody has yet); village_name: names containing it."""
    _plan(pid)
    vs = village_sheet.villages(pid, user_id, village_name)
    return {"villages": vs, "totals": {"villages": len(vs), "ponds": sum(v["ponds"] for v in vs),
                                       "surveyed": sum(v["surveyed"] for v in vs), "to_visit": sum(v["to_visit"] for v in vs)}}


@router.get("/cluster-plans/{pid}/export")
def export_plan(pid: int, format: str = "csv", user_id: int | None = None, village_name: str | None = None,
                wrap: bool = False, _: User = Depends(analyst_or_admin)):
    """The plan as a file (formats below). wrap=1: the same file inside an ordinary JSON answer
    ({filename, content_type, base64}) that the page saves itself: download managers and web shields that
    intercept or reset "file download" answers leave it alone."""
    r = _export(pid, format, user_id, village_name, _)
    if not wrap:
        return r
    body = bytes(r.body)
    _fits(len(body) * 4 // 3 + 400)                  # base64 makes it a third bigger
    name = re.search(r'filename="([^"]+)"', r.headers.get("content-disposition", ""))
    return {"filename": name.group(1) if name else f"cluster_plan_{pid}", "size": len(body),
            "content_type": r.headers.get("content-type", "application/octet-stream"),
            "base64": base64.b64encode(body).decode("ascii")}


def _export(pid: int, format: str, user_id: int | None, village_name: str | None, _: User) -> Response:
    """csv: one row per water body (cluster, visit order, location). geojson: cluster outlines with stats.
    package: ONE file with every layer of the plan (clusters, water bodies, nearby rivers/canals/roads…) that
    the app can open again (Cluster Planning → Open plan file) or import as a plan.
    For sending teams (user_id / village_name narrow them, as for /villages): village_sheet: an Excel workbook (Villages,
    Ponds by village, About this plan); villages: CSV, one row per village; village_ponds: CSV, every pond by village."""
    plan = _plan(pid)
    stamp = dt.date.today().isoformat()
    safe = "".join(ch if ch.isalnum() else "_" for ch in plan["name"])[:40]
    if format in ("village_sheet", "villages", "village_ponds"):
        vs = village_sheet.villages(pid, user_id, village_name) if format != "village_ponds" else []
        ps = village_sheet.ponds(pid, user_id, village_name) if format != "villages" else []
        if format == "village_sheet":
            data = village_sheet.workbook(plan, vs, ps, _scope(user_id, village_name))
            _fits(len(data))
            return Response(data, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                            headers={"Content-Disposition": f'attachment; filename="villages_{safe}_{stamp}.xlsx"'})
        body = village_sheet.villages_csv(vs) if format == "villages" else village_sheet.ponds_csv(ps)
        _fits(len(body.encode("utf-8")))
        return Response(body, media_type="text/csv; charset=utf-8", headers={
            "Content-Disposition": f'attachment; filename="{format}_{safe}_{stamp}.csv"'})
    if format == "package":
        return Response(plan_package.dumps(plan_package.build(pid)), media_type="application/geo+json", headers={
            "Content-Disposition": f'attachment; filename="{safe}_{stamp}.jjplan.geojson"'})
    if format == "geojson":
        full = get_plan(pid, _)
        body = json.dumps({**full["geojson"], "features": [f for f in full["geojson"]["features"] if f["properties"]["kind"] == "hull"]})
        return Response(body, media_type="application/geo+json", headers={
            "Content-Disposition": f'attachment; filename="cluster_plan_{safe}_{stamp}.geojson"'})
    if format not in ("csv", "gpx"):
        raise HTTPException(422, "format must be csv, gpx, geojson, package, village_sheet, villages or village_ponds")
    rows = db.fetch_all(
        """SELECT c.seq AS cluster_no, c.name AS cluster, c.status AS cluster_status, u.full_name AS assigned_to,
                  m.visit_order, w.id AS waterbody_id, w.source_id, w.source_type AS waterbody_type,
                  round(w.analysis_area_ha::numeric, 3) AS area_ha, round(w.road_dist_m::numeric, 0) AS road_dist_m,
                  vi.name AS village, pa.name AS panchayat, bl.name AS block, di.name AS district,
                  round(ST_Y(w.rep_point)::numeric, 6) AS lat, round(ST_X(w.rep_point)::numeric, 6) AS lon,
                  w.survey_status, w.intervention_status
           FROM plan_cluster c JOIN plan_cluster_member m ON m.cluster_id = c.id
           JOIN waterbody w ON w.id = m.waterbody_id
           LEFT JOIN app_user u ON u.id = c.assigned_user_id
           LEFT JOIN admin_unit di ON di.id = w.calc_district_id
           LEFT JOIN admin_unit bl ON bl.id = w.calc_block_id
           LEFT JOIN admin_unit pa ON pa.id = w.calc_panchayat_id
           LEFT JOIN admin_unit vi ON vi.id = w.calc_village_id
           WHERE c.plan_id = %s ORDER BY c.seq, m.visit_order""", (pid,))
    if format == "gpx":
        return Response(route_gpx(plan["name"], rows), media_type="application/gpx+xml", headers={
            "Content-Disposition": f'attachment; filename="cluster_plan_{safe}_{stamp}.gpx"'})
    buf = io.StringIO()
    buf.write("﻿")  # Excel-friendly UTF-8
    cols = ["cluster_no", "cluster", "cluster_status", "assigned_to", "visit_order", "waterbody_id", "source_id",
            "waterbody_type", "area_acres", "area_ha", "road_dist_m", "village", "panchayat", "block", "district", "lat",
            "lon", "survey_status", "intervention_status"]
    w = csv.DictWriter(buf, fieldnames=cols)
    w.writeheader()
    w.writerows({**r, "area_acres": None if r.get("area_ha") is None else round(acres(r["area_ha"]), 3)} for r in rows)
    return Response(buf.getvalue(), media_type="text/csv; charset=utf-8", headers={
        "Content-Disposition": f'attachment; filename="cluster_plan_{safe}_{stamp}.csv"'})


def route_gpx(title: str, rows: list[dict]) -> str:
    """GPX for phone map apps (Organic Maps, OsmAnd, Google Earth, QGIS): a waypoint per water body,
    named by cluster and stop, and one track per cluster through its stops in visit order.
    Same layout as the per-cluster file the app makes (frontend/src/lib/route.ts)."""
    def pt(tag: str, r: dict, inner: str = "") -> str:
        return f'<{tag} lat="{r["lat"]}" lon="{r["lon"]}">{inner}</{tag}>'

    def desc(r: dict) -> str:
        bits = [f"Water body {r['waterbody_id']}", r.get("village"),
                fmt_acres(r["area_ha"]) if r.get("area_ha") is not None else None]
        return " · ".join(str(b) for b in bits if b)

    by: dict[str, list[dict]] = {}
    for r in rows:
        if r["lat"] is not None:
            by.setdefault(r["cluster"], []).append(r)
    wpts = [pt("wpt", r, f"<name>{escape(r['cluster'])} · stop {r['visit_order']}</name><desc>{escape(desc(r))}</desc>")
            for c in by.values() for r in c]
    trks = [f"<trk><name>{escape(name)}</name><trkseg>" + "".join(pt("trkpt", r) for r in c) + "</trkseg></trk>"
            for name, c in by.items()]
    head = ('<?xml version="1.0" encoding="UTF-8"?>',
            '<gpx version="1.1" creator="Jaljeevika Water Body Cluster Planning" xmlns="http://www.topografix.com/GPX/1/1">',
            f"<metadata><name>{escape(title)}</name></metadata>")
    return "\n".join([*head, *wpts, *trks, "</gpx>", ""])


class PackageIn(BaseModel):
    package: dict
    name: str | None = Field(None, max_length=120)


@router.post("/cluster-plans/import", status_code=201)
def import_plan(body: PackageIn, user: User = Depends(analyst_or_admin)):
    """Recreate a plan from a plan package (.jjplan.geojson). Water bodies are matched by id + source id,
    then by source id + dataset name; assignments to field workers are not carried over."""
    try:
        res = plan_package.import_package(body.package, user.id, body.name)
    except (ValueError, KeyError, TypeError) as e:
        raise HTTPException(422, f"Cannot import this plan file: {e}")
    if res.get("created"):
        from .datasets import refresh_grid_if_needed   # new water bodies: the main map's clusters include them
        refresh_grid_if_needed("waterbody")
    return res
