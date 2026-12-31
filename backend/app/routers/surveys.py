"""Field surveys, photos and interventions (Phase 7 foundation).

A water body keeps its full survey history; the latest survey updates the
programme status columns on the water body (survey_status, intervention_status).
"""
from __future__ import annotations

import datetime as dt

from fastapi import APIRouter, Depends, File, HTTPException, Query, Response, UploadFile
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field

from .. import db
from ..auth import User, analyst_or_admin, any_user
from ..config import get_settings

router = APIRouter(tags=["field surveys"])


def _check_access(user: User, wb_id: int) -> None:
    if not db.fetch_one("SELECT 1 FROM waterbody WHERE id = %s", (wb_id,)):
        raise HTTPException(404, "Water body not found")
    if user.is_field and not db.fetch_one(
        "SELECT 1 FROM field_assignment WHERE waterbody_id = %s AND user_id = %s AND status <> 'cancelled'",
        (wb_id, user.id),
    ):
        raise HTTPException(403, "This water body is not assigned to you")


class SurveyIn(BaseModel):
    survey_date: dt.date = Field(default_factory=dt.date.today)
    lat: float | None = Field(None, ge=-90, le=90)
    lon: float | None = Field(None, ge=-180, le=180)
    gps_accuracy_m: float | None = None
    water_availability: str | None = Field(None, pattern="^(perennial|seasonal|dry|unknown)$")
    water_availability_months: int | None = Field(None, ge=0, le=12)
    condition: str | None = Field(None, pattern="^(good|fair|poor|degraded)$")
    encroachment: str | None = Field(None, pattern="^(none|partial|severe)$")
    desilting_required: bool | None = None
    recharge_potential: str | None = Field(None, pattern="^(low|medium|high)$")
    irrigation_potential: str | None = Field(None, pattern="^(low|medium|high)$")
    intervention_required: bool | None = None
    intervention_types: list[str] | None = None
    remarks: str | None = Field(None, max_length=4000)
    needs_verification: bool = False
    extra: dict = {}


@router.post("/water-bodies/{wb_id}/surveys", status_code=201)
def create_survey(wb_id: int, body: SurveyIn, user: User = Depends(any_user)):
    _check_access(user, wb_id)
    with db.connection() as conn:
        s = conn.execute(
            """INSERT INTO survey (waterbody_id, surveyor_id, surveyor_name, survey_date, gps, gps_accuracy_m,
                   water_availability, water_availability_months, condition, encroachment, desilting_required,
                   recharge_potential, irrigation_potential, intervention_required, intervention_types,
                   remarks, extra)
               VALUES (%s, %s, %s, %s,
                   CASE WHEN %s::float8 IS NOT NULL THEN ST_SetSRID(ST_MakePoint(%s, %s), 4326) END,
                   %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
               RETURNING id""",
            (wb_id, user.id, user.full_name or user.email, body.survey_date,
             body.lat, body.lon, body.lat, body.gps_accuracy_m,
             body.water_availability, body.water_availability_months, body.condition, body.encroachment,
             body.desilting_required, body.recharge_potential, body.irrigation_potential,
             body.intervention_required, body.intervention_types, body.remarks, Jsonb(body.extra)),
        ).fetchone()
        conn.execute(
            """UPDATE waterbody SET
                   survey_status = %s,
                   intervention_status = CASE
                       WHEN %s AND intervention_status = 'none' THEN 'required'
                       ELSE intervention_status END,
                   last_survey_id = %s, updated_at = now()
               WHERE id = %s""",
            ("needs_verification" if body.needs_verification else "surveyed",
             bool(body.intervention_required), s["id"], wb_id),
        )
        conn.execute("UPDATE field_assignment SET status = 'done' WHERE waterbody_id = %s AND user_id = %s",
                     (wb_id, user.id))
    return {"id": s["id"]}


@router.get("/water-bodies/{wb_id}/surveys")
def list_surveys(wb_id: int, user: User = Depends(any_user)):
    _check_access(user, wb_id)
    rows = db.fetch_all(
        """SELECT s.id, s.survey_date, s.surveyor_name, s.water_availability, s.water_availability_months,
                  s.condition, s.encroachment, s.desilting_required, s.recharge_potential,
                  s.irrigation_potential, s.intervention_required, s.intervention_types, s.remarks, s.extra,
                  s.status, s.created_at, ST_Y(s.gps) AS lat, ST_X(s.gps) AS lon, s.gps_accuracy_m,
                  coalesce((SELECT json_agg(json_build_object('id', p.id, 'file_name', p.file_name))
                            FROM survey_photo p WHERE p.survey_id = s.id), '[]') AS photos
           FROM survey s WHERE s.waterbody_id = %s ORDER BY s.survey_date DESC, s.id DESC""",
        (wb_id,),
    )
    return rows


@router.post("/surveys/{survey_id}/photos", status_code=201)
async def upload_photo(survey_id: int, file: UploadFile = File(...), user: User = Depends(any_user)):
    s = db.fetch_one("SELECT waterbody_id, surveyor_id FROM survey WHERE id = %s", (survey_id,))
    if not s:
        raise HTTPException(404, "Survey not found")
    if user.is_field and s["surveyor_id"] != user.id:
        raise HTTPException(403, "You can only add photos to your own surveys")
    if not (file.content_type or "").startswith("image/"):
        raise HTTPException(415, "Only images can be uploaded")
    data = await file.read()
    if len(data) > get_settings().max_photo_bytes:
        raise HTTPException(413, "Photo too large; the app resizes photos before upload")
    row = db.fetch_one(
        """INSERT INTO survey_photo (survey_id, file_name, content_type, size_bytes, data)
           VALUES (%s, %s, %s, %s, %s) RETURNING id""",
        (survey_id, file.filename, file.content_type, len(data), data),
    )
    return {"id": row["id"]}


@router.get("/photos/{photo_id}")
def get_photo(photo_id: int, user: User = Depends(any_user)):
    p = db.fetch_one(
        """SELECT p.content_type, p.data, p.url, p.storage, s.waterbody_id FROM survey_photo p
           JOIN survey s ON s.id = p.survey_id WHERE p.id = %s""",
        (photo_id,),
    )
    if not p:
        raise HTTPException(404, "Photo not found")
    _check_access(user, p["waterbody_id"])
    if p["storage"] == "url":
        return Response(status_code=307, headers={"Location": p["url"]})
    return Response(bytes(p["data"]), media_type=p["content_type"], headers={"Cache-Control": "private, max-age=86400"})


@router.get("/surveys/points")
def survey_points(limit: int = Query(5000, le=20000), user: User = Depends(any_user)):
    """Latest survey location per water body, as GeoJSON (the 'Field visits' layer)."""
    extra = "AND s.surveyor_id = %(uid)s" if user.is_field else ""
    row = db.fetch_one(
        f"""SELECT json_build_object('type', 'FeatureCollection', 'features', coalesce(json_agg(json_build_object(
                'type', 'Feature',
                'properties', json_build_object('survey_id', s.id, 'waterbody_id', s.waterbody_id,
                                                'date', s.survey_date, 'surveyor', s.surveyor_name,
                                                'condition', s.condition),
                'geometry', ST_AsGeoJSON(coalesce(s.gps, w.rep_point), 6)::json)), '[]'::json)) AS fc
            FROM (SELECT * FROM survey s WHERE TRUE {extra} ORDER BY id DESC LIMIT %(lim)s) s
            JOIN waterbody w ON w.id = s.waterbody_id""",
        {"lim": limit, "uid": user.id},
    )
    return row["fc"]


class InterventionIn(BaseModel):
    kind: str = Field(min_length=1, max_length=80)
    status: str = Field("planned", pattern="^(planned|in_progress|completed|cancelled)$")
    start_date: dt.date | None = None
    end_date: dt.date | None = None
    description: str | None = None
    estimated_cost: float | None = None
    survey_id: int | None = None


_WB_STATUS = {"planned": "required", "in_progress": "in_progress", "completed": "completed"}


@router.post("/water-bodies/{wb_id}/interventions", status_code=201)
def add_intervention(wb_id: int, body: InterventionIn, user: User = Depends(analyst_or_admin)):
    _check_access(user, wb_id)
    with db.connection() as conn:
        row = conn.execute(
            """INSERT INTO intervention (waterbody_id, survey_id, kind, status, start_date, end_date,
                                         description, estimated_cost, created_by)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING *""",
            (wb_id, body.survey_id, body.kind, body.status, body.start_date, body.end_date,
             body.description, body.estimated_cost, user.id),
        ).fetchone()
        if body.status in _WB_STATUS:
            conn.execute("UPDATE waterbody SET intervention_status = %s, updated_at = now() WHERE id = %s",
                         (_WB_STATUS[body.status], wb_id))
    return row


class InterventionPatch(BaseModel):
    status: str = Field(pattern="^(planned|in_progress|completed|cancelled)$")
    end_date: dt.date | None = None


@router.patch("/interventions/{iid}")
def update_intervention(iid: int, body: InterventionPatch, _: User = Depends(analyst_or_admin)):
    with db.connection() as conn:
        row = conn.execute(
            "UPDATE intervention SET status = %s, end_date = coalesce(%s, end_date) WHERE id = %s RETURNING *",
            (body.status, body.end_date, iid),
        ).fetchone()
        if not row:
            raise HTTPException(404, "Intervention not found")
        if body.status in _WB_STATUS:
            conn.execute("UPDATE waterbody SET intervention_status = %s, updated_at = now() WHERE id = %s",
                         (_WB_STATUS[body.status], row["waterbody_id"]))
    return row
