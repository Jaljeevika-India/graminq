"""Jaljeevika Water Body Cluster Planning — FastAPI application.

All routes live under /api so the same app serves:
  * Vercel (api/index.py, rewrites /api/* to this function)
  * local development (uvicorn app.main:app, Vite proxies /api)
"""
from __future__ import annotations

import logging

import psycopg
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from psycopg_pool import PoolTimeout

from .config import get_settings, production_problems
from .federation import Federation
from .routers import admin_units, analytics, auth, boundaries, clusters, datasets, meta, packs, surveys, waterbodies

log = logging.getLogger("jaljeevika")

app = FastAPI(
    title="Jaljeevika Water Body Cluster Planning API",
    version="1.0.0",
    description="Spatial APIs for water-body planning (PostGIS). All statistics are computed from the database.",
    docs_url="/api/docs",
    redoc_url="/api/redoc",
    openapi_url="/api/openapi.json",
)

# one site for every state: requests about states kept in another database are answered there (inside CORS and
# compression, so both apply to joined answers too)
app.add_middleware(Federation)
origins = [o.strip() for o in get_settings().cors_origins.split(",") if o.strip()]
app.add_middleware(CORSMiddleware, allow_origins=origins or ["*"], allow_methods=["*"], allow_headers=["*"],
                   expose_headers=["X-Export-Next", "X-Export-Done"])
app.add_middleware(GZipMiddleware, minimum_size=1024)

for r in (meta.router, auth.router, admin_units.router, waterbodies.router, datasets.router, surveys.router,
          clusters.router, packs.router, boundaries.router, analytics.router):
    app.include_router(r, prefix="/api")

# On Vercel, a missing environment variable must not fall back to a laptop default (for example a
# known JWT secret, which would let anyone forge an admin login). Every API request then answers 503
# with what to set, instead of running half-configured.
PROBLEMS = production_problems(get_settings())
if PROBLEMS:
    log.error("not configured for Vercel: %s", " | ".join(PROBLEMS))

    @app.middleware("http")
    async def not_configured(request: Request, call_next):
        if request.url.path.startswith("/api"):
            return JSONResponse(status_code=503, content={
                "detail": "The server is not configured yet. In Vercel -> Settings -> Environment Variables: "
                          + " ".join(PROBLEMS),
                "problems": PROBLEMS})
        return await call_next(request)


@app.exception_handler(ValueError)
async def value_error(_: Request, exc: ValueError):
    return JSONResponse(status_code=422, content={"detail": str(exc)})


@app.exception_handler(psycopg.errors.RaiseException)
async def raised(_: Request, exc: Exception):
    # jj_* functions raise user-facing validation messages
    msg = str(exc).split("\nCONTEXT:")[0].strip()
    return JSONResponse(status_code=422, content={"detail": msg})


@app.exception_handler(psycopg.errors.QueryCanceled)
async def timeout(_: Request, exc: Exception):
    return JSONResponse(status_code=504, content={"detail": "The database query took too long. Narrow the filters "
                                                            "(select a district or block) and try again."})


@app.exception_handler(psycopg.OperationalError)
async def db_down(_: Request, exc: Exception):
    if isinstance(exc, PoolTimeout):
        # every connection of this server was busy for the pool's whole wait: the database is slow, not down
        log.warning("database busy: %s", exc)
        return JSONResponse(status_code=503, headers={"Retry-After": "3"}, content={
            "detail": "The database is busy right now. Please try again in a moment.", "busy": True})
    log.exception("database error")
    return JSONResponse(status_code=503, headers={"Retry-After": "10"}, content={
        "detail": "The database cannot be reached right now. Please try again in a minute."})
