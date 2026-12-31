"""Administrative hierarchy: State > District > Block > Panchayat / Village."""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query, Response

from .. import db
from ..auth import User, any_user
from ..services import tiles

router = APIRouter(tags=["admin units"])

ACTIVE = ("u.dataset_id IN (SELECT id FROM dataset WHERE category = 'admin' AND is_active AND status <> 'deleted')"
          # units of an unloaded state (kept only because field work points to them) are hidden
          " AND (u.level = 'state' OR NOT EXISTS (SELECT 1 FROM state_pack sp"
          " WHERE sp.state_unit_id = u.state_id AND sp.status <> 'loaded'))")


def _list(level: str, parent_col: str | None, parent: int | list[int] | None, response: Response | None = None):
    where = [f"u.level = %(level)s", ACTIVE]
    params: dict = {"level": level}
    if parent is not None and parent_col:
        where.append(f"u.{parent_col} = ANY(%(parent)s::int[])" if isinstance(parent, list) else f"u.{parent_col} = %(parent)s")
        params["parent"] = parent
    if response is not None:
        # boundaries change only when an admin loads / unloads a state (the page then asks with a new
        # URL), so the browser may reuse a list for a while instead of crossing the network again
        response.headers["Cache-Control"] = "private, max-age=300, stale-while-revalidate=86400"
    return db.fetch_all(
        f"""SELECT u.id, u.name, u.code, u.level, u.parent_id, u.state_id, u.district_id, u.block_id,
                   u.district_name, u.block_name, round(u.calc_area_ha::numeric, 1)::float8 AS area_ha, u.bbox
            FROM admin_unit u WHERE {' AND '.join(where)} ORDER BY u.name""",
        params,
    )


def _ids(text: str | None, name: str, most: int = 200) -> list[int]:
    try:
        ids = [int(v) for v in (text or "").split(",") if v.strip()]
    except ValueError:
        raise HTTPException(422, f"{name} must be a comma-separated list of ids")
    if len(ids) > most:
        raise HTTPException(422, f"at most {most} ids in {name}")
    return ids


@router.get("/states")
def states(response: Response, _: User = Depends(any_user)):
    rows = _list("state", None, None, response)
    # a state can be added online at any time (cloud.bat state-push): the list may be reused only briefly
    response.headers["Cache-Control"] = "private, max-age=60"
    return rows


@router.get("/districts")
def districts(response: Response, state_id: int | None = None, _: User = Depends(any_user)):
    return _list("district", "state_id", state_id, response)


@router.get("/blocks")
def blocks(response: Response, district_id: int | None = None, state_id: int | None = None, _: User = Depends(any_user)):
    """One district's blocks, or a whole state's at once (so choosing a district needs no request)."""
    if district_id is not None:
        return _list("block", "district_id", district_id, response)
    return _list("block", "state_id", state_id, response)


@router.get("/panchayats")
def panchayats(response: Response, block_id: str | None = None, _: User = Depends(any_user)):
    """Panchayats of one block, or of several at once (?block_id=1,2,3: one request instead of one per block)."""
    ids = _ids(block_id, "block_id")
    return _list("panchayat", "block_id", ids if len(ids) > 1 else (ids[0] if ids else None), response)


@router.get("/villages")
def villages(response: Response, block_id: str | None = None, district_id: int | None = None, _: User = Depends(any_user)):
    """One block's villages (or several blocks': ?block_id=1,2,3), or a district's at once (fetched as soon as
    a district is chosen)."""
    ids = _ids(block_id, "block_id")
    if not ids and district_id is None:
        raise HTTPException(400, "Pass block_id or district_id (there are tens of thousands of villages)")
    if ids:
        return _list("village", "block_id", ids if len(ids) > 1 else ids[0], response)
    return _list("village", "district_id", district_id, response)


@router.get("/admin-units/search")
def search(q: str = Query(min_length=2), level: str | None = None, limit: int = 20, _: User = Depends(any_user)):
    params = {"q": q, "like": f"%{q}%", "lim": min(limit, 50)}
    lvl = ""
    if level:
        lvl = "AND u.level = %(level)s"
        params["level"] = level
    return db.fetch_all(
        f"""SELECT u.id, u.name, u.level, u.code, u.district_name, u.block_name, u.bbox,
                   u.state_id, u.district_id, u.block_id
            FROM admin_unit u
            WHERE {ACTIVE} {lvl} AND (u.name ILIKE %(like)s OR u.code = %(q)s)
            ORDER BY similarity(u.name, %(q)s) DESC,
                     array_position(ARRAY['state','district','block','panchayat','village'], u.level)
            LIMIT %(lim)s""",
        params,
    )


@router.get("/admin-units/outlines")
def outlines(ids: str, _: User = Depends(any_user)):
    """Outlines (simplified like /admin-units/{id}?geometry=true) of several units in one request, in the
    order asked: the dashboard outlines every chosen block or village at once."""
    want = _ids(ids, "ids", most=60)
    if not want:
        return []
    rows = db.fetch_all(
        """SELECT u.id, u.name, u.code, u.level, u.parent_id, u.state_id, u.district_id, u.block_id,
                  u.state_name, u.district_name, u.block_name, u.bbox,
                  ST_AsGeoJSON(ST_SimplifyPreserveTopology(u.geom, 0.0002), 6)::json AS geometry
           FROM admin_unit u WHERE u.id = ANY(%s::int[])""",
        (want,),
    )
    by_id = {r["id"]: r for r in rows}
    return [by_id[i] for i in dict.fromkeys(want) if i in by_id]


@router.get("/admin-units/{unit_id}")
def unit(unit_id: int, geometry: bool = False, _: User = Depends(any_user)):
    geom = ", ST_AsGeoJSON(ST_SimplifyPreserveTopology(u.geom, 0.0002), 6)::json AS geometry" if geometry else ""
    row = db.fetch_one(
        f"""SELECT u.id, u.name, u.code, u.level, u.parent_id, u.state_id, u.district_id, u.block_id,
                   u.state_name, u.district_name, u.block_name,
                   round(u.calc_area_ha::numeric, 1)::float8 AS area_ha, u.bbox, u.original_attributes {geom}
            FROM admin_unit u WHERE u.id = %s""",
        (unit_id,),
    )
    if not row:
        raise HTTPException(404, "Admin unit not found")
    return row


@router.get("/admin-units/at/{lon}/{lat}")
def at_point(lon: float, lat: float, _: User = Depends(any_user)):
    """Which state/district/block/village contains this point (map click)."""
    return db.fetch_all(
        f"""SELECT u.id, u.name, u.level, u.code FROM admin_unit u
            WHERE {ACTIVE} AND ST_Intersects(u.geom, ST_SetSRID(ST_MakePoint(%s, %s), 4326))
            ORDER BY array_position(ARRAY['state','district','block','panchayat','village'], u.level)""",
        (lon, lat),
    )


@router.get("/tiles/admin/{z}/{x}/{y}.pbf")
def admin_tiles(z: int, x: int, y: int):
    # admin boundaries are public reference data: no auth, cached at the CDN
    data = tiles.admin_tile(z, x, y)
    return Response(
        data, media_type="application/vnd.mapbox-vector-tile",
        headers={"Cache-Control": "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800"},
    )
