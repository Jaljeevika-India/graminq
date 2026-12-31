"""Boundaries drawn on the map (admins only): water bodies missing from the NWIC layer, and fields, with fencing.

Area and perimeter are worked out here on the ellipsoid (PostGIS geography), whatever the browser showed while drawing.
Everyone signed in sees them; only admins draw, change or delete them.
"""
from __future__ import annotations

import json
import math

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field

from .. import db
from ..auth import User, admin_only, any_user

router = APIRouter(tags=["drawn boundaries"])

KINDS = ("waterbody", "field")
FENCE_TYPES = ("barbed_wire", "chain_link", "wall", "bamboo", "live_hedge", "other")
MAX_AREA_HA = 10_000            # 100 km²: a drawing larger than this is a mistake
INDIA = (60.0, 0.0, 100.0, 40.0)


class BoundaryIn(BaseModel):
    kind: str
    name: str | None = Field(None, max_length=120)
    notes: str | None = Field(None, max_length=1000)
    geometry: dict | None = None                     # GeoJSON Polygon: needed to create, optional to change
    fenced: bool = False
    fence_type: str | None = None
    fence_height_m: float | None = Field(None, gt=0, le=10)
    post_spacing_m: float | None = Field(None, gt=0, le=50)
    gates: int | None = Field(None, ge=0, le=100)


SELECT = """
    SELECT b.id, b.kind, b.name, b.notes, b.fenced, b.fence_type, b.fence_height_m::float8 AS fence_height_m,
           b.post_spacing_m::float8 AS post_spacing_m, b.gates, b.area_ha, b.perimeter_m,
           (SELECT array_agg(round(ST_Length(s.geom::geography)::numeric, 1)::float8 ORDER BY s.path)
              FROM ST_DumpSegments(b.geom) s) AS sides_m,
           ST_AsGeoJSON(b.geom, 7)::json AS geometry, b.created_at, b.updated_at,
           cu.full_name AS created_by_name, uu.full_name AS updated_by_name
    FROM drawn_boundary b
    LEFT JOIN app_user cu ON cu.id = b.created_by
    LEFT JOIN app_user uu ON uu.id = b.updated_by"""


def _feature(r: dict) -> dict:
    props = {k: v for k, v in r.items() if k != "geometry"}
    # posts all round a closed fence: one every post_spacing_m
    props["posts"] = math.ceil(r["perimeter_m"] / r["post_spacing_m"]) if r["fenced"] and r["post_spacing_m"] else None
    return {"type": "Feature", "id": r["id"], "properties": props, "geometry": r["geometry"]}


def _one(bid: int) -> dict:
    r = db.fetch_one(SELECT + " WHERE b.id = %s", (bid,))
    if not r:
        raise HTTPException(404, "Boundary not found")
    return _feature(r)


def _values(body: BoundaryIn) -> dict:
    v = {k: (x.strip() or None) if isinstance(x, str) else x for k, x in body.model_dump(exclude={"geometry"}).items()}
    if v["kind"] not in KINDS:
        raise HTTPException(422, "Type must be a water body or a field")
    if not v["fenced"]:
        v.update(fence_type=None, fence_height_m=None, post_spacing_m=None, gates=None)
    elif v["fence_type"] is not None and v["fence_type"] not in FENCE_TYPES:
        raise HTTPException(422, f"Fence type must be one of: {', '.join(FENCE_TYPES)}")
    return v


def _polygon(geometry: dict | None) -> str:
    """The drawn outline as GeoJSON text, after the checks: a closed ring of at least 3 corners in India that does not
    cross itself, not larger than MAX_AREA_HA."""
    if not geometry or geometry.get("type") != "Polygon" or not geometry.get("coordinates"):
        raise HTTPException(422, "Draw the outline on the map: at least 3 corners")
    try:
        ring = [(float(p[0]), float(p[1])) for p in geometry["coordinates"][0]]
    except (TypeError, ValueError, IndexError):
        raise HTTPException(422, "The outline could not be read")
    if ring and ring[0] != ring[-1]:
        ring.append(ring[0])
    if len(set(ring)) < 3:
        raise HTTPException(422, "Draw the outline on the map: at least 3 corners")
    if not all(INDIA[0] <= x <= INDIA[2] and INDIA[1] <= y <= INDIA[3] for x, y in ring):
        raise HTTPException(422, "The outline must be in India")
    text = json.dumps({"type": "Polygon", "coordinates": [ring]})
    chk = db.fetch_one(
        """SELECT ST_IsValid(g) AS ok, ST_Area(g::geography) / 10000 AS ha
           FROM (SELECT ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326) AS g) x""", (text,))
    if not chk["ok"]:
        raise HTTPException(422, "The outline crosses itself: draw the corners in order around the edge")
    if chk["ha"] > MAX_AREA_HA:
        raise HTTPException(422, f"The outline is larger than {MAX_AREA_HA / 100:,.0f} km²: draw a smaller area")
    return text


@router.get("/boundaries")
def list_boundaries(user: User = Depends(any_user)):
    return {"type": "FeatureCollection", "features": [_feature(r) for r in db.fetch_all(SELECT + " ORDER BY b.created_at")]}


@router.post("/boundaries", status_code=201)
def create_boundary(body: BoundaryIn, user: User = Depends(admin_only)):
    v = _values(body)
    row = db.fetch_one(
        """INSERT INTO drawn_boundary (kind, name, notes, geom, area_ha, perimeter_m, fenced, fence_type, fence_height_m,
                                       post_spacing_m, gates, created_by, updated_by)
           SELECT %(kind)s, %(name)s, %(notes)s, g, ST_Area(g::geography) / 10000, ST_Perimeter(g::geography), %(fenced)s,
                  %(fence_type)s, %(fence_height_m)s, %(post_spacing_m)s, %(gates)s, %(by)s, %(by)s
           FROM (SELECT ST_SetSRID(ST_GeomFromGeoJSON(%(g)s), 4326) AS g) x
           RETURNING id""",
        {**v, "g": _polygon(body.geometry), "by": user.id})
    return _one(row["id"])


@router.put("/boundaries/{bid}")
def update_boundary(bid: int, body: BoundaryIn, user: User = Depends(admin_only)):
    _one(bid)
    v = _values(body)
    g = _polygon(body.geometry) if body.geometry else None
    db.execute(
        """UPDATE drawn_boundary SET kind = %(kind)s, name = %(name)s, notes = %(notes)s, fenced = %(fenced)s,
               fence_type = %(fence_type)s, fence_height_m = %(fence_height_m)s, post_spacing_m = %(post_spacing_m)s,
               gates = %(gates)s, updated_by = %(by)s, updated_at = now()
           WHERE id = %(id)s""", {**v, "id": bid, "by": user.id})
    if g:
        db.execute(
            """UPDATE drawn_boundary SET geom = x.g, area_ha = ST_Area(x.g::geography) / 10000,
                   perimeter_m = ST_Perimeter(x.g::geography)
               FROM (SELECT ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326) AS g) x WHERE id = %s""", (g, bid))
    return _one(bid)


@router.delete("/boundaries/{bid}", status_code=204)
def delete_boundary(bid: int, user: User = Depends(admin_only)):
    if not db.execute("DELETE FROM drawn_boundary WHERE id = %s", (bid,)):
        raise HTTPException(404, "Boundary not found")
    return Response(status_code=204)
