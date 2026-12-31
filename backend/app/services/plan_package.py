"""Plan package: one self-contained file with everything a cluster plan shows.

The file is a GeoJSON FeatureCollection (opens in QGIS / geojson.io) with
a top-level ``jaljeevika_plan`` header. Every feature has ``properties.layer``:

  cluster      cluster outline + status, assignment, stats
  waterbody    each member's real outline, visit order, distances, admin names
  river / canal / stream / dam / road ...
               context layers loaded in the database, clipped to the plan area

The app can open the file without a server round trip (view only) and can
import it back as a plan (water bodies matched by application id + source id,
then by source id + dataset name).
"""
from __future__ import annotations

import datetime as dt
import json
from typing import Any

from psycopg.types.json import Jsonb

from .. import db

FORMAT = "jaljeevika-plan"
VERSION = 1
CONTEXT_CATEGORIES = ("river", "canal", "stream", "dam", "road", "railway", "wetland", "settlement", "school")
CONTEXT_LIMIT = 20_000        # features per category (a plan area is a few blocks at most)
MARGIN_DEG = 0.01             # ~1 km around the clusters
MAX_CREATE = 3_000            # water bodies a browser plan may add (the request must stay under Vercel's 4.5 MB)


def _feature(layer: str, geom: Any, props: dict) -> dict:
    return {"type": "Feature", "properties": {"layer": layer, **props}, "geometry": geom}


def build(pid: int) -> dict:
    plan = db.fetch_one(
        """SELECT p.id, p.name, p.status, p.note, p.filters, p.params, p.input_count, p.created_at,
                  u.full_name AS created_by
           FROM cluster_plan p LEFT JOIN app_user u ON u.id = p.created_by WHERE p.id = %s""", (pid,))
    if not plan:
        raise LookupError("Cluster plan not found")
    feats: list[dict] = []

    for c in db.fetch_all(
        """SELECT c.seq, c.name, c.status, u.full_name AS assigned_to, c.due_date, c.note, c.wb_count,
                  round(c.total_area_ha::numeric, 3)::float8 AS total_area_ha,
                  round((c.total_area_ha * 2.4710538146716534)::numeric, 3)::float8 AS total_area_acres, round(c.span_m)::int AS span_m,
                  round(c.route_m)::int AS route_m, round(c.avg_road_dist_m)::int AS avg_road_dist_m, c.villages,
                  di.name AS district, bl.name AS block,
                  ST_AsGeoJSON(coalesce(c.hull, c.centroid), 6)::json AS g,
                  ST_AsGeoJSON(c.centroid, 6)::json AS centroid
           FROM plan_cluster c LEFT JOIN app_user u ON u.id = c.assigned_user_id
           LEFT JOIN admin_unit di ON di.id = c.district_id LEFT JOIN admin_unit bl ON bl.id = c.block_id
           WHERE c.plan_id = %s ORDER BY c.seq""", (pid,)):
        g = c.pop("g")
        feats.append(_feature("cluster", g, c))

    for w in db.fetch_all(
        """SELECT c.seq AS cluster_seq, c.name AS cluster, m.visit_order,
                  w.id AS waterbody_id, w.source_id, d.name AS dataset, w.source_name, w.source_type AS waterbody_type,
                  round(w.analysis_area_ha::numeric, 3)::float8 AS area_ha,
                  round((w.analysis_area_ha * 2.4710538146716534)::numeric, 3)::float8 AS area_acres,
                  round(w.road_dist_m::numeric)::int AS road_dist_m, round(w.river_dist_m::numeric)::int AS river_dist_m,
                  round(w.canal_dist_m::numeric)::int AS canal_dist_m,
                  vi.name AS village, pa.name AS panchayat, bl.name AS block, di.name AS district,
                  round(ST_Y(w.rep_point)::numeric, 6)::float8 AS lat, round(ST_X(w.rep_point)::numeric, 6)::float8 AS lon,
                  w.survey_status, w.intervention_status,
                  ST_AsGeoJSON(w.geom, 6)::json AS g
           FROM plan_cluster c JOIN plan_cluster_member m ON m.cluster_id = c.id
           JOIN waterbody w ON w.id = m.waterbody_id JOIN dataset d ON d.id = w.dataset_id
           LEFT JOIN admin_unit di ON di.id = w.calc_district_id LEFT JOIN admin_unit bl ON bl.id = w.calc_block_id
           LEFT JOIN admin_unit pa ON pa.id = w.calc_panchayat_id LEFT JOIN admin_unit vi ON vi.id = w.calc_village_id
           WHERE c.plan_id = %s ORDER BY c.seq, m.visit_order""", (pid,)):
        g = w.pop("g")
        feats.append(_feature("waterbody", g, w))

    # context layers around the plan (whatever is loaded in the database)
    ctx_counts: dict[str, int] = {}
    area = db.fetch_one(
        "SELECT ST_Expand(ST_Extent(coalesce(hull, centroid))::geometry, %s) AS a FROM plan_cluster WHERE plan_id = %s",
        (MARGIN_DEG, pid))
    if area and area["a"] is not None:
        for cat in CONTEXT_CATEGORIES:
            rows = db.fetch_all(
                """SELECT lf.source_id, lf.name, lf.feature_class AS class, d.name AS dataset,
                          ST_AsGeoJSON(ST_SimplifyPreserveTopology(ST_Intersection(lf.geom, a.a), 0.00002), 6)::json AS g
                   FROM layer_feature lf JOIN dataset d ON d.id = lf.dataset_id,
                        (SELECT ST_SetSRID(%s::geometry, 4326) AS a) a
                   WHERE lf.category = %s AND d.is_active AND d.status <> 'deleted' AND lf.geom && a.a
                     AND ST_Intersects(lf.geom, a.a)
                   LIMIT %s""", (area["a"], cat, CONTEXT_LIMIT))
            for r in rows:
                g = r.pop("g")
                if g and g.get("coordinates"):
                    feats.append(_feature(cat, g, r))
            if rows:
                ctx_counts[cat] = len(rows)

    header = {
        "format": FORMAT, "version": VERSION, "exported_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "plan": {k: plan[k] for k in ("name", "status", "note", "filters", "params", "input_count", "created_at",
                                      "created_by")},
        "counts": {"clusters": sum(f["properties"]["layer"] == "cluster" for f in feats),
                   "waterbodies": sum(f["properties"]["layer"] == "waterbody" for f in feats), **ctx_counts},
        "attribution": "Water bodies: source datasets as named per feature. OSM layers © OpenStreetMap contributors (ODbL).",
    }
    return {"type": "FeatureCollection", "jaljeevika_plan": header, "features": feats}


def dumps(pkg: dict) -> str:
    return json.dumps(pkg, separators=(",", ":"), ensure_ascii=False, default=str)


def validate(pkg: Any) -> dict:
    if not isinstance(pkg, dict) or pkg.get("type") != "FeatureCollection":
        raise ValueError("Not a plan file: expected a GeoJSON FeatureCollection")
    h = pkg.get("jaljeevika_plan")
    if not isinstance(h, dict) or h.get("format") != FORMAT:
        raise ValueError("Not a Jaljeevika plan file (missing jaljeevika_plan header)")

    raw_v = h.get("version")
    if raw_v is None or isinstance(raw_v, (list, dict, bool)):
        raise ValueError("Plan file version must be an integer")
    try:
        v = int(raw_v)
    except (ValueError, TypeError):
        raise ValueError("Plan file version must be an integer")
    if v <= 0:
        raise ValueError("Plan file version must be an integer")
    if v > VERSION:
        raise ValueError(f"Plan file version {v} is newer than this app supports ({VERSION})")

    exp = h.get("exported_at")
    if exp is not None and not isinstance(exp, str):
        raise ValueError("Header 'exported_at' must be a string or absent")

    feats = pkg.get("features")
    if not isinstance(feats, list):
        raise ValueError("Invalid plan file: 'features' must be a list")

    for i, f in enumerate(feats):
        if not isinstance(f, dict):
            raise ValueError(f"Feature at index {i} must be an object")
        p = f.get("properties")
        if not isinstance(p, dict):
            raise ValueError(f"Feature at index {i} properties must be an object")

    clusters = [f for f in feats if f.get("properties", {}).get("layer") == "cluster"]
    if not clusters:
        raise ValueError("The plan file has no clusters")

    seen_seqs: set[int] = set()
    for c in clusters:
        p = c["properties"]
        raw_seq = p.get("seq")
        if raw_seq is None or isinstance(raw_seq, (list, dict, bool)):
            raise ValueError("Cluster feature is missing an integer 'seq'")
        try:
            seq = int(raw_seq)
        except (ValueError, TypeError):
            raise ValueError("Cluster feature is missing an integer 'seq'")
        if seq in seen_seqs:
            raise ValueError(f"Duplicate cluster seq: {seq}")
        seen_seqs.add(seq)

        if c.get("geometry") is None and not p.get("centroid"):
            raise ValueError(f"Cluster {seq} has no geometry and no centroid")

    wbs = [f for f in feats if f.get("properties", {}).get("layer") == "waterbody"]
    for w in wbs:
        p = w["properties"]
        raw_cseq = p.get("cluster_seq")
        if raw_cseq is None or isinstance(raw_cseq, (list, dict, bool)):
            raise ValueError("Waterbody feature is missing an integer 'cluster_seq'")
        try:
            cseq = int(raw_cseq)
        except (ValueError, TypeError):
            raise ValueError("Waterbody feature is missing an integer 'cluster_seq'")
        if cseq not in seen_seqs:
            raise ValueError(f"Waterbody references unknown cluster_seq: {cseq}")

    return h


def import_package(pkg: dict, user_id: int, name: str | None = None) -> dict:
    """Recreate a plan from a package. Clusters keep their outline, status, due date and note;
    field-worker assignments are not recreated (the users may differ between installations)."""
    h = validate(pkg)
    feats = pkg.get("features") or []
    clusters = [f for f in feats if f.get("properties", {}).get("layer") == "cluster"]
    wbs = [f for f in feats if f.get("properties", {}).get("layer") == "waterbody"]
    if not clusters:
        raise ValueError("The plan file has no clusters")

    # match water bodies: same app id + same source id, else same source id + same dataset name
    keys = [(p.get("waterbody_id"), str(p.get("source_id")), p.get("dataset")) for p in (f["properties"] for f in wbs)]
    matched: dict[int, int] = {}
    if keys:
        rows = db.fetch_all(
            """WITH k AS (SELECT * FROM unnest(%s::bigint[], %s::text[], %s::text[]) WITH ORDINALITY
                          AS k(wid, sid, ds, n))
               SELECT k.n, coalesce(
                   (SELECT w.id FROM waterbody w WHERE w.id = k.wid AND w.source_id = k.sid),
                   (SELECT w.id FROM waterbody w JOIN dataset d ON d.id = w.dataset_id
                     WHERE w.source_id = k.sid AND d.name = k.ds AND d.status <> 'deleted' ORDER BY w.id LIMIT 1)) AS id
               FROM k""",
            ([k[0] for k in keys], [k[1] for k in keys], [k[2] for k in keys]))
        matched = {r["n"] - 1: r["id"] for r in rows if r["id"] is not None}

    plan = h.get("plan") or {}
    source = plan.get("source") if isinstance(plan.get("source"), dict) else {}
    browser = source.get("kind") == "browser"
    create: list[int] = []            # water bodies to add to the database (browser plans only)
    if browser:
        # a plan made in the browser from a file: water bodies already in the database are the same
        # source id at the same place (the rule uploads use for duplicates); only the rest are added
        todo = [i for i in range(len(wbs)) if i not in matched and wbs[i].get("geometry")]
        if todo:
            rows = db.fetch_all(
                """WITH k AS (SELECT * FROM unnest(%s::int[], %s::text[], %s::text[]) AS k(n, sid, g))
                   SELECT k.n, (SELECT w.id FROM waterbody w
                                WHERE w.source_id = k.sid
                                  AND ST_DWithin(w.geom, ST_PointOnSurface(ST_SetSRID(ST_GeomFromGeoJSON(k.g), 4326)), 0.00005)
                                ORDER BY w.id LIMIT 1) AS id
                   FROM k""",
                (todo, [str(wbs[i]["properties"].get("source_id")) for i in todo],
                 [json.dumps(wbs[i]["geometry"]) for i in todo]))
            matched.update({r["n"]: r["id"] for r in rows if r["id"] is not None})
        create = [i for i in range(len(wbs)) if i not in matched and wbs[i].get("geometry")]
        if len(create) > MAX_CREATE:
            raise ValueError(f"The plan has {len(create):,} water bodies that are not in the database yet; "
                             f"save plans of up to {MAX_CREATE:,} (plan one block or district at a time)")

    with db.long_transaction() as conn:
        if create:
            matched.update(_create_planned(conn, [wbs[i] for i in create], create, source, user_id))
        pid = conn.execute(
            """INSERT INTO cluster_plan (name, filters, params, status, note, input_count, created_by)
               VALUES (%s, %s, %s, 'draft', %s, %s, %s) RETURNING id""",
            (name or f"{plan.get('name', 'Imported plan')} (imported)", json.dumps(plan.get("filters") or {}),
             json.dumps(plan.get("params") or {}),
             ((plan.get("note") or "") + f"\nImported from plan file exported {h.get('exported_at', '')[:10]}").strip(),
             plan.get("input_count") or 0, user_id)).fetchone()["id"]
        seq_to_id: dict[int, int] = {}
        for f in clusters:
            p = f["properties"]
            geom = json.dumps(f.get("geometry"))
            cen = json.dumps(p.get("centroid")) if p.get("centroid") else None
            status = p.get("status") if p.get("status") in (
                "proposed", "approved", "assigned", "in_progress", "completed", "dropped") else "proposed"
            if status == "assigned":
                status = "approved"   # the assignee is not carried over
            seq_to_id[int(p["seq"])] = conn.execute(
                """INSERT INTO plan_cluster (plan_id, seq, name, status, due_date, note, wb_count, total_area_ha,
                       span_m, route_m, avg_road_dist_m, villages, centroid, hull)
                   VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s,
                           coalesce(ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326),
                                    ST_PointOnSurface(ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326))),
                           CASE WHEN GeometryType(ST_GeomFromGeoJSON(%s)) LIKE '%%POLYGON'
                                THEN ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326) END)
                   RETURNING id""",
                (pid, int(p["seq"]), p.get("name") or f"Cluster {p['seq']}", status, p.get("due_date"), p.get("note"),
                 int(p.get("wb_count") or 0), p.get("total_area_ha"), p.get("span_m"), p.get("route_m"),
                 p.get("avg_road_dist_m"), p.get("villages"), cen, geom, geom, geom)).fetchone()["id"]
        cids, wids, orders = [], [], []
        seen = set()
        for i, f in enumerate(wbs):
            wid, cid = matched.get(i), seq_to_id.get(int(f["properties"].get("cluster_seq") or -1))
            if wid and cid and (cid, wid) not in seen:
                seen.add((cid, wid))
                cids.append(cid); wids.append(wid); orders.append(int(f["properties"].get("visit_order") or 0))
        if cids:
            conn.execute("""INSERT INTO plan_cluster_member (cluster_id, waterbody_id, visit_order)
                            SELECT * FROM unnest(%s::int[], %s::bigint[], %s::int[])""", (cids, wids, orders))
        # district / block from the matched members
        conn.execute(
            """UPDATE plan_cluster c SET district_id = s.d, block_id = s.b FROM (
                   SELECT m.cluster_id, mode() WITHIN GROUP (ORDER BY w.calc_district_id) d,
                          mode() WITHIN GROUP (ORDER BY w.calc_block_id) b
                   FROM plan_cluster_member m JOIN waterbody w ON w.id = m.waterbody_id
                   WHERE m.cluster_id = ANY(%s) GROUP BY m.cluster_id) s WHERE c.id = s.cluster_id""",
            (list(seq_to_id.values()),))
    return {"id": pid, "clusters": len(clusters), "waterbodies_in_file": len(wbs), "matched": len(cids),
            "created": len(create), "not_found": len(wbs) - len(cids)}


def planned_dataset_name(source: dict) -> str:
    return f"{source.get('file') or 'Browser plan'} · planned water bodies"


def _create_planned(conn, feats: list[dict], idx: list[int], source: dict, user_id: int) -> dict[int, int]:
    """Add a browser plan's water bodies to the database: one dataset per source file (a later plan from
    the same file reuses its water bodies). The distances the planner saw (from the map tiles) are kept
    where the database has none. Returns {index in wbs: waterbody id}."""
    ds_name = planned_dataset_name(source)
    ds = conn.execute("SELECT id FROM dataset WHERE name = %s AND category = 'waterbody' AND status <> 'deleted' "
                      "AND metadata->>'created_by' = 'plan_import' ORDER BY id LIMIT 1", (ds_name,)).fetchone()
    mapping = {"id_field": "source_id", "name_field": "source_name", "type_field": "waterbody_type",
               "area_field": "area_ha", "skip_existing": False}
    if ds:
        ds_id = ds["id"]
    else:
        ds_id = conn.execute(
            """INSERT INTO dataset (name, category, status, field_mapping, created_by, file_name, description, metadata)
               VALUES (%s, 'waterbody', 'importing', %s, %s, %s, %s, %s) RETURNING id""",
            (ds_name, json.dumps(mapping), user_id, source.get("file"),
             "Water bodies of plans made in the browser from this file. Removed when their plans are archived, "
             "unless they have surveys, interventions or assignments.",
             json.dumps({"created_by": "plan_import"}))).fetchone()["id"]
    conn.execute("UPDATE dataset SET status = 'importing', field_mapping = %s WHERE id = %s", (json.dumps(mapping), ds_id))
    job = conn.execute("INSERT INTO import_job (dataset_id, client, started_by, features_detected, file_name) "
                       "VALUES (%s, 'plan', %s, %s, %s) RETURNING id",
                       (ds_id, user_id, len(feats), source.get("file"))).fetchone()["id"]
    items = []
    for n, f in zip(idx, feats):
        p = f["properties"]
        attrs = p.get("attributes") if isinstance(p.get("attributes"), dict) else {}
        items.append({"i": n + 1, "g": f["geometry"], "p": {
            **attrs, "source_id": str(p.get("source_id")), "source_name": p.get("source_name"),
            "waterbody_type": p.get("waterbody_type"), "area_ha": p.get("area_ha")}})
    res = conn.execute("SELECT jj_ingest_features(%s, %s, 4326, %s) AS r", (ds_id, job, Jsonb(items))).fetchone()["r"]
    if res["ids"]:
        conn.execute("SELECT jj_derive_waterbodies(%s::bigint[])", (res["ids"],))
    by_sid = {r["source_id"]: r["id"] for r in conn.execute(
        "SELECT id, source_id FROM waterbody WHERE dataset_id = %s AND source_id = ANY(%s)",
        (ds_id, [str(f["properties"].get("source_id")) for f in feats]))}
    out = {n: by_sid[str(f["properties"].get("source_id"))] for n, f in zip(idx, feats)
           if str(f["properties"].get("source_id")) in by_sid}
    # the planner's distances (map tiles) where the database has no network for the area
    vals = [(out[n], *(_num(f["properties"].get(k)) for k in ("road_dist_m", "river_dist_m", "canal_dist_m")))
            for n, f in zip(idx, feats) if n in out]
    if vals:
        conn.execute(
            """UPDATE waterbody w SET road_dist_m = coalesce(w.road_dist_m, v.road),
                                      river_dist_m = coalesce(w.river_dist_m, v.river),
                                      canal_dist_m = coalesce(w.canal_dist_m, v.canal)
               FROM unnest(%s::bigint[], %s::float8[], %s::float8[], %s::float8[]) AS v(id, road, river, canal)
               WHERE w.id = v.id""", [list(c) for c in zip(*vals)])
    conn.execute("""UPDATE dataset SET status = 'processed', feature_count = (SELECT count(*) FROM waterbody WHERE dataset_id = %s),
                           updated_at = now() WHERE id = %s""", (ds_id, ds_id))
    conn.execute("UPDATE import_job SET status = 'complete', finished_at = now() WHERE id = %s", (job,))
    return out


def _num(v: Any) -> float | None:
    try:
        return float(v) if v is not None and v != "" else None
    except (TypeError, ValueError):
        return None


def release_planned(conn) -> int:
    """Remove water bodies that exist only for plans (browser plans) once no open plan needs them.
    Kept: anything with a survey, an intervention, a status change or a field assignment (the field
    team's work), and anything still in a plan that is not archived. Uploaded datasets are never touched."""
    rows = conn.execute(
        """DELETE FROM waterbody w USING dataset d
           WHERE d.id = w.dataset_id AND d.metadata->>'created_by' = 'plan_import'
             AND w.survey_status = 'not_surveyed' AND w.intervention_status = 'none'
             AND NOT EXISTS (SELECT 1 FROM survey s WHERE s.waterbody_id = w.id)
             AND NOT EXISTS (SELECT 1 FROM intervention i WHERE i.waterbody_id = w.id)
             AND NOT EXISTS (SELECT 1 FROM field_assignment fa WHERE fa.waterbody_id = w.id)
             AND NOT EXISTS (SELECT 1 FROM plan_cluster_member m JOIN plan_cluster c ON c.id = m.cluster_id
                             JOIN cluster_plan p ON p.id = c.plan_id
                             WHERE m.waterbody_id = w.id AND p.status <> 'archived')
           RETURNING w.dataset_id""").fetchall()
    for ds_id in {r["dataset_id"] for r in rows}:
        conn.execute("UPDATE dataset SET feature_count = (SELECT count(*) FROM waterbody WHERE dataset_id = %s), "
                     "updated_at = now() WHERE id = %s", (ds_id, ds_id))
    return len(rows)
