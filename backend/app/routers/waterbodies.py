"""Water bodies: list, details, statistics, candidates, tiles, export."""
from __future__ import annotations

import datetime as dt
import re

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field

from .. import cache, db
from ..auth import User, admin_only, analyst_or_admin, any_user
from ..config import get_settings
from ..deps import parse_filter, waterbody_filter
from ..filters import INTERVENTION_STATUSES, SURVEY_STATUSES, WaterbodyFilter, build_where, describe
from ..services import export as exporter
from ..services import stats as stats_svc
from ..services import tiles

router = APIRouter(tags=["water bodies"])

SORTS = {
    "id": "w.id",
    "area_desc": "w.analysis_area_ha DESC NULLS LAST, w.id",
    "area_asc": "w.analysis_area_ha ASC NULLS LAST, w.id",
    "road_asc": "w.road_dist_m ASC NULLS LAST, w.id",
    "village": "vi.name NULLS LAST, w.id",
}

LIST_COLS = """
    w.id, w.source_id, w.dataset_id, w.source_type AS waterbody_type,
    round(w.analysis_area_ha::numeric, 3)::float8 AS area_ha,
    round(w.source_area_ha::numeric, 3)::float8 AS source_area_ha,
    round(w.road_dist_m::numeric, 1)::float8 AS road_dist_m,
    round(w.river_dist_m::numeric, 0)::float8 AS river_dist_m,
    round(w.canal_dist_m::numeric, 0)::float8 AS canal_dist_m,
    w.survey_status, w.intervention_status, w.cross_boundary_flag,
    di.name AS district, bl.name AS block, vi.name AS village, pa.name AS panchayat,
    round(ST_Y(w.rep_point)::numeric, 6)::float8 AS lat, round(ST_X(w.rep_point)::numeric, 6)::float8 AS lon
"""
LIST_JOINS = """
    LEFT JOIN admin_unit di ON di.id = w.calc_district_id
    LEFT JOIN admin_unit bl ON bl.id = w.calc_block_id
    LEFT JOIN admin_unit vi ON vi.id = w.calc_village_id
    LEFT JOIN admin_unit pa ON pa.id = w.calc_panchayat_id
"""


def _list(flt: WaterbodyFilter, sort: str, limit: int, offset: int) -> dict:
    if sort not in SORTS:
        raise HTTPException(422, f"sort must be one of {', '.join(SORTS)}")
    wh = build_where(flt)
    rows = db.fetch_all(
        f"""SELECT {LIST_COLS} FROM waterbody w {LIST_JOINS}
            WHERE {wh.sql} ORDER BY {SORTS[sort]} LIMIT %(lim)s OFFSET %(off)s""",
        {**wh.params, "lim": limit, "off": offset},
    )
    total = db.fetch_one(
        f"SELECT count(*) AS n, coalesce(sum(w.analysis_area_ha), 0) AS area FROM waterbody w WHERE {wh.sql}",
        wh.params,
    )
    return {"total": total["n"], "total_area_ha": total["area"], "limit": limit, "offset": offset, "items": rows}


@router.get("/water-bodies")
def list_waterbodies(
    flt: WaterbodyFilter = Depends(waterbody_filter),
    sort: str = "area_desc",
    limit: int = Query(50, ge=1, le=5000),
    offset: int = Query(0, ge=0),
):
    return _list(flt, sort, limit, offset)


# statistics are worked out once per data version and read back after that (app/cache.py)
@router.get("/water-bodies/stats")
def waterbody_stats(flt: WaterbodyFilter = Depends(waterbody_filter)):
    return cache.cached_json(cache.key("stats", flt), lambda: stats_svc.full_stats(flt))


@router.get("/water-bodies/breakdown")
def waterbody_breakdown(level: str | None = None, flt: WaterbodyFilter = Depends(waterbody_filter)):
    if level and level not in ("district", "block", "panchayat", "village"):
        raise HTTPException(422, "level must be district, block, panchayat or village")
    return cache.cached_json(cache.key("breakdown", flt, level), lambda: stats_svc.breakdown(flt, level))


@router.get("/water-bodies/by-type")
def waterbody_by_type(flt: WaterbodyFilter = Depends(waterbody_filter)):
    return cache.cached_json(cache.key("by-type", flt), lambda: stats_svc.by_type(flt))


def _extent(flt: WaterbodyFilter) -> list[float] | None:
    wh = build_where(flt)
    row = db.fetch_one(
        f"""SELECT ST_XMin(e) AS minx, ST_YMin(e) AS miny, ST_XMax(e) AS maxx, ST_YMax(e) AS maxy
            FROM (SELECT ST_Extent(w.rep_point)::geometry AS e FROM waterbody w WHERE {wh.sql}) s""",
        wh.params,
    )
    return None if not row or row["minx"] is None else [row["minx"], row["miny"], row["maxx"], row["maxy"]]


@router.get("/water-bodies/extent")
def waterbody_extent(flt: WaterbodyFilter = Depends(waterbody_filter)):
    """Box around the matching ponds (for fitting the map). Everything / chosen states, districts, blocks:
    from the cluster grid (instant, up to one ~6 km cell wider); any other filter: measured, then kept."""
    answered, box = tiles.grid_extent(flt)
    if answered:
        return box
    return cache.cached_json(cache.key("extent", flt), lambda: _extent(flt))


@router.get("/water-bodies/near-road")
def near_road(
    request: Request,
    distance: float = Query(500, gt=0, le=50_000, description="metres"),
    sort: str = "road_asc",
    limit: int = Query(50, ge=1, le=5000),
    offset: int = 0,
    user: User = Depends(any_user),
):
    flt = parse_filter(request, user)
    flt.road_max = distance
    return _list(flt, sort, limit, offset)


@router.get("/candidate-water-bodies")
def candidates(
    flt: WaterbodyFilter = Depends(waterbody_filter),
    sort: str = "area_desc",
    limit: int = Query(100, ge=1, le=5000),
    offset: int = 0,
):
    """Transparent, rule-based candidate selection: every filter is explicit and listed back."""
    out = _list(flt, sort, limit, offset)
    out["criteria"] = list(describe(flt))
    return out


# ---------------------------------------------------------------------------
@router.get("/water-bodies/{wb_id}")
def waterbody_detail(wb_id: int, user: User = Depends(any_user)):
    row = db.fetch_one(
        """
        SELECT w.id, w.dataset_id, d.name AS dataset_name, d.category AS dataset_category,
               w.source_id, w.source_name, w.source_type, w.source_area_ha, w.source_lat, w.source_lon,
               -- NULL in a compact row means "the dataset's value" (packs, 013_multistate.sql)
               coalesce(w.source, d.source) AS source, coalesce(w.source_agency, d.source_agency) AS source_agency,
               coalesce(w.source_date, d.source_date) AS source_date, coalesce(w.original_crs, d.original_crs) AS original_crs,
               jj_wb_attributes(w.dataset_id, w.attr_profile, w.original_attributes, w.source_id, w.source_name, w.source_type, w.source_area_ha, w.source_lat, w.source_lon) AS original_attributes,
               w.geom_was_invalid, w.geom_invalid_reason, w.geom_repair_method, w.source_id_duplicate,
               GeometryType(w.geom) AS geometry_type,
               w.calc_area_ha, w.calc_perimeter_m, w.analysis_area_ha,
               ST_Y(w.rep_point) AS lat, ST_X(w.rep_point) AS lon,
               w.admin_assign_method, w.cross_boundary_flag, w.cross_district, w.cross_block,
               w.cross_village, w.cross_panchayat, w.road_dist_m, w.river_dist_m, w.canal_dist_m, w.derived_at,
               w.survey_status, w.intervention_status, w.last_survey_id, w.updated_at,
               st.name AS state, di.name AS district, bl.name AS block, pa.name AS panchayat,
               vi.name AS village, vi.code AS village_code,
               w.calc_state_id, w.calc_district_id, w.calc_block_id, w.calc_panchayat_id, w.calc_village_id,
               r.name AS road_name, r.feature_class AS road_class, r.original_attributes ->> 'ref' AS road_ref,
               ST_AsGeoJSON(w.geom, 7)::json AS geometry,
               CASE WHEN r.id IS NOT NULL THEN ST_AsGeoJSON(ST_ShortestLine(w.geom, r.geom), 7)::json END AS road_link,
               ARRAY[ST_XMin(w.geom), ST_YMin(w.geom), ST_XMax(w.geom), ST_YMax(w.geom)] AS bbox
        FROM waterbody w
        JOIN dataset d ON d.id = w.dataset_id
        LEFT JOIN admin_unit st ON st.id = w.calc_state_id
        LEFT JOIN admin_unit di ON di.id = w.calc_district_id
        LEFT JOIN admin_unit bl ON bl.id = w.calc_block_id
        LEFT JOIN admin_unit pa ON pa.id = w.calc_panchayat_id
        LEFT JOIN admin_unit vi ON vi.id = w.calc_village_id
        LEFT JOIN layer_feature r ON r.id = w.nearest_road_id
        WHERE w.id = %s
        """,
        (wb_id,),
    )
    if not row:
        raise HTTPException(404, "Water body not found")
    if user.is_field and not db.fetch_one(
        "SELECT 1 FROM field_assignment WHERE waterbody_id = %s AND user_id = %s AND status <> 'cancelled'",
        (wb_id, user.id),
    ):
        raise HTTPException(403, "This water body is not assigned to you")
    row["splits"] = db.fetch_all(
        """SELECT s.level, u.name, u.id AS admin_unit_id, round(s.area_ha::numeric, 4)::float8 AS area_ha
           FROM waterbody_admin_split s JOIN admin_unit u ON u.id = s.admin_unit_id
           WHERE s.waterbody_id = %s
           ORDER BY array_position(ARRAY['district','block','panchayat','village'], s.level), s.area_ha DESC""",
        (wb_id,),
    )
    row["assignments"] = db.fetch_all(
        """SELECT fa.id, fa.user_id, u.full_name, u.email, fa.due_date, fa.status, fa.note, fa.created_at
           FROM field_assignment fa JOIN app_user u ON u.id = fa.user_id WHERE fa.waterbody_id = %s
           ORDER BY fa.created_at DESC""",
        (wb_id,),
    )
    row["interventions"] = db.fetch_all(
        "SELECT * FROM intervention WHERE waterbody_id = %s ORDER BY created_at DESC", (wb_id,)
    )
    row["survey_count"] = db.fetch_one("SELECT count(*) AS n FROM survey WHERE waterbody_id = %s", (wb_id,))["n"]
    row["details"] = _details(wb_id)
    return row


# ---------------------------------------------------------------------------
# farmer / owner details, typed in on the water body page (018_waterbody_detail.sql)
# ---------------------------------------------------------------------------
OWNER_TYPES = ("gram_panchayat", "government", "private", "community", "other")
DETAIL_STATUSES = ("active", "leased", "not_in_use", "under_repair", "disputed", "other")
PRODUCTION_UNITS = ("kg", "quintal", "tonne")
PHONE = re.compile(r"^\+?[0-9][0-9 -]{5,18}[0-9]$")


class DetailsIn(BaseModel):
    farmer_name: str | None = Field(None, max_length=120)
    owner_type: str | None = None
    owner_name: str | None = Field(None, max_length=120)
    production_amount: float | None = Field(None, ge=0, le=1e9)
    production_unit: str | None = None
    status: str | None = None
    phone: str | None = Field(None, max_length=24)
    other_info: str | None = Field(None, max_length=1000)


def _details(wb_id: int) -> dict | None:
    return db.fetch_one(
        """SELECT d.farmer_name, d.owner_type, d.owner_name, d.production_amount::float8 AS production_amount,
                  d.production_unit, d.status, d.phone, d.other_info, d.updated_at, u.full_name AS updated_by_name
           FROM waterbody_detail d LEFT JOIN app_user u ON u.id = d.updated_by WHERE d.waterbody_id = %s""", (wb_id,))


@router.put("/water-bodies/{wb_id}/details")
def save_details(wb_id: int, body: DetailsIn, user: User = Depends(any_user)):
    """Farmer and owner details. Admins and analysts: any water body; field workers: the ones assigned to them."""
    from .surveys import _check_access
    _check_access(user, wb_id)
    v = {k: (x.strip() or None) if isinstance(x, str) else x for k, x in body.model_dump().items()}
    for key, allowed in (("owner_type", OWNER_TYPES), ("status", DETAIL_STATUSES), ("production_unit", PRODUCTION_UNITS)):
        if v[key] is not None and v[key] not in allowed:
            raise HTTPException(422, f"{key.replace('_', ' ').capitalize()} must be one of: {', '.join(allowed)}")
    if v["phone"] is not None and not (PHONE.match(v["phone"]) and 7 <= sum(ch.isdigit() for ch in v["phone"]) <= 15):
        raise HTTPException(422, "Phone number: 7 to 15 digits, may start with + (for example +91 98765 43210)")
    if v["production_amount"] is not None and v["production_unit"] is None:
        v["production_unit"] = "quintal"
    db.execute(
        """INSERT INTO waterbody_detail (waterbody_id, farmer_name, owner_type, owner_name, production_amount, production_unit,
                                         status, phone, other_info, updated_by, updated_at)
           VALUES (%(id)s, %(farmer_name)s, %(owner_type)s, %(owner_name)s, %(production_amount)s, %(production_unit)s,
                   %(status)s, %(phone)s, %(other_info)s, %(by)s, now())
           ON CONFLICT (waterbody_id) DO UPDATE SET farmer_name = EXCLUDED.farmer_name, owner_type = EXCLUDED.owner_type,
               owner_name = EXCLUDED.owner_name, production_amount = EXCLUDED.production_amount,
               production_unit = EXCLUDED.production_unit, status = EXCLUDED.status, phone = EXCLUDED.phone,
               other_info = EXCLUDED.other_info, updated_by = EXCLUDED.updated_by, updated_at = now()""",
        {**v, "id": wb_id, "by": user.id})
    return _details(wb_id)


class StatusIn(BaseModel):
    survey_status: str | None = None
    intervention_status: str | None = None


@router.patch("/water-bodies/{wb_id}/status")
def set_status(wb_id: int, body: StatusIn, _: User = Depends(analyst_or_admin)):
    sets, params = [], []
    if body.survey_status is not None:
        if body.survey_status not in SURVEY_STATUSES:
            raise HTTPException(422, "invalid survey_status")
        sets.append("survey_status = %s"); params.append(body.survey_status)
    if body.intervention_status is not None:
        if body.intervention_status not in INTERVENTION_STATUSES:
            raise HTTPException(422, "invalid intervention_status")
        sets.append("intervention_status = %s"); params.append(body.intervention_status)
    if not sets:
        raise HTTPException(400, "Nothing to update")
    row = db.fetch_one(
        f"UPDATE waterbody SET {', '.join(sets)}, updated_at = now() WHERE id = %s "
        "RETURNING id, survey_status, intervention_status",
        (*params, wb_id),
    )
    if not row:
        raise HTTPException(404, "Water body not found")
    return row


# ---------------------------------------------------------------------------
# Vector tiles
# ---------------------------------------------------------------------------
@router.get("/tiles/waterbodies/{z}/{x}/{y}.pbf")
def waterbody_tiles(z: int, x: int, y: int, flt: WaterbodyFilter = Depends(waterbody_filter)):
    if not (0 <= z <= 22):
        raise HTTPException(400, "bad zoom")
    data = tiles.waterbody_tile(z, x, y, flt)
    return Response(data, media_type="application/vnd.mapbox-vector-tile",
                    headers={"Cache-Control": "private, max-age=120"})


# ---------------------------------------------------------------------------
# Export (paged; see services/export.py)
# ---------------------------------------------------------------------------
MEDIA = {"csv": "text/csv; charset=utf-8", "geojson": "application/geo+json",
         "kml": "application/vnd.google-earth.kml+xml"}


@router.get("/export")
def export(
    format: str = Query(pattern="^(csv|geojson|kml)$"),
    part: str = Query("all", pattern="^(all|head|body|tail|count)$"),
    after_id: int = 0,
    limit: int | None = None,
    first: bool | None = None,          # the first page of the whole export (another database's pages follow)
    flt: WaterbodyFilter = Depends(waterbody_filter),
    user: User = Depends(any_user),
):
    if user.is_field:
        raise HTTPException(403, "Field workers cannot export datasets")
    s = get_settings()
    lim = min(limit or s.export_page_size, 5000)
    if part == "count":
        return {"count": exporter.count(flt), "page_size": lim}
    if part == "head":
        return Response(exporter.head(format, flt), media_type=MEDIA[format])
    if part == "tail":
        return Response(exporter.tail(format), media_type=MEDIA[format])
    if part == "body":
        text, nxt = exporter.body(format, flt, after_id, lim, first=(after_id == 0) if first is None else first)
        return Response(text, media_type=MEDIA[format], headers={
            "X-Export-Next": str(nxt or ""), "X-Export-Done": "0" if nxt else "1",
            "Access-Control-Expose-Headers": "X-Export-Next, X-Export-Done"})
    # part == all: single response, for small result sets or non-serverless hosts
    n = exporter.count(flt)
    if n > lim:
        raise HTTPException(413, f"{n} features: use paged export (part=head/body/tail)")
    text, _ = exporter.body(format, flt, 0, lim, first=True)
    stamp = dt.date.today().isoformat()
    return Response(exporter.head(format, flt) + text + exporter.tail(format), media_type=MEDIA[format],
                    headers={"Content-Disposition": f'attachment; filename="jaljeevika_waterbodies_{stamp}.{format}"'})


# ---------------------------------------------------------------------------
# Saved candidate queries
# ---------------------------------------------------------------------------
class SavedQueryIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    filters: dict


@router.get("/saved-queries")
def saved_queries(_: User = Depends(analyst_or_admin)):
    return db.fetch_all(
        """SELECT q.id, q.name, q.filters, q.created_at, u.full_name AS created_by
           FROM saved_query q LEFT JOIN app_user u ON u.id = q.created_by ORDER BY q.created_at DESC"""
    )


@router.post("/saved-queries", status_code=201)
def save_query(body: SavedQueryIn, user: User = Depends(analyst_or_admin)):
    from psycopg.types.json import Jsonb
    return db.fetch_one(
        "INSERT INTO saved_query (name, filters, created_by) VALUES (%s, %s, %s) RETURNING id, name, filters",
        (body.name, Jsonb(body.filters), user.id),
    )


@router.delete("/saved-queries/{qid}", status_code=204)
def delete_query(qid: int, _: User = Depends(analyst_or_admin)):
    db.execute("DELETE FROM saved_query WHERE id = %s", (qid,))
    return Response(status_code=204)


# ---------------------------------------------------------------------------
# Field assignments (plan field work)
# ---------------------------------------------------------------------------
class AssignIn(BaseModel):
    user_id: int
    waterbody_ids: list[int] = Field(min_length=1, max_length=2000)
    due_date: dt.date | None = None
    note: str | None = None


@router.post("/assignments", status_code=201)
def assign(body: AssignIn, user: User = Depends(analyst_or_admin)):
    target = db.fetch_one("SELECT id, role FROM app_user WHERE id = %s AND is_active", (body.user_id,))
    if not target:
        raise HTTPException(404, "User not found")
    n = db.execute(
        """INSERT INTO field_assignment (waterbody_id, user_id, assigned_by, due_date, note)
           SELECT unnest(%s::bigint[]), %s, %s, %s, %s
           ON CONFLICT (waterbody_id, user_id) DO UPDATE
             SET status = 'open', due_date = EXCLUDED.due_date, note = EXCLUDED.note""",
        (body.waterbody_ids, body.user_id, user.id, body.due_date, body.note),
    )
    return {"assigned": n}


@router.get("/assignments")
def my_assignments(user: User = Depends(any_user), status: str = "open", user_id: int | None = None):
    uid = user.id if (user.is_field or user_id is None) else user_id
    return db.fetch_all(
        f"""SELECT fa.id, fa.status, fa.due_date, fa.note, fa.created_at, pc.cluster_id, pc.cluster_name,
                   pc.visit_order, {LIST_COLS}
            FROM field_assignment fa JOIN waterbody w ON w.id = fa.waterbody_id {LIST_JOINS}
            LEFT JOIN LATERAL (
                SELECT c.id AS cluster_id, c.name AS cluster_name, m.visit_order
                FROM plan_cluster_member m JOIN plan_cluster c ON c.id = m.cluster_id
                WHERE m.waterbody_id = w.id AND c.assigned_user_id = fa.user_id
                ORDER BY c.id DESC LIMIT 1) pc ON true
            WHERE fa.user_id = %s AND (%s = 'all' OR fa.status = %s)
            ORDER BY fa.due_date NULLS LAST, pc.cluster_name NULLS LAST, pc.visit_order, fa.created_at DESC
            LIMIT 1000""",
        (uid, status, status),
    )


class AssignPatch(BaseModel):
    status: str = Field(pattern="^(open|done|cancelled)$")


@router.patch("/assignments/{aid}")
def update_assignment(aid: int, body: AssignPatch, user: User = Depends(any_user)):
    row = db.fetch_one("SELECT user_id FROM field_assignment WHERE id = %s", (aid,))
    if not row:
        raise HTTPException(404, "Assignment not found")
    if user.is_field and row["user_id"] != user.id:
        raise HTTPException(403, "Not your assignment")
    return db.fetch_one("UPDATE field_assignment SET status = %s WHERE id = %s RETURNING id, status",
                        (body.status, aid))


# ---------------------------------------------------------------------------
# Recompute derived fields (after loading roads / boundaries)
# ---------------------------------------------------------------------------
class RecomputeIn(BaseModel):
    after_id: int = 0
    limit: int = Field(1000, ge=1, le=5000)
    dataset_id: int | None = None


@router.post("/water-bodies/recompute")
def recompute(body: RecomputeIn, _: User = Depends(admin_only)):
    """Recompute derived columns in chunks; call repeatedly until done=true."""
    params = {"after": body.after_id, "lim": body.limit, "ds": body.dataset_id}
    ids = [r["id"] for r in db.fetch_all(
        """SELECT id FROM waterbody WHERE id > %(after)s AND (%(ds)s::int IS NULL OR dataset_id = %(ds)s)
           ORDER BY id LIMIT %(lim)s""", params)]
    if ids:
        with db.long_transaction() as conn:
            conn.execute("SELECT jj_derive_waterbodies(%s)", (ids,))
    remaining = db.fetch_one(
        "SELECT count(*) AS n FROM waterbody WHERE id > %s AND (%s::int IS NULL OR dataset_id = %s)",
        (ids[-1] if ids else body.after_id, body.dataset_id, body.dataset_id),
    )["n"]
    if remaining == 0:
        # the map's cluster grid records each pond's state / district / block, which this may have changed
        from .datasets import refresh_grid_if_needed
        refresh_grid_if_needed("waterbody")
    return {"processed": len(ids), "next_after_id": ids[-1] if ids else None, "remaining": remaining,
            "done": remaining == 0}
