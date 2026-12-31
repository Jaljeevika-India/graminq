"""Dashboard analytics: locations that meet a water-body count / area criterion, the map tiles of them, and cluster
generation jobs. How the numbers are made: services/analytics.py. The criteria are ordinary filter keys
(loc_level, loc_count, loc_area: see criteria.py), so every other endpoint accepts them as well."""
from __future__ import annotations

import time

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field, ValidationError

from .. import cache
from ..auth import User, analyst_or_admin
from ..criteria import LEVELS
from ..deps import parse_filter
from ..services import analytics, analytics_jobs as jobs
from ..services import clusters as svc
from .clusters import PARAM_KEYS

router = APIRouter(tags=["analytics"])


def _int(request: Request, key: str, default: int) -> int:
    raw = request.query_params.get(key)
    if raw in (None, ""):
        return default
    try:
        return int(raw)
    except ValueError:
        raise HTTPException(422, f"'{key}' must be a whole number") from None


def _level(request: Request) -> str:
    level = request.query_params.get("loc_level") or "village"
    if level not in LEVELS:
        raise HTTPException(422, f"Aggregation level must be one of {', '.join(LEVELS)}")
    return level


@router.get("/analytics/locations")
def locations(request: Request, user: User = Depends(analyst_or_admin)):
    """One page of the locations of `loc_level` (state | district | block | panchayat | village, default village)
    that meet loc_count / loc_area, inside the chosen places and water-body filters (the same keys as /water-bodies).
    search: part of a location's (or its district's / block's) name, narrowing the table only, not the totals (not `q`:
    that is the water-body name filter shared by every endpoint); sort: name | count | area | avg | state | district |
    block | villages; dir: asc | desc; limit (1-2000, default 50), offset. The totals cover every matching location,
    not only the page."""
    t0 = time.perf_counter()
    flt = parse_filter(request, user)
    level = _level(request)
    q = request.query_params.get("search") or None
    sort = request.query_params.get("sort") or "count"
    direction = request.query_params.get("dir") or "desc"
    if direction not in ("asc", "desc"):
        raise HTTPException(422, "dir must be asc or desc")
    limit, offset = _int(request, "limit", 50), _int(request, "offset", 0)
    key = cache.key("analytics-locations", flt, level, q, sort, direction, limit, offset)
    resp = cache.cached_json(key, lambda: analytics.locations(flt, level, q=q, sort=sort, desc=direction == "desc",
                                                              limit=limit, offset=offset))
    resp.headers["Server-Timing"] = f"total;dur={(time.perf_counter() - t0) * 1000:.0f}"
    return resp


@router.get("/analytics/status")
def status(_: User = Depends(analyst_or_admin)):
    """Is the pre-aggregated summary current, how long did it take to build, how the analytics queries behave."""
    return analytics.status()


@router.post("/analytics/refresh")
def refresh(if_stale: bool = False, user: User = Depends(analyst_or_admin)):
    """Rebuild the pre-aggregated summary. if_stale=1 (the Dashboard sends it in the background): only when it is out
    of date and nobody else is rebuilding it; without it (admins) always. Until it is current the Dashboard counts
    live, so a stale summary never gives a wrong answer, only a slower one."""
    if not if_stale and user.role != "admin":
        raise HTTPException(403, "Only an administrator can force a rebuild")
    t0 = time.perf_counter()
    rows = analytics.refresh_summary(force=not if_stale)
    ms = round((time.perf_counter() - t0) * 1000)
    if rows is None and not if_stale:
        raise HTTPException(503, "The summary could not be rebuilt right now (it may already be running, or the database is busy). "
                                 "Until it is current the Dashboard counts live.")
    return {"rebuilt": rows is not None and rows >= 0, "rows": rows if rows and rows > 0 else None, "ms": ms, **analytics.status()}


@router.get("/tiles/analytics/{z}/{x}/{y}.pbf")
def location_tiles(z: int, x: int, y: int, request: Request, user: User = Depends(analyst_or_admin)):
    """Vector tile of the locations that qualify (layer 'locations', or 'points' on a small-scale map)."""
    if not 0 <= z <= 22:
        raise HTTPException(400, "bad zoom")
    flt = parse_filter(request, user)
    data = analytics.location_tile(z, x, y, flt, _level(request))
    return Response(data, media_type="application/vnd.mapbox-vector-tile", headers={"Cache-Control": "private, max-age=120"})


# ---------------------------------------------------------------------------
# cluster generation jobs
# ---------------------------------------------------------------------------
class JobIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    note: str | None = None


def _cluster_params(request: Request) -> svc.ClusterParams:
    q = request.query_params
    raw = {k: q[k] for k in PARAM_KEYS if q.get(k) not in (None, "")}
    for k in ("max_size", "max_span_m", "attach_m", "min_area_ha"):          # "none": no limit
        if str(raw.get(k, "")).lower() in ("none", "null"):
            raw[k] = None
    if "min_area_acres" in q and q["min_area_acres"] != "" and "min_area_ha" not in raw:
        try:
            raw["min_area_ha"] = float(q["min_area_acres"]) / 2.4710538146716534
        except ValueError:
            raise HTTPException(422, "min_area_acres must be a number") from None
    try:
        return svc.ClusterParams(**raw)
    except ValidationError as e:
        raise HTTPException(422, "; ".join(
            (f"{'.'.join(map(str, x['loc']))}: " if x["loc"] else "") + x["msg"].removeprefix("Value error, ")
            for x in e.errors())) from None


@router.post("/analytics/cluster-jobs", status_code=202)
def create_job(body: JobIn, request: Request, user: User = Depends(analyst_or_admin)):
    """Queue a cluster generation for the chosen places, filters and location criteria (query string, like
    /cluster-plans/preview, plus min_area_acres) and the grouping rules (radius_m, min_size, max_size, max_span_m,
    within, attach_m). Answers at once; the work is done by POST /analytics/cluster-jobs/{id}/run."""
    flt = parse_filter(request, user)
    params = _cluster_params(request)
    try:
        return jobs.create(flt, jobs.selection_dict(dict(request.query_params)), params, body.name, body.note, user.id)
    except jobs.JobError as e:
        raise HTTPException(422, str(e)) from None


@router.get("/analytics/cluster-jobs")
def list_jobs(limit: int = 20, _: User = Depends(analyst_or_admin)):
    return jobs.list_jobs(max(1, min(limit, 100)))


@router.get("/analytics/cluster-jobs/{job_id}")
def get_job(job_id: int, parts: bool = False, _: User = Depends(analyst_or_admin)):
    try:
        return jobs.get(job_id, with_parts=parts)
    except LookupError:
        raise HTTPException(404, "Job not found") from None


@router.post("/analytics/cluster-jobs/{job_id}/run")
def run_job(job_id: int, _: User = Depends(analyst_or_admin)):
    """Plan the next parts of the job (as many as fit in about 40 s) and return its progress. Call again until
    status is completed; safe to call from two places at once (only one does the work) and to repeat."""
    try:
        jobs.get(job_id)
    except LookupError:
        raise HTTPException(404, "Job not found") from None
    return jobs.run(job_id)


@router.post("/analytics/cluster-jobs/{job_id}/cancel")
def cancel_job(job_id: int, _: User = Depends(analyst_or_admin)):
    try:
        jobs.get(job_id)
    except LookupError:
        raise HTTPException(404, "Job not found") from None
    return jobs.cancel(job_id)
