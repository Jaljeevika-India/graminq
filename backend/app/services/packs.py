"""State packs: keep every state available, load only the states people use.

A state's data (water bodies + area splits, admin units below state level,
reference layers such as rivers and canals) is exported into a *pack*:
gzip-compressed CSV parts plus a manifest, kept in object storage (a local
folder, or Supabase Storage in production). Loading a state copies the parts
back; unloading deletes the rows. Every step is small, so the browser drives
the work part by part and each request stays well inside a serverless time
limit.

Rules
-----
* The state outline (admin_unit level 'state') is never unloaded, so every
  state can always be selected.
* Nothing that people created is lost: a water body with a survey, photo,
  intervention, field assignment, cluster-plan membership or a changed status
  is *pinned* and stays in the database when its state is unloaded (hidden
  until the state is loaded again). The admin units it points to stay too.
* Loading never overwrites a row that is still in the database (pinned rows
  keep their current state).
* Layer categories in ``pack_exclude_categories`` (road, stream: drawn from
  OpenStreetMap tiles) are not packed and never unloaded.
* Before a state is loaded, least-recently-used states are unloaded until the
  database fits ``db_budget_mb`` (free plan: 500 MB).
"""
from __future__ import annotations

import datetime as dt
import gzip
import io
import json
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from .. import db
from ..config import get_settings

FORMAT = "jaljeevika-state-pack"
VERSION = 2                   # 2: water bodies in compact form + attr_profile parts (013_multistate.sql)
PINNED = """(w.survey_status <> 'not_surveyed' OR w.intervention_status <> 'none'
             OR EXISTS (SELECT 1 FROM survey s WHERE s.waterbody_id = w.id)
             OR EXISTS (SELECT 1 FROM intervention i WHERE i.waterbody_id = w.id)
             OR EXISTS (SELECT 1 FROM field_assignment fa WHERE fa.waterbody_id = w.id)
             OR EXISTS (SELECT 1 FROM plan_cluster_member m WHERE m.waterbody_id = w.id)
             OR EXISTS (SELECT 1 FROM waterbody_detail wd WHERE wd.waterbody_id = w.id))"""
LOCK_KEY = 7_406_110          # advisory lock: one load / unload / build step at a time


# ---------------------------------------------------------------------------
# storage
# ---------------------------------------------------------------------------
class Storage:
    def put(self, path: str, data: bytes) -> None: ...
    def get(self, path: str) -> bytes: ...
    def delete(self, paths: list[str]) -> None: ...


class LocalStorage(Storage):
    def __init__(self, root: str):
        self.root = Path(root)

    def put(self, path: str, data: bytes) -> None:
        p = self.root / path
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_suffix(p.suffix + ".tmp")
        tmp.write_bytes(data)
        tmp.replace(p)

    def get(self, path: str) -> bytes:
        return (self.root / path).read_bytes()

    def delete(self, paths: list[str]) -> None:
        for p in paths:
            (self.root / p).unlink(missing_ok=True)
        for d in {(self.root / p).parent for p in paths}:
            try:
                d.rmdir()          # only if now empty
            except OSError:
                pass


class SupabaseStorage(Storage):
    """Supabase Storage REST API (private bucket, service-role key used server side only)."""

    def __init__(self, url: str, key: str, bucket: str):
        if not url or not key:
            raise RuntimeError("PACK_STORAGE=supabase needs SUPABASE_URL and SUPABASE_SERVICE_KEY")
        self.base, self.key, self.bucket = url.rstrip("/") + "/storage/v1", key, bucket
        self._bucket_ready = False

    def _req(self, method: str, url: str, data: bytes | None = None, ctype: str = "application/octet-stream",
             extra: dict | None = None) -> bytes:
        # new-style keys (sb_secret_…) are not JWTs: they go in the apikey header only;
        # legacy service_role keys (JWTs) are also sent as a bearer token
        h = {"apikey": self.key, "Content-Type": ctype, **(extra or {})}
        if not self.key.startswith("sb_"):
            h["Authorization"] = f"Bearer {self.key}"
        # a dropped connection (TLS EOF, reset, timeout) is tried again; an HTTP answer (4xx / 5xx) is not
        for attempt in range(3):
            try:
                with urllib.request.urlopen(urllib.request.Request(url, data=data, method=method, headers=h),
                                            timeout=50) as r:
                    return r.read()
            except urllib.error.HTTPError:
                raise
            except (urllib.error.URLError, ConnectionError, TimeoutError):
                if attempt == 2:
                    raise
                time.sleep(1 + 2 * attempt)

    def _ensure_bucket(self) -> None:
        if self._bucket_ready:
            return
        try:
            self._req("POST", f"{self.base}/bucket", json.dumps({"id": self.bucket, "name": self.bucket,
                                                                  "public": False}).encode(), "application/json")
        except urllib.error.HTTPError as e:
            if e.code not in (400, 409):      # already exists
                raise
        self._bucket_ready = True

    def put(self, path: str, data: bytes) -> None:
        self._ensure_bucket()
        self._req("POST", f"{self.base}/object/{self.bucket}/{path}", data, extra={"x-upsert": "true"})

    def get(self, path: str) -> bytes:
        return self._req("GET", f"{self.base}/object/{self.bucket}/{path}")

    def delete(self, paths: list[str]) -> None:
        if paths:
            self._req("DELETE", f"{self.base}/object/{self.bucket}", json.dumps({"prefixes": paths}).encode(),
                      "application/json")


NO_PACKS = ("This site keeps its states loaded all the time and has no pack storage: states are added to it with "
            "cloud.bat --env <its settings file> state-push / state-load (docs/DEPLOYMENT.md, \"Several sites\").")


def packs_enabled() -> bool:
    return get_settings().pack_storage != "none"


def storage() -> Storage:
    s = get_settings()
    if s.pack_storage == "none":
        raise ValueError(NO_PACKS)
    if s.pack_storage == "supabase":
        return SupabaseStorage(s.supabase_url, s.supabase_service_key, s.pack_bucket)
    return LocalStorage(s.pack_dir)


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------
def _setting(conn, key: str, default: str) -> str:
    r = conn.execute("SELECT jj_setting(%s) AS v", (key,)).fetchone()
    return r["v"] if r and r["v"] is not None else default


def _excluded(conn) -> list[str]:
    return [c.strip() for c in _setting(conn, "pack_exclude_categories", "road,stream").split(",") if c.strip()]


def _columns(conn, table: str) -> list[str]:
    return [r["attname"] for r in conn.execute(
        """SELECT attname FROM pg_attribute WHERE attrelid = %s::regclass AND attnum > 0
           AND NOT attisdropped AND attgenerated = '' ORDER BY attnum""", (table,)).fetchall()]


def _datasets(conn, sid: int, excluded: list[str]) -> dict[str, list[int]]:
    rows = conn.execute(
        """SELECT id, category FROM dataset WHERE state_unit_id = %s AND status <> 'deleted'
           AND NOT (category = ANY(%s))""", (sid, excluded)).fetchall()
    out: dict[str, list[int]] = {"waterbody": [], "admin": [], "layer": []}
    for r in rows:
        out["waterbody" if r["category"] == "waterbody" else "admin" if r["category"] == "admin" else "layer"].append(r["id"])
    return out


# row selections per pack table (parameters: %(wb)s, %(adm)s, %(lay)s dataset id arrays; %(sid)s state unit)
SOURCES = {
    # boundaries level by level, so a parent is always loaded before its children
    **{f"admin_unit@{lvl}": ("u", "admin_unit u", f"u.dataset_id = ANY(%(adm)s) AND u.level = '{lvl}'")
       for lvl in ("district", "block", "panchayat", "village")},
    "waterbody": ("w", "waterbody w JOIN dataset d ON d.id = w.dataset_id", "w.dataset_id = ANY(%(wb)s)"),
    # after the water bodies: their export adds the profiles they use
    "attr_profile": ("ap", "attr_profile ap", "ap.dataset_id = ANY(%(wb)s)"),
    "waterbody_admin_split": ("x", "waterbody_admin_split x JOIN waterbody w ON w.id = x.waterbody_id",
                              "w.dataset_id = ANY(%(wb)s)"),
    "layer_feature": ("lf", "layer_feature lf", "lf.dataset_id = ANY(%(lay)s)"),
}
ORDER = ["admin_unit@district", "admin_unit@block", "admin_unit@panchayat", "admin_unit@village",
         "waterbody", "attr_profile", "waterbody_admin_split", "layer_feature"]
# column the parts are cut along (it need not be unique: attr_profile is cut by dataset)
KEYS = {"admin_unit": "id", "waterbody": "id", "waterbody_admin_split": "waterbody_id", "layer_feature": "id",
        "attr_profile": "dataset_id"}
# loading never overwrites a row that is still in the database
CONFLICT = {"admin_unit": "ON CONFLICT (id) DO NOTHING", "waterbody": "ON CONFLICT (id) DO NOTHING",
            "layer_feature": "ON CONFLICT (id) DO NOTHING", "waterbody_admin_split": "ON CONFLICT DO NOTHING",
            "attr_profile": "ON CONFLICT DO NOTHING"}
# space a loaded row takes in indexes (measured on the Bihar data; the first real load replaces the estimate)
INDEX_BYTES = {"waterbody": 300, "admin_unit": 130, "layer_feature": 200, "waterbody_admin_split": 60, "attr_profile": 40}
HEAP_OVERHEAD = 1.08         # page headers, line pointers and free space on top of the row data

# Water bodies are exported in compact form: original attributes split into a shared profile and what is
# unique to the row (014_functions_attributes.sql), and source / agency / date / CRS left empty when they
# equal the dataset's. Every row is rebuilt and compared on the way out; a row that would not come back
# exactly is exported in full form (attr_profile NULL).
_FULL = ("jj_wb_attributes(w.dataset_id, w.attr_profile, w.original_attributes, w.source_id, w.source_name, "
         "w.source_type, w.source_area_ha, w.source_lat, w.source_lon, false)")
WB_LATERAL = f"""
    JOIN jsonb_each(%(plans)s::jsonb) pl ON pl.key::int = w.dataset_id
    CROSS JOIN LATERAL (SELECT {_FULL} AS full) f
    CROSS JOIN LATERAL jj_wb_encode(f.full, ARRAY(SELECT jsonb_array_elements_text(pl.value -> 'keys')),
                                    pl.value -> 'pairs', w.source_id, w.source_name, w.source_type,
                                    w.source_area_ha, w.source_lat, w.source_lon) e
    CROSS JOIN LATERAL (SELECT jj_wb_join(e.attrs, e.cols, e.rest, w.source_id, w.source_name, w.source_type,
                                          w.source_area_ha, w.source_lat, w.source_lon) = f.full AS ok) chk
    CROSS JOIN LATERAL (SELECT CASE WHEN %(simp)s > 0 AND ST_Dimension(w.geom) = 2
                                    THEN ST_SimplifyPreserveTopology(w.geom, %(simp)s / 111320.0) END AS g) sg"""
LF_LATERAL = """
    CROSS JOIN LATERAL (SELECT CASE WHEN %(simp_layer)s > 0 AND ST_Dimension(lf.geom) > 0
                                    THEN ST_SimplifyPreserveTopology(lf.geom, %(simp_layer)s / 111320.0) END AS g) sg"""
# a simplified outline is used only when it is still a valid, non-empty shape
_SIMPLER = "CASE WHEN sg.g IS NOT NULL AND ST_IsValid(sg.g) AND NOT ST_IsEmpty(sg.g) THEN sg.g ELSE {a}.geom END"
LF_EXPR = {"geom": _SIMPLER.format(a="lf"),
           "geom_m": "NULL::geometry",       # recomputed on load from the outline above (layer_feature trigger)
           "geom_compacted": "true"}
WB_EXPR = {
    "geom": _SIMPLER.format(a="w"),
    "rep_point_3857": "NULL::geometry",     # no longer used (013_multistate.sql); not carried in packs
    "attr_profile": "e.profile",            # final values decided in _build_part from the checks
    "original_attributes": "e.rest",
    "source": "CASE WHEN w.source IS NOT DISTINCT FROM d.source THEN NULL ELSE w.source END",
    "source_agency": "CASE WHEN w.source_agency IS NOT DISTINCT FROM d.source_agency THEN NULL ELSE w.source_agency END",
    "source_date": "CASE WHEN w.source_date IS NOT DISTINCT FROM d.source_date THEN NULL ELSE w.source_date END",
    "original_crs": "CASE WHEN w.original_crs IS NOT DISTINCT FROM d.original_crs THEN NULL ELSE w.original_crs END",
}
PROFILE_MAX_VALUES = 64      # an attribute with more distinct values than this stays with each row
PROFILE_MAX_COMBOS = 4000    # keep the number of profiles per dataset small
PAIR_COLUMNS = ("source_id", "source_name", "source_type", "source_area_ha", "source_lat", "source_lon")


def _table(entry: str) -> str:
    return entry.split("@")[0]


def _key_col(entry: str, alias: str) -> str:
    return f"{alias}.{KEYS[_table(entry)]}"


def _attr_plan(conn, ds_id: int) -> dict:
    """Which attributes of a water-body dataset go into profiles (keys), and which may equal one of the row's
    own columns (pairs). Decided once from a sample and kept in dataset.metadata.attr_plan; any plan is lossless
    (every row is checked on export), a good one only saves more space."""
    plan = conn.execute("SELECT metadata -> 'attr_plan' AS p FROM dataset WHERE id = %s", (ds_id,)).fetchone()["p"]
    if plan:
        return plan
    sample = f"""SELECT {_FULL} AS a, w.source_id, w.source_name, w.source_type,
                        w.source_area_ha::text AS source_area_ha, w.source_lat::text AS source_lat,
                        w.source_lon::text AS source_lon
                 FROM waterbody w WHERE w.dataset_id = %(ds)s ORDER BY w.id LIMIT 20000"""
    matches = ", ".join(f"count(*) FILTER (WHERE jsonb_typeof(e.value) IN ('number', 'string') "
                        f"AND s.a ->> e.key = s.{c}) AS m_{c}" for c in PAIR_COLUMNS)
    stats = conn.execute(f"""WITH s AS ({sample})
                             SELECT e.key, count(*) AS n, count(DISTINCT e.value) AS nd, {matches}
                             FROM s, jsonb_each(s.a) e GROUP BY e.key""", {"ds": ds_id}).fetchall()
    pairs: dict[str, str] = {}
    for r in stats:
        best = max(PAIR_COLUMNS, key=lambda c: r[f"m_{c}"])
        if r["n"] and r[f"m_{best}"] >= 0.9 * r["n"]:
            pairs[r["key"]] = best
    keys = sorted((r["key"] for r in stats if r["key"] not in pairs and r["nd"] <= PROFILE_MAX_VALUES),
                  key=lambda k: next(r["nd"] for r in stats if r["key"] == k))
    while keys:
        combos = conn.execute(f"""WITH s AS ({sample})
                                  SELECT count(DISTINCT (SELECT jsonb_object_agg(k, s.a -> k) FROM unnest(%(keys)s::text[]) k
                                                         WHERE s.a ? k)) AS n FROM s""", {"ds": ds_id, "keys": keys}).fetchone()["n"]
        if combos <= PROFILE_MAX_COMBOS:
            break
        keys.pop()                                   # drop the attribute with the most values
    plan = {"keys": keys, "pairs": pairs}
    conn.execute("UPDATE dataset SET metadata = coalesce(metadata, '{}') || jsonb_build_object('attr_plan', %s::jsonb) "
                 "WHERE id = %s", (json.dumps(plan), ds_id))
    return plan


def status_list() -> list[dict]:
    rows = db.fetch_all(
        """SELECT sp.state_unit_id AS id, sp.name, sp.status, sp.pack_built_at, sp.pack_bytes, sp.est_db_mb,
                  sp.loaded_at, sp.last_used, sp.progress, sp.error,
                  (sp.manifest IS NOT NULL) AS has_pack,
                  (SELECT count(*) FROM waterbody w JOIN dataset d ON d.id = w.dataset_id
                    WHERE d.state_unit_id = sp.state_unit_id) AS waterbodies_in_db,
                  coalesce((sp.manifest -> 'counts' ->> 'waterbody')::bigint, 0) AS waterbodies_in_pack,
                  ARRAY(SELECT d.name FROM dataset d WHERE d.state_unit_id = sp.state_unit_id
                        AND d.status <> 'deleted' ORDER BY d.id) AS datasets
           FROM state_pack sp ORDER BY sp.name""")
    size = db.fetch_one("SELECT pg_database_size(current_database()) / 1e6::float8 AS mb")["mb"]
    budget = float(db.fetch_one("SELECT coalesce(jj_setting('db_budget_mb'), '430') AS v")["v"])
    return {"states": rows, "db_mb": round(float(size), 1), "budget_mb": budget}


def touch(sid: int) -> None:
    db.execute("UPDATE state_pack SET last_used = now() WHERE state_unit_id = %s AND last_used < now() - interval '1 minute'",
               (sid,))


def _try_lock(conn) -> bool:
    return conn.execute("SELECT pg_try_advisory_xact_lock(%s) AS ok", (LOCK_KEY,)).fetchone()["ok"]


# ---------------------------------------------------------------------------
# build: export one part per call
# ---------------------------------------------------------------------------
def build_step(sid: int) -> dict:
    s = get_settings()
    old_files: list[str] = []
    with db.long_transaction(55_000) as conn:
        if not _try_lock(conn):
            return {"busy": True, "message": "Another state is being loaded or packed; try again in a moment."}
        sp = conn.execute("SELECT * FROM state_pack WHERE state_unit_id = %s FOR UPDATE", (sid,)).fetchone()
        if not sp:
            raise LookupError("Unknown state")
        if sp["status"] != "loaded":
            raise ValueError(f"{sp['name']} is not loaded: a pack can only be built from loaded data")
        ex = _excluded(conn)
        ds = _datasets(conn, sid, ex)
        prog = sp["progress"] or {}
        if prog.get("op") != "build":        # start
            prog = {"op": "build", "table": ORDER[0], "after": 0, "parts": [], "stamp":
                    dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%S"),
                    "plans": {str(d): _attr_plan(conn, d) for d in ds["waterbody"]}}
        params = {"wb": ds["waterbody"], "adm": ds["admin"], "lay": ds["layer"], "sid": sid,
                  "plans": json.dumps(prog.get("plans") or {}),
                  "simp": float(_setting(conn, "pack_simplify_m", "0")),
                  "simp_layer": float(_setting(conn, "pack_simplify_layer_m", "0"))}
        entry = prog["table"]
        result = _build_part(conn, s, sid, prog, entry, params)
        if result is None:                     # this table is done: next table, or finish
            i = ORDER.index(entry) + 1
            if i < len(ORDER):
                prog["table"], prog["after"] = ORDER[i], 0
                result = {"done": False, "message": f"Packing {ORDER[i].replace('_', ' ').replace('@', ': ')} …",
                          "parts": len(prog["parts"])}
            else:
                result, old_files = _finish_build(conn, sp, prog, ds)
        if not result.get("done"):
            conn.execute("UPDATE state_pack SET progress = %s WHERE state_unit_id = %s", (json.dumps(prog), sid))
    # the new pack is committed: only now free the previous one, so a failed build leaves it usable
    if old_files:
        try:
            storage().delete(old_files)
        except Exception:                     # storage clean-up must never fail a build
            pass
    return result


def _build_part(conn, s, sid: int, prog: dict, entry: str, params: dict) -> dict | None:
    """Export the next part of `entry` into storage; None when the table has nothing left."""
    table = _table(entry)
    alias, frm, where = SOURCES[entry]
    key = _key_col(entry, alias)
    cols = _columns(conn, table)
    ids = [r["k"] for r in conn.execute(
        f"SELECT DISTINCT {key} AS k FROM {frm} WHERE {where} AND {key} > %(after)s ORDER BY 1 LIMIT %(lim)s",
        {**params, "after": prog["after"], "lim": s.pack_part_rows}).fetchall()]
    if not ids:
        return None
    src, expr = frm, {}
    if table == "layer_feature":
        src, expr = frm + LF_LATERAL, LF_EXPR
    if table == "waterbody":
        # one pass over the rows: everything goes into a scratch table, the rest is read from there
        sel = ", ".join(f"{expr_} AS {c}" for c, expr_ in
                        ((c, WB_EXPR.get(c, f"{alias}.{c}")) for c in cols))
        conn.execute(f"""CREATE TEMP TABLE _jj_part ON COMMIT DROP AS
                         SELECT {sel}, {key} AS _k, e.attrs AS _p_attrs, e.cols AS _p_cols, f.full AS _full, chk.ok AS _ok
                         FROM {frm + WB_LATERAL} WHERE {where} AND {key} = ANY(%(ids)s)""", {**params, "ids": ids})
        # the profiles these rows use; named by their content, so one already stored is the same profile, and if it
        # ever were not, those rows are exported in full form
        conn.execute("""INSERT INTO attr_profile (dataset_id, id, attrs, cols)
                        SELECT DISTINCT ON (dataset_id, attr_profile) dataset_id, attr_profile, _p_attrs, _p_cols
                        FROM _jj_part WHERE _ok ON CONFLICT (dataset_id, id) DO NOTHING""")
        conn.execute("""UPDATE _jj_part p SET _ok = false FROM attr_profile a
                        WHERE p._ok AND a.dataset_id = p.dataset_id AND a.id = p.attr_profile
                          AND (a.attrs, a.cols) IS DISTINCT FROM (p._p_attrs, p._p_cols)""")
        conn.execute("""UPDATE _jj_part SET attr_profile = NULL, original_attributes = _full WHERE NOT _ok""")
        out = ", ".join(cols)
        buf = io.BytesIO()
        with conn.cursor().copy(f"COPY (SELECT {out} FROM _jj_part ORDER BY _k) TO STDOUT (FORMAT csv)") as cp:
            for chunk in cp:
                buf.write(chunk)
        m = conn.execute(f"""SELECT count(*) AS n, coalesce(sum(pg_column_size(ROW({out}))), 0) AS b,
                                    count(*) FILTER (WHERE NOT _ok) AS full_form FROM _jj_part""").fetchone()
        conn.execute("DROP TABLE _jj_part")
    else:
        sel = ", ".join(expr.get(c, f"{alias}.{c}") for c in cols)
        buf = io.BytesIO()
        with conn.cursor().copy(f"COPY (SELECT {sel} FROM {src} WHERE {where} AND {key} = ANY(%(ids)s) "
                                f"ORDER BY {key}) TO STDOUT (FORMAT csv)", {**params, "ids": ids}) as cp:
            for chunk in cp:
                buf.write(chunk)
        m = conn.execute(f"""SELECT count(*) AS n, coalesce(sum(pg_column_size(ROW({sel}))), 0) AS b, 0 AS full_form
                             FROM {src} WHERE {where} AND {key} = ANY(%(ids)s)""", {**params, "ids": ids}).fetchone()
    data = gzip.compress(buf.getvalue(), compresslevel=6)
    path = f"{sid}/{prog['stamp']}/{entry.replace('@', '-')}-{len(prog['parts']):04d}.csv.gz"
    storage().put(path, data)
    prog["parts"].append({"table": table, "file": path, "rows": m["n"], "bytes": len(data), "columns": cols,
                          "row_bytes": int(m["b"]), "full_form": m["full_form"]})
    prog["after"] = ids[-1]
    done_rows = sum(p["rows"] for p in prog["parts"])
    return {"done": False, "message": f"Packing {entry.replace('_', ' ').replace('@', ': ')} … {done_rows:,} rows",
            "parts": len(prog["parts"])}


def _finish_build(conn, sp: dict, prog: dict, ds: dict) -> tuple[dict, list[str]]:
    counts: dict[str, int] = {}
    for p in prog["parts"]:
        counts[p["table"]] = counts.get(p["table"], 0) + p["rows"]
    # space the state takes when loaded: the exported rows as stored, plus their indexes (the first real load
    # measures it and replaces this estimate)
    est = sum(p.get("row_bytes", 0) * HEAP_OVERHEAD + p["rows"] * INDEX_BYTES.get(p["table"], 100)
              for p in prog["parts"]) / 1e6
    if sp["est_db_mb"] and (sp["manifest"] or {}).get("measured") and (sp["manifest"] or {}).get("version") == VERSION:
        est = max(est, float(sp["est_db_mb"]))
    datasets = conn.execute(
        """SELECT id, name, category, admin_level, source, source_agency, source_date, source_url, license, description,
                  file_name, file_format, original_crs, geometry_types, fields, field_mapping, style, metadata
           FROM dataset WHERE id = ANY(%s)""", (ds["waterbody"] + ds["admin"] + ds["layer"],)).fetchall()
    manifest = {"format": FORMAT, "version": VERSION, "state": sp["name"], "state_unit_id": sp["state_unit_id"],
                "built_at": dt.datetime.now(dt.timezone.utc).isoformat(), "parts": prog["parts"], "counts": counts,
                "datasets": datasets, "est_db_mb": round(est, 1)}
    body = json.dumps(manifest, default=str).encode()
    storage().put(f"{sp['state_unit_id']}/{prog['stamp']}/manifest.json", body)
    old = sp["manifest"] or {}
    old_files: list[str] = []
    if old.get("parts"):                      # the previous pack is replaced: freed once this one is committed
        old_files = [p["file"] for p in old["parts"]]
        old_files.append(old_files[0].rsplit("/", 1)[0] + "/manifest.json")
    conn.execute(
        """UPDATE state_pack SET manifest = %s, pack_built_at = now(), est_db_mb = %s, progress = '{}', error = NULL,
                  pack_bytes = %s WHERE state_unit_id = %s""",
        (json.dumps({**manifest, "datasets": [d["id"] for d in datasets]}, default=str), est,
         sum(p["bytes"] for p in prog["parts"]) + len(body), sp["state_unit_id"]))
    full_form = sum(p.get("full_form", 0) for p in prog["parts"])
    return ({"done": True, "message": f"Pack ready: {sum(counts.values()):,} rows in {len(prog['parts'])} parts "
                                      f"({sum(p['bytes'] for p in prog['parts']) / 1e6:,.1f} MB compressed, "
                                      f"about {est:,.0f} MB when loaded)"
                                      + (f"; {full_form:,} water bodies kept in full form" if full_form else ""),
             "counts": counts, "est_db_mb": round(est, 1), "full_form": full_form}, old_files)


# ---------------------------------------------------------------------------
# unload: delete in small steps
# ---------------------------------------------------------------------------
UNLOAD_STEP = 20_000


def _unload_step(conn, sid: int) -> tuple[bool, str]:
    ex = _excluded(conn)
    ds = _datasets(conn, sid, ex)
    # hide the state's data immediately (analysis ignores inactive datasets)
    conn.execute("UPDATE dataset SET is_active = false WHERE id = ANY(%s) AND category <> 'admin'",
                 (ds["waterbody"] + ds["layer"],))
    n = conn.execute(
        f"""DELETE FROM waterbody WHERE id IN (
                SELECT w.id FROM waterbody w WHERE w.dataset_id = ANY(%s) AND NOT {PINNED} LIMIT {UNLOAD_STEP})""",
        (ds["waterbody"],)).rowcount
    if n:
        return False, f"Removing water bodies … {n:,}"
    n = conn.execute(f"""DELETE FROM layer_feature WHERE id IN (
                             SELECT id FROM layer_feature WHERE dataset_id = ANY(%s) LIMIT {UNLOAD_STEP * 2})""",
                     (ds["layer"],)).rowcount
    if n:
        return False, f"Removing reference layers … {n:,}"
    # admin units still used by pinned water bodies or cluster plans stay
    n = conn.execute(
        f"""DELETE FROM admin_unit WHERE id IN (
                SELECT u.id FROM admin_unit u WHERE u.dataset_id = ANY(%s) AND u.level <> 'state'
                AND NOT EXISTS (SELECT 1 FROM waterbody w WHERE u.id IN (w.calc_district_id, w.calc_block_id,
                                                                  w.calc_panchayat_id, w.calc_village_id))
                AND NOT EXISTS (SELECT 1 FROM plan_cluster c WHERE u.id IN (c.district_id, c.block_id))
                AND NOT EXISTS (SELECT 1 FROM admin_unit ch WHERE ch.parent_id = u.id)
                LIMIT {UNLOAD_STEP})""", (ds["admin"],)).rowcount
    if n:
        return False, f"Removing boundaries … {n:,}"
    return True, "unloaded"


# ---------------------------------------------------------------------------
# load: evict least-recently-used states if needed, then copy parts back
# ---------------------------------------------------------------------------
def _load_part(conn, part: dict) -> int:
    table, cols = part["table"], part["columns"]
    types = {r["attname"]: r["t"] for r in conn.execute(
        """SELECT attname, format_type(atttypid, atttypmod) AS t FROM pg_attribute
           WHERE attrelid = %s::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = ''""",
        (table,)).fetchall()}
    use = [c for c in cols if c in types]
    data = gzip.decompress(storage().get(part["file"]))
    # the pack's own columns: one the table no longer has (a pack built before a column was dropped, e.g.
    # rep_point_3857) is read as text and left out; one the pack lacks takes its default
    conn.execute("CREATE TEMP TABLE _jj_pack (" + ", ".join(f'"{c}" {types.get(c, "text")}' for c in cols)
                 + ") ON COMMIT DROP")
    with conn.cursor().copy(f"COPY _jj_pack ({', '.join(cols)}) FROM STDIN (FORMAT csv)") as cp:
        cp.write(data)
    # packs are built with every state loaded: a few ponds near a border lie in the neighbouring state, or share
    # their area with its boundaries. When that state is not in this database (not loaded, or on another site),
    # those links are left out instead of refusing the whole state: the pond counts as outside mapped areas
    if table == "waterbody":
        for col in ADMIN_REFS:
            if col in cols:
                conn.execute(f'UPDATE _jj_pack p SET "{col}" = NULL WHERE p."{col}" IS NOT NULL '
                             f'AND NOT EXISTS (SELECT 1 FROM admin_unit u WHERE u.id = p."{col}")')
        if "calc_state_id" in cols and "admin_assign_method" in cols:
            conn.execute("UPDATE _jj_pack SET admin_assign_method = 'none' WHERE calc_state_id IS NULL")
    elif table == "waterbody_admin_split":
        conn.execute("DELETE FROM _jj_pack p WHERE NOT EXISTS (SELECT 1 FROM admin_unit u WHERE u.id = p.admin_unit_id)")
    if table == "attr_profile":
        # profiles are named by their content: the same id must mean the same profile
        bad = conn.execute("""SELECT count(*) AS n FROM _jj_pack p JOIN attr_profile a USING (dataset_id, id)
                              WHERE (a.attrs, a.cols) IS DISTINCT FROM (p.attrs, p.cols)""").fetchone()["n"]
        if bad:
            raise ValueError(f"{bad} attribute profiles in the pack differ from the database's: not loaded")
    # (layer_feature's geom_m trigger keeps the geom_m supplied by the pack)
    n = conn.execute(f"INSERT INTO {table} ({', '.join(use)}) SELECT {', '.join(use)} FROM _jj_pack "
                     f"{CONFLICT[table]}").rowcount
    conn.execute("DROP TABLE _jj_pack")
    return n


PACK_TABLES = ("waterbody", "admin_unit", "layer_feature", "waterbody_admin_split", "attr_profile")
ADMIN_REFS = ("calc_state_id", "calc_district_id", "calc_block_id", "calc_panchayat_id", "calc_village_id")
DEAD_ROWS_VACUUM = 10_000    # vacuum before loading when this many deleted rows still take up space
REINDEX_TABLES = ("waterbody", "admin_unit", "layer_feature", "waterbody_admin_split")


def _state_mb(conn, sid: int) -> float:
    """Space state `sid` takes while loaded: its rows as stored plus their index entries."""
    ds = _datasets(conn, sid, _excluded(conn))
    params = {"wb": ds["waterbody"], "adm": ds["admin"], "lay": ds["layer"]}
    total = 0.0
    for entry in ORDER:
        alias, frm, where = SOURCES[entry]
        r = conn.execute(f"SELECT count(*) AS n, coalesce(sum(pg_column_size({alias}.*)), 0) AS b FROM {frm} WHERE {where}",
                         params).fetchone()
        total += float(r["b"]) * HEAP_OVERHEAD + r["n"] * INDEX_BYTES.get(_table(entry), 100)
    return total / 1e6


def _reusable_mb(conn) -> float:
    """Space inside the files of the pack tables that new rows can reuse: rows removed by unloading a state
    (once vacuumed) leave space that PostgreSQL keeps in the files. Supabase counts the files, so loading a
    state into that space costs nothing. An estimate, kept on the low side."""
    free = 0.0
    for t in PACK_TABLES:
        r = conn.execute(f"""SELECT pg_relation_size('{t}') AS heap, pg_indexes_size('{t}') AS idx,
                                    (SELECT count(*) FROM {t}) AS n,
                                    (SELECT coalesce(sum(pg_column_size(x.*)), 0) FROM {t} x) AS b,
                                    coalesce((SELECT n_dead_tup FROM pg_stat_user_tables WHERE relid = '{t}'::regclass), 0)
                                        AS dead""").fetchone()
        live = float(r["b"]) * HEAP_OVERHEAD
        dead = float(r["dead"]) * (float(r["b"]) / r["n"] if r["n"] else 0)
        free += max(0.0, r["heap"] - live - dead) + max(0.0, r["idx"] - r["n"] * INDEX_BYTES.get(t, 100) * 1.3)
    return free / 1e6


def _vacuum() -> None:
    """Make the space of unloaded rows reusable now (autovacuum would get to it only after the next state had
    already grown the files). Runs outside any transaction; a failure only costs space."""
    t0 = time.time()
    try:
        with db.connection() as conn:
            conn.autocommit = True
            try:
                for t in PACK_TABLES:          # largest first; stop starting new ones well inside a 60 s request
                    if time.time() - t0 > 30:
                        break
                    conn.execute(f"VACUUM (ANALYZE) {t}")
            finally:
                conn.autocommit = False
    except Exception:
        pass


def _bump_sequence(conn, seq: str, table: str) -> None:
    """Move a sequence up to the table's largest id, never down: an id handed out before must not come back,
    or a later pack holding that id would lose its row (loading never overwrites)."""
    conn.execute(f"SELECT setval('{seq}', greatest((SELECT max(id) FROM {table}), "
                 f"(SELECT last_value FROM {seq}), 1))")


def _restore_datasets(conn, manifest: dict) -> None:
    """A pack can be loaded into a database that has never seen the state (e.g. online)."""
    for d in manifest.get("datasets", []):
        if not isinstance(d, dict):
            continue
        conn.execute(
            """INSERT INTO dataset (id, name, category, admin_level, source, source_agency, source_date, source_url,
                   license, description, file_name, file_format, original_crs, geometry_types, fields, field_mapping,
                   style, metadata, status, is_active, state_unit_id)
               VALUES (%(id)s, %(name)s, %(category)s, %(admin_level)s, %(source)s, %(source_agency)s, %(source_date)s,
                   %(source_url)s, %(license)s, %(description)s, %(file_name)s, %(file_format)s, %(original_crs)s,
                   %(geometry_types)s, %(fields)s, %(field_mapping)s, %(style)s, %(metadata)s, 'processed', false, %(sid)s)
               ON CONFLICT (id) DO NOTHING""",
            {**d, "fields": json.dumps(d.get("fields") or []), "field_mapping": json.dumps(d.get("field_mapping") or {}),
             "style": json.dumps(d.get("style") or {}), "metadata": json.dumps(d.get("metadata") or {}),
             "sid": manifest["state_unit_id"]})
    _bump_sequence(conn, "dataset_id_seq", "dataset")


class InUse(ValueError):
    """Not enough space, and only states used in the last minutes could make room (load again with force)."""


def load_step(sid: int, force: bool = False) -> dict:
    """Advance loading of state `sid` by one small step. Call repeatedly until done. `force`: a state used in the
    last 10 minutes may be unloaded to make room (asked of the person loading; its field work always stays)."""
    with db.long_transaction(55_000) as conn:
        result, evicted = _load_step(conn, sid, force)
    if evicted:
        _vacuum()
    return result


def _load_step(conn, sid: int, force: bool = False) -> tuple[dict, bool]:
    if not _try_lock(conn):
        return {"busy": True, "message": "Another state is being loaded; waiting …"}, False
    sp = conn.execute("SELECT * FROM state_pack WHERE state_unit_id = %s FOR UPDATE", (sid,)).fetchone()
    if not sp:
        raise LookupError("Unknown state")
    if sp["status"] == "loaded":
        conn.execute("UPDATE state_pack SET last_used = now() WHERE state_unit_id = %s", (sid,))
        return {"done": True, "message": f"{sp['name']} is loaded"}, False
    if not sp["manifest"]:
        raise ValueError(f"No pack has been built for {sp['name']} yet (Admin → State data → Build pack)")
    manifest = sp["manifest"]
    prog = sp["progress"] if (sp["progress"] or {}).get("op") == "load" else {"op": "load", "part": 0, "evicting": None}

    # 1. make room: unload least-recently-used loaded states (never one used in the last 10 minutes). What counts
    #    is how large the files will be: they grow only by what does not fit into space freed by earlier unloads.
    if prog["part"] == 0:
        budget = float(_setting(conn, "db_budget_mb", "430"))
        size = conn.execute("SELECT pg_database_size(current_database()) / 1e6::float8 AS mb").fetchone()["mb"]
        need = float(sp["est_db_mb"] or 0)
        grows = need if size + need <= budget else max(0.0, need - 0.9 * _reusable_mb(conn))
        if prog.get("evicting") or size + grows > budget:
            victim = prog.get("evicting") or (conn.execute(
                """SELECT state_unit_id FROM state_pack WHERE status IN ('loaded', 'unloading')
                   AND state_unit_id <> %s AND (%s OR last_used < now() - interval '10 minutes')
                   ORDER BY last_used LIMIT 1""", (sid, force)).fetchone() or {}).get("state_unit_id")
            if victim:
                vname = conn.execute("SELECT name, manifest IS NOT NULL AS packed FROM state_pack WHERE state_unit_id = %s",
                                     (victim,)).fetchone()
                if not vname["packed"]:
                    raise ValueError(f"Not enough space, and {vname['name']} has no pack yet, so it can't be "
                                     "unloaded safely. Build its pack first (Admin → State data).")
                conn.execute("UPDATE state_pack SET status = 'unloading' WHERE state_unit_id = %s", (victim,))
                done, msg = _unload_step(conn, victim)
                if done:
                    conn.execute("UPDATE state_pack SET status = 'unloaded', loaded_at = NULL WHERE state_unit_id = %s",
                                 (victim,))
                    prog["evicting"] = None
                else:
                    prog["evicting"] = victim
                conn.execute("UPDATE state_pack SET progress = %s, status = 'loading' WHERE state_unit_id = %s",
                             (json.dumps(prog), sid))
                return {"done": False, "message": f"Making room: unloading {vname['name']} — {msg}", "pct": 2}, done
            if size + grows > budget * 1.12:
                recent = [r["name"] for r in conn.execute(
                    """SELECT name FROM state_pack WHERE status = 'loaded' AND state_unit_id <> %s
                       ORDER BY last_used""", (sid,)).fetchall()]
                if recent and not force:
                    raise InUse(f"Not enough space for {sp['name']} (about {need:,.0f} MB) while {', '.join(recent)} "
                                f"{'is' if len(recent) == 1 else 'are'} loaded and used in the last 10 minutes. "
                                f"Unload {'it' if len(recent) == 1 else 'them'} to make room? Surveys, assignments and "
                                "plans stay; whoever is working there loads it again.")
                raise ValueError(f"Not enough space for {sp['name']} (~{need:,.0f} MB; database {size:,.0f} of "
                                 f"{budget:,.0f} MB). Try again later.")
        # rows deleted earlier (an unload that stopped half way, an upload replaced) take up space until vacuumed;
        # loaded into before that, the files would grow by the whole state instead of reusing it
        dead = conn.execute("SELECT coalesce(sum(n_dead_tup), 0) AS n FROM pg_stat_user_tables WHERE relname = ANY(%s)",
                            (list(PACK_TABLES),)).fetchone()["n"]
        if dead > DEAD_ROWS_VACUUM and not prog.get("vacuumed"):
            prog["vacuumed"] = True
            conn.execute("UPDATE state_pack SET progress = %s, status = 'loading' WHERE state_unit_id = %s",
                         (json.dumps(prog), sid))
            return {"done": False, "message": "Making room: tidying up deleted rows …", "pct": 3}, True
        _restore_datasets(conn, manifest)
        conn.execute("UPDATE state_pack SET status = 'loading' WHERE state_unit_id = %s", (sid,))

    # 2. copy one part
    parts = manifest["parts"]
    if prog["part"] < len(parts):
        part = parts[prog["part"]]
        _load_part(conn, part)
        prog["part"] += 1
        conn.execute("UPDATE state_pack SET progress = %s WHERE state_unit_id = %s", (json.dumps(prog), sid))
        return {"done": False, "pct": round(5 + 90 * prog["part"] / len(parts)),
                "message": f"Loading {sp['name']}: {part['table'].replace('_', ' ')} "
                           f"({prog['part']} of {len(parts)} parts)"}, False

    # 3. indexes filled row by row come out about a quarter larger than freshly built ones (Bihar's water bodies:
    #    63 MB instead of 49 MB): rebuild them, one index per step (a step stays short however many states are loaded)
    if "reindex" not in prog:
        prog["reindex"] = [r["i"] for r in conn.execute(
            """SELECT indexrelid::regclass::text AS i FROM pg_index WHERE indrelid = ANY(%s::regclass[])
               ORDER BY indrelid::regclass::text, indexrelid::regclass::text""", (list(REINDEX_TABLES),)).fetchall()]
    if prog["reindex"]:
        i = prog["reindex"].pop(0)
        conn.execute(f"REINDEX INDEX {i}")
        conn.execute("UPDATE state_pack SET progress = %s WHERE state_unit_id = %s", (json.dumps(prog), sid))
        return {"done": False, "pct": 99, "message": f"Loading {sp['name']}: compacting indexes ({i})"}, False

    # 4. finish
    for t, seq in (("waterbody", "waterbody_id_seq"), ("admin_unit", "admin_unit_id_seq"),
                   ("layer_feature", "layer_feature_id_seq")):
        _bump_sequence(conn, seq, t)
    ids = manifest.get("datasets") or []
    ids = [d["id"] if isinstance(d, dict) else d for d in ids]
    conn.execute("UPDATE dataset SET is_active = true WHERE id = ANY(%s)", (ids,))
    conn.execute("""UPDATE dataset d SET feature_count = (SELECT count(*) FROM waterbody w WHERE w.dataset_id = d.id)
                    WHERE id = ANY(%s) AND category = 'waterbody'""", (ids,))
    conn.execute("SELECT jj_refresh_grid()")
    conn.execute("ANALYZE waterbody")
    # measured from the rows themselves: the database's growth says nothing when the rows filled freed space
    mb = _state_mb(conn, sid)
    conn.execute("""UPDATE state_pack SET status = 'loaded', loaded_at = now(), last_used = now(), progress = '{}',
                    error = NULL, est_db_mb = %s, manifest = manifest || '{"measured": true}'
                    WHERE state_unit_id = %s""", (mb, sid))
    return {"done": True, "pct": 100, "message": f"{sp['name']} loaded (about {mb:,.0f} MB)"}, False


def unload_step(sid: int) -> dict:
    with db.long_transaction(55_000) as conn:
        result = _unload(conn, sid)
    if result.get("done") and result.get("removed"):
        _vacuum()
    return result


def _unload(conn, sid: int) -> dict:
    if not _try_lock(conn):
        return {"busy": True, "message": "Busy; try again in a moment."}
    sp = conn.execute("SELECT * FROM state_pack WHERE state_unit_id = %s FOR UPDATE", (sid,)).fetchone()
    if not sp:
        raise LookupError("Unknown state")
    if sp["status"] == "unloaded":
        return {"done": True, "message": f"{sp['name']} is not loaded"}
    if not sp["manifest"]:
        raise ValueError(f"Build a pack for {sp['name']} before unloading it, or its data would be lost")
    conn.execute("UPDATE state_pack SET status = 'unloading' WHERE state_unit_id = %s", (sid,))
    done, msg = _unload_step(conn, sid)
    if not done:
        return {"done": False, "message": msg}
    conn.execute("SELECT jj_refresh_grid()")
    conn.execute("UPDATE state_pack SET status = 'unloaded', loaded_at = NULL, progress = '{}' WHERE state_unit_id = %s",
                 (sid,))
    pinned = conn.execute(
        """SELECT count(*) AS n FROM waterbody w JOIN dataset d ON d.id = w.dataset_id
           WHERE d.state_unit_id = %s""", (sid,)).fetchone()["n"]
    return {"done": True, "removed": True, "message": f"{sp['name']} unloaded"
            + (f" ({pinned:,} water bodies with field work kept)" if pinned else "")}
