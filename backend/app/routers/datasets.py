"""Dataset management and the batched import pipeline.

Browser import flow (works on serverless hosts, any file size):

    1. POST /datasets/upload             dataset metadata + inspection report -> dataset_id, job_id
    2. POST /datasets/{id}/features      repeated: batches of <= 2000 features (GeoJSON geometry + props)
                                         validated/repaired/reprojected + derived in PostGIS
    3. POST /datasets/{id}/finish        finalise (admin hierarchy, counts, status) -> import report

The CLI importer (tools/import_dataset.py) writes the same tables.
"""
from __future__ import annotations

import datetime as dt
from typing import Any

import psycopg

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field

from .. import db
from ..auth import User, admin_only, analyst_or_admin
from ..filters import ADMIN_LEVELS, LAYER_CATEGORIES
from ..services import tiles

router = APIRouter(tags=["datasets & layers"])

CATEGORIES = ("waterbody", "admin", *LAYER_CATEGORIES)


class DatasetIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    category: str
    admin_level: str | None = None
    source: str | None = None
    source_agency: str | None = None
    source_date: dt.date | None = None
    source_url: str | None = None
    license: str | None = None
    description: str | None = None
    file_name: str | None = None
    file_size_bytes: int | None = None
    file_format: str | None = None
    original_crs: str | None = None
    geometry_types: list[str] | None = None
    fields: list[dict] = []
    field_mapping: dict = {}
    features_detected: int | None = None
    inspection: dict = {}


@router.post("/datasets/upload", status_code=201)
def create_dataset(body: DatasetIn, user: User = Depends(admin_only)):
    if body.category not in CATEGORIES:
        raise HTTPException(422, f"category must be one of {', '.join(CATEGORIES)}")
    if body.category == "admin" and body.admin_level not in ADMIN_LEVELS:
        raise HTTPException(422, f"admin_level must be one of {', '.join(ADMIN_LEVELS)}")
    with db.connection() as conn:
        ds = conn.execute(
            """INSERT INTO dataset (name, category, admin_level, source, source_agency, source_date, source_url,
                                    license, description, file_name, file_size_bytes, file_format, original_crs,
                                    geometry_types, fields, field_mapping, status, created_by, metadata)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'importing',%s,%s) RETURNING id""",
            (body.name, body.category, body.admin_level, body.source, body.source_agency, body.source_date,
             body.source_url, body.license, body.description, body.file_name, body.file_size_bytes,
             body.file_format, body.original_crs, body.geometry_types, Jsonb(body.fields),
             Jsonb(body.field_mapping), user.id, Jsonb({"inspection": body.inspection})),
        ).fetchone()
        job = conn.execute(
            """INSERT INTO import_job (dataset_id, client, features_detected, started_by, reprojected_from, report,
                                      file_name)
               VALUES (%s, 'browser', %s, %s, %s, %s, %s) RETURNING id""",
            (ds["id"], body.features_detected, user.id,
             body.original_crs if body.original_crs not in (None, "EPSG:4326") else None,
             Jsonb({"inspection": body.inspection}), body.file_name),
        ).fetchone()
        conn.execute(
            "INSERT INTO import_log (job_id, dataset_id, level, message) VALUES (%s, %s, 'info', %s)",
            (job["id"], ds["id"], f"Import started from {body.file_name or 'browser'} "
                                  f"({body.features_detected or '?'} features detected, CRS {body.original_crs or '?'})"),
        )
    return {"dataset_id": ds["id"], "job_id": job["id"]}


class JobIn(BaseModel):
    file_name: str | None = None
    file_size_bytes: int | None = None
    features_detected: int | None = None
    original_crs: str | None = None


@router.post("/datasets/{dataset_id}/jobs", status_code=201)
def add_job(dataset_id: int, body: JobIn, user: User = Depends(admin_only)):
    """Start importing another file into an existing dataset (multi-file / per-state imports)."""
    ds = db.fetch_one("SELECT id, status FROM dataset WHERE id = %s", (dataset_id,))
    if not ds or ds["status"] == "deleted":
        raise HTTPException(404, "Dataset not found")
    with db.connection() as conn:
        conn.execute("UPDATE dataset SET status = 'importing', updated_at = now(), "
                     "file_size_bytes = coalesce(file_size_bytes, 0) + coalesce(%s, 0) WHERE id = %s",
                     (body.file_size_bytes, dataset_id))
        job = conn.execute(
            """INSERT INTO import_job (dataset_id, client, features_detected, started_by, file_name, reprojected_from)
               VALUES (%s, 'browser', %s, %s, %s, %s) RETURNING id""",
            (dataset_id, body.features_detected, user.id, body.file_name,
             body.original_crs if body.original_crs not in (None, "EPSG:4326") else None),
        ).fetchone()
        conn.execute("INSERT INTO import_log (job_id, dataset_id, level, message) VALUES (%s, %s, 'info', %s)",
                     (job["id"], dataset_id,
                      f"Import of {body.file_name} started ({body.features_detected or '?'} features)"))
    return {"dataset_id": dataset_id, "job_id": job["id"]}


def refresh_grid_if_needed(category: str) -> None:
    """Rebuild the precomputed cluster grid after water-body data changed."""
    if category == "waterbody":
        with db.long_transaction(280_000) as conn:
            conn.execute("SELECT jj_refresh_grid()")


class BatchIn(BaseModel):
    job_id: int
    srid: int = 4326
    features: list[dict[str, Any]] = Field(max_length=5000)


@router.post("/datasets/{dataset_id}/features")
def ingest_batch(dataset_id: int, body: BatchIn, _: User = Depends(admin_only)):
    ds = db.fetch_one("SELECT id, category, status FROM dataset WHERE id = %s", (dataset_id,))
    if not ds:
        raise HTTPException(404, "Dataset not found")
    if ds["status"] not in ("importing", "processing"):
        raise HTTPException(409, f"Dataset is {ds['status']}; start a new import")
    srid_ok = db.fetch_one("SELECT 1 FROM spatial_ref_sys WHERE srid = %s", (body.srid,))
    if not srid_ok:
        raise HTTPException(422, f"Unknown CRS EPSG:{body.srid}")
    with db.long_transaction() as conn:
        res = conn.execute(
            "SELECT jj_ingest_features(%s, %s, %s, %s) AS r",
            (dataset_id, body.job_id, body.srid, Jsonb(body.features)),
        ).fetchone()["r"]
        if ds["category"] == "waterbody" and res["ids"]:
            conn.execute("SELECT jj_derive_waterbodies(%s::bigint[])", (res["ids"],))
    res.pop("ids", None)
    return res


class FinishIn(BaseModel):
    job_id: int
    final: bool = True           # False while more files of a multi-file import are still to come
    status: str = Field("complete", pattern="^(complete|failed|cancelled)$")
    message: str | None = None
    client_report: dict = {}


def _refresh_dataset_summary(conn, dataset_id: int, category: str) -> None:
    table = {"waterbody": "waterbody", "admin": "admin_unit"}.get(category, "layer_feature")
    conn.execute(
        f"""UPDATE dataset d SET
               feature_count = (SELECT count(*) FROM {table} WHERE dataset_id = d.id),
               geometry_types = coalesce((SELECT array_agg(DISTINCT GeometryType(geom)) FROM {table}
                                          WHERE dataset_id = d.id), d.geometry_types),
               updated_at = now()
            WHERE d.id = %s""",
        (dataset_id,),
    )


@router.post("/datasets/{dataset_id}/finish")
def finish_import(dataset_id: int, body: FinishIn, _: User = Depends(admin_only)):
    ds = db.fetch_one("SELECT id, category FROM dataset WHERE id = %s", (dataset_id,))
    if not ds:
        raise HTTPException(404, "Dataset not found")
    with db.long_transaction(280_000) as conn:
        if body.final and body.status == "complete" and ds["category"] == "admin":
            conn.execute("SELECT jj_link_admin_units(%s)", (dataset_id,))
        _refresh_dataset_summary(conn, dataset_id, ds["category"])
        conn.execute(
            """UPDATE import_job SET status = %s, finished_at = now(),
                      report = report || %s WHERE id = %s""",
            (body.status, Jsonb({"client": body.client_report}), body.job_id),
        )
        if body.final:
            # a multi-file dataset is processed if at least one of its files imported
            ok = conn.execute("SELECT count(*) FILTER (WHERE status = 'complete') AS n FROM import_job "
                              "WHERE dataset_id = %s", (dataset_id,)).fetchone()["n"]
            new_status = "processed" if ok else "failed"
            conn.execute(
                "UPDATE dataset SET status = %s, processed_at = CASE WHEN %s = 'processed' THEN now() END "
                "WHERE id = %s", (new_status, new_status, dataset_id))
        if body.message:
            conn.execute(
                "INSERT INTO import_log (job_id, dataset_id, level, message) VALUES (%s, %s, %s, %s)",
                (body.job_id, dataset_id, "info" if body.status == "complete" else "error", body.message),
            )
    if body.final:
        refresh_grid_if_needed(ds["category"])
    compact = compact_dataset(dataset_id, ds["category"]) if body.final and body.status == "complete" else None
    if body.final:
        db.execute("SELECT jj_tag_states()")      # register new states / tag datasets (state packs)
    report = job_report(body.job_id)
    if compact:
        report["compaction"] = compact
    if ds["category"] in ("admin", "road", "river", "canal"):
        report["next_step"] = ("Recompute derived fields for water bodies so district/block/village "
                               "assignment and road / river / canal distances use this layer.")
    return report


def compact_dataset(dataset_id: int, category: str) -> dict | None:
    """Store uploads compactly (see migrations/008_functions_compact.sql). Outlines were already simplified
    batch by batch; this moves attributes that are the same for the whole dataset out of every row.
    Bounded so it fits a serverless request; a very large dataset is finished by tools/compact_data.py."""
    if category == "admin":
        return None
    try:
        with db.long_transaction(45_000) as conn:
            return conn.execute("SELECT jj_compact_dataset(%s) AS r", (dataset_id,)).fetchone()["r"]
    except psycopg.errors.QueryCanceled:
        return {"deferred": True, "message": "Dataset is large: run  python tools/compact_data.py  to finish compaction."}


def job_report(job_id: int) -> dict:
    return db.fetch_one(
        """SELECT j.*, d.name AS dataset_name, d.category, d.feature_count,
                  (SELECT count(*) FROM import_log l WHERE l.job_id = j.id AND l.level = 'error') AS error_count,
                  (SELECT count(*) FROM import_log l WHERE l.job_id = j.id AND l.level = 'warning') AS warning_count
           FROM import_job j JOIN dataset d ON d.id = j.dataset_id WHERE j.id = %s""",
        (job_id,),
    )


# ---------------------------------------------------------------------------
@router.get("/datasets")
def list_datasets(category: str | None = None, include_deleted: bool = False,
                  _: User = Depends(analyst_or_admin)):
    return db.fetch_all(
        """SELECT d.id, d.name, d.category, d.admin_level, d.source, d.source_agency, d.source_date,
                  d.file_name, d.file_size_bytes, d.file_format, d.original_crs, d.geometry_types,
                  d.feature_count, d.status, d.is_active, d.style, d.created_at, d.processed_at, d.deleted_at,
                  u.full_name AS created_by,
                  (SELECT row_to_json(j) FROM (SELECT id, status, features_detected, features_inserted,
                          valid_geometries, repaired_geometries, failed_geometries, empty_geometries,
                          duplicate_ids, features_skipped, started_at, finished_at
                          FROM import_job WHERE dataset_id = d.id ORDER BY id DESC LIMIT 1) j) AS last_job,
                  (SELECT count(*) FROM import_job WHERE dataset_id = d.id) AS file_count
           FROM dataset d LEFT JOIN app_user u ON u.id = d.created_by
           WHERE (%(cat)s::text IS NULL OR d.category = %(cat)s) AND (%(del)s OR d.status <> 'deleted')
           ORDER BY d.category, d.created_at DESC""",
        {"cat": category, "del": include_deleted},
    )


@router.get("/datasets/{dataset_id}")
def get_dataset(dataset_id: int, _: User = Depends(analyst_or_admin)):
    ds = db.fetch_one("SELECT * FROM dataset WHERE id = %s", (dataset_id,))
    if not ds:
        raise HTTPException(404, "Dataset not found")
    ds["jobs"] = db.fetch_all("SELECT * FROM import_job WHERE dataset_id = %s ORDER BY id DESC", (dataset_id,))
    if ds["category"] == "waterbody":
        ds["quality"] = db.fetch_one(
            """SELECT count(*) AS features,
                      count(*) FILTER (WHERE geom_was_invalid) AS repaired,
                      count(*) FILTER (WHERE source_id_duplicate) AS duplicate_ids,
                      count(*) FILTER (WHERE cross_boundary_flag) AS cross_boundary,
                      count(*) FILTER (WHERE admin_assign_method = 'none') AS unassigned,
                      count(*) FILTER (WHERE admin_assign_method = 'nearest') AS assigned_nearest,
                      count(*) FILTER (WHERE road_dist_m IS NULL) AS no_road_distance,
                      sum(calc_area_ha) AS calc_area_ha, sum(source_area_ha) AS source_area_ha,
                      max(derived_at) AS derived_at
               FROM waterbody WHERE dataset_id = %s""",
            (dataset_id,),
        )
    return ds


@router.get("/datasets/{dataset_id}/logs")
def dataset_logs(dataset_id: int, level: str | None = None, limit: int = Query(500, le=5000),
                 offset: int = 0, _: User = Depends(analyst_or_admin)):
    return db.fetch_all(
        """SELECT id, job_id, level, feature_ref, message, created_at FROM import_log
           WHERE dataset_id = %(ds)s AND (%(lvl)s::text IS NULL OR level = %(lvl)s)
           ORDER BY id LIMIT %(lim)s OFFSET %(off)s""",
        {"ds": dataset_id, "lvl": level, "lim": limit, "off": offset},
    )


class DatasetPatch(BaseModel):
    name: str | None = None
    is_active: bool | None = None
    style: dict | None = None
    description: str | None = None
    source: str | None = None
    source_agency: str | None = None
    source_date: dt.date | None = None
    license: str | None = None


@router.patch("/datasets/{dataset_id}")
def update_dataset(dataset_id: int, body: DatasetPatch, _: User = Depends(admin_only)):
    data = body.model_dump(exclude_none=True)
    if not data:
        raise HTTPException(400, "Nothing to update")
    sets = ", ".join(f"{k} = %({k})s" for k in data)
    if "style" in data:
        data["style"] = Jsonb(data["style"])
    row = db.fetch_one(f"UPDATE dataset SET {sets}, updated_at = now() WHERE id = %(id)s RETURNING *",
                       {**data, "id": dataset_id})
    if not row:
        raise HTTPException(404, "Dataset not found")
    if "is_active" in data:
        refresh_grid_if_needed(row["category"])
    return row


@router.delete("/datasets/{dataset_id}")
def delete_dataset(dataset_id: int, _: User = Depends(admin_only)):
    """Removes the dataset's features but keeps its metadata, jobs and import log (status = deleted)."""
    ds = db.fetch_one("SELECT id, category, name FROM dataset WHERE id = %s", (dataset_id,))
    if not ds:
        raise HTTPException(404, "Dataset not found")
    table = {"waterbody": "waterbody", "admin": "admin_unit"}.get(ds["category"], "layer_feature")
    with db.long_transaction(280_000) as conn:
        n = conn.execute(f"DELETE FROM {table} WHERE dataset_id = %s", (dataset_id,)).rowcount
        conn.execute(
            """UPDATE dataset SET status = 'deleted', is_active = false, deleted_at = now(),
                      metadata = metadata || jsonb_build_object('deleted_feature_count', %s::int)
               WHERE id = %s""",
            (n, dataset_id),
        )
        conn.execute("INSERT INTO import_log (dataset_id, level, message) VALUES (%s, 'info', %s)",
                     (dataset_id, f"Dataset deleted: {n} features removed; metadata retained"))
    refresh_grid_if_needed(ds["category"])
    return {"deleted_features": n, "note": "Dataset metadata and import log are retained."}


class ReprocessIn(BaseModel):
    after_id: int = 0
    limit: int = Field(1000, ge=1, le=5000)


@router.post("/datasets/{dataset_id}/reprocess")
def reprocess(dataset_id: int, body: ReprocessIn, _: User = Depends(admin_only)):
    """Recompute derived values for a dataset in chunks (call until done=true)."""
    ds = db.fetch_one("SELECT id, category, metadata FROM dataset WHERE id = %s AND status <> 'deleted'",
                      (dataset_id,))
    if not ds:
        raise HTTPException(404, "Dataset not found")
    if ds["category"] == "admin":
        with db.long_transaction(280_000) as conn:
            if not (ds["metadata"] or {}).get("explicit_hierarchy"):
                # hierarchy was inferred spatially: infer again (e.g. after loading a parent level)
                conn.execute("UPDATE admin_unit SET state_id = NULL, district_id = NULL, block_id = NULL, "
                             "parent_id = NULL WHERE dataset_id = %s", (dataset_id,))
            conn.execute("SELECT jj_link_admin_units(%s)", (dataset_id,))
        return {"processed": 1, "done": True, "next_after_id": None, "remaining": 0}
    if ds["category"] != "waterbody":
        with db.long_transaction(280_000) as conn:
            conn.execute("UPDATE layer_feature SET geom_m = ST_Transform(geom, jj_setting('distance_srid')::int) "
                         "WHERE dataset_id = %s", (dataset_id,))
            _refresh_dataset_summary(conn, dataset_id, ds["category"])
        return {"processed": 1, "done": True, "next_after_id": None, "remaining": 0}
    ids = [r["id"] for r in db.fetch_all(
        "SELECT id FROM waterbody WHERE dataset_id = %s AND id > %s ORDER BY id LIMIT %s",
        (dataset_id, body.after_id, body.limit))]
    if ids:
        with db.long_transaction() as conn:
            conn.execute("SELECT jj_derive_waterbodies(%s::bigint[])", (ids,))
    last = ids[-1] if ids else body.after_id
    remaining = db.fetch_one("SELECT count(*) AS n FROM waterbody WHERE dataset_id = %s AND id > %s",
                             (dataset_id, last))["n"]
    if remaining == 0:
        with db.connection() as conn:
            _refresh_dataset_summary(conn, dataset_id, "waterbody")
            conn.execute("UPDATE dataset SET status = 'processed', processed_at = now() WHERE id = %s", (dataset_id,))
        refresh_grid_if_needed("waterbody")
    return {"processed": len(ids), "next_after_id": last if remaining else None, "remaining": remaining,
            "done": remaining == 0}


# ---------------------------------------------------------------------------
# Reference layers (roads, rivers, ...): list + vector tiles + paged GeoJSON export
# ---------------------------------------------------------------------------
@router.get("/layers")
def layers(_: User = Depends(analyst_or_admin)):
    return db.fetch_all(
        """SELECT id, name, category, admin_level, feature_count, is_active, style, geometry_types,
                  source, source_agency
           FROM dataset WHERE status = 'processed' ORDER BY category, name"""
    )


@router.get("/tiles/layers/{dataset_id}/{z}/{x}/{y}.pbf")
def layer_tiles(dataset_id: int, z: int, x: int, y: int):
    # reference layers are open data (OSM, government boundaries); cached at the CDN
    ds = db.fetch_one("SELECT category, style FROM dataset WHERE id = %s AND is_active AND status = 'processed'",
                      (dataset_id,))
    if not ds or ds["category"] in ("waterbody", "admin"):
        return Response(b"", media_type="application/vnd.mapbox-vector-tile")
    min_zoom = int((ds["style"] or {}).get("min_zoom", 5 if ds["category"] == "road" else 0))
    data = tiles.layer_tile(dataset_id, ds["category"], z, x, y, min_zoom)
    return Response(data, media_type="application/vnd.mapbox-vector-tile",
                    headers={"Cache-Control": "public, max-age=600, s-maxage=86400"})


@router.get("/datasets/{dataset_id}/features.geojson")
def layer_geojson(dataset_id: int, after_id: int = 0, limit: int = Query(2000, le=5000),
                  _: User = Depends(analyst_or_admin)):
    """Paged export of a non-waterbody dataset (waterbody datasets use /export?datasets=ID)."""
    ds = db.fetch_one("SELECT category FROM dataset WHERE id = %s", (dataset_id,))
    if not ds:
        raise HTTPException(404, "Dataset not found")
    if ds["category"] == "admin":
        sql = """SELECT id, jsonb_build_object('name', name, 'level', level, 'code', code,
                        'district', district_name, 'block', block_name) || original_attributes AS props,
                        ST_AsGeoJSON(geom, 7) AS g FROM admin_unit
                 WHERE dataset_id = %s AND id > %s ORDER BY id LIMIT %s"""
    else:
        sql = """SELECT id, jsonb_build_object('name', name, 'class', feature_class, 'source_id', source_id)
                        || coalesce((SELECT metadata -> 'constant_attributes' FROM dataset WHERE id = %s), '{}')
                        || original_attributes AS props, ST_AsGeoJSON(geom, 7) AS g FROM layer_feature
                 WHERE dataset_id = %s AND id > %s ORDER BY id LIMIT %s"""
    rows = db.fetch_all(sql, (dataset_id, after_id, limit) if ds["category"] == "admin"
                        else (dataset_id, dataset_id, after_id, limit))
    import json
    feats = ",".join('{"type":"Feature","properties":%s,"geometry":%s}' % (json.dumps(r["props"]), r["g"]) for r in rows)
    nxt = rows[-1]["id"] if len(rows) == limit else ""
    return Response('{"type":"FeatureCollection","features":[' + feats + "]}", media_type="application/geo+json",
                    headers={"X-Export-Next": str(nxt), "X-Export-Done": "0" if nxt else "1",
                             "Access-Control-Expose-Headers": "X-Export-Next, X-Export-Done"})
