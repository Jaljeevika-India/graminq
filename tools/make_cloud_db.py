"""Build a COMPACT copy of the database for a free online plan (Supabase free: 500 MB),
check its size, and optionally push it online.

    python tools/make_cloud_db.py                          # build + measure (local database jaljeevika_cloud)
    python tools/make_cloud_db.py --push-env .env.cloud    # ... then load it into the online database

What is left out, and why the app still works:

* Road and stream NETWORKS (the biggest tables). Every water body keeps its
  road / river / canal distance, calculated here from the full network, and the
  copy is marked ``frozen_distances = road`` so a recompute online keeps them.
  The map draws roads, rivers, canals and streams for all of India from free
  OpenStreetMap vector tiles, so nothing is missing on screen.
* Anything not yet compacted is compacted (outlines within compact_tolerance_m,
  dataset-wide constant attributes stored once), exactly as new uploads are.

Rivers, canals and dams (small) are kept, so river / canal distances can be
recomputed online when new water bodies are uploaded.

--push-env reads MIGRATE_DATABASE_URL (the Supabase *session pooler*, port 5432)
from the given file; it creates the schema with backend/migrate.py, then loads
the data. The target database must be empty or a previous copy of this app.
"""
from __future__ import annotations

import argparse
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

import psycopg
from psycopg.rows import dict_row

from common import database_url

ROOT = Path(__file__).resolve().parents[1]
PG_BIN = Path(os.environ.get("PG_BIN", r"D:\Jaljeevika\pgsql\bin"))
DROP_CATEGORIES = ("road", "stream")
FREE_LIMIT_MB = 500


def pg(tool: str) -> str:
    exe = PG_BIN / (tool + (".exe" if os.name == "nt" else ""))
    return str(exe) if exe.exists() else tool


def with_db(url: str, name: str) -> str:
    u = urlsplit(url)
    return urlunsplit((u.scheme, u.netloc, "/" + name, u.query, u.fragment))


def read_env(path: Path, key: str) -> str:
    for line in path.read_text(encoding="utf8").splitlines():
        line = line.strip()
        if line.startswith(key + "="):
            return line.split("=", 1)[1].strip().strip('"').strip("'")
    raise SystemExit(f"{key} not found in {path}")


def run(cmd: list[str]) -> None:
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        sys.stderr.write(r.stderr[-3000:])
        raise SystemExit(f"{Path(cmd[0]).name} failed (exit {r.returncode})")


def sizes(conn) -> tuple[float, list[dict]]:
    total = conn.execute("SELECT pg_database_size(current_database()) / 1e6 AS mb").fetchone()["mb"]
    rows = conn.execute(
        """SELECT c.relname AS table, round(pg_total_relation_size(c.oid) / 1e6, 1)::float8 AS mb
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 8""").fetchall()
    return total, rows


def build(src_url: str, target: str) -> None:
    t0 = time.time()
    admin = psycopg.connect(with_db(src_url, "postgres"), autocommit=True)
    admin.execute(f'DROP DATABASE IF EXISTS "{target}" WITH (FORCE)')
    admin.execute(f'CREATE DATABASE "{target}"')
    admin.close()
    dst_url = with_db(src_url, target)

    # 1. everything except the layer features (copied selectively below)
    with tempfile.TemporaryDirectory() as tmp:
        dump = str(Path(tmp) / "src.dump")
        print("- copying schema and data (without the road / stream networks) ...", flush=True)
        run([pg("pg_dump"), "--dbname", src_url, "-Fc", "--no-owner", "--no-privileges",
             "--exclude-table-data=layer_feature", "-f", dump])
        run([pg("pg_restore"), "--dbname", dst_url, "--no-owner", "--no-privileges", dump])

    src = psycopg.connect(src_url, row_factory=dict_row)
    dst = psycopg.connect(dst_url, row_factory=dict_row, autocommit=True)
    dst.execute("SET statement_timeout = 0")

    # 2. small reference layers (rivers, canals, dams, …) - not roads / streams
    cols = "id, dataset_id, category, source_id, name, feature_class, original_attributes, geom, geom_m, geom_compacted"
    dst.execute("ALTER TABLE layer_feature DISABLE TRIGGER USER")   # geom_m is copied, not recomputed
    with src.cursor().copy(f"COPY (SELECT {cols} FROM layer_feature WHERE category <> ALL(%s)) TO STDOUT (FORMAT binary)",
                           (list(DROP_CATEGORIES),)) as out, \
         dst.cursor().copy(f"COPY layer_feature ({cols}) FROM STDIN (FORMAT binary)") as inp:
        for chunk in out:
            inp.write(chunk)
    dst.execute("ALTER TABLE layer_feature ENABLE TRIGGER USER")
    kept = dst.execute("SELECT category, count(*) AS n FROM layer_feature GROUP BY 1 ORDER BY 1").fetchall()
    print("- reference layers kept:", ", ".join(f"{r['category']} {r['n']:,}" for r in kept) or "none", flush=True)
    dst.execute("""UPDATE dataset SET metadata = metadata || jsonb_build_object('online_copy',
                       'features not included in the compact online copy; distances were computed from them')
                   WHERE category = ANY(%s) AND status <> 'deleted'""", (list(DROP_CATEGORIES),))

    # 3. keep the distances computed from the full networks
    dst.execute("""INSERT INTO app_setting (key, value, description) VALUES ('frozen_distances', %s,
                   'Compact online copy: these distances were computed from the full networks, which are not in this database. Recompute keeps them.')
                   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value""", (",".join(c for c in DROP_CATEGORIES if c == "road"),))

    # 4. compact what is left (no-op for data already compacted on upload)
    for ds in dst.execute("SELECT id, name FROM dataset WHERE status <> 'deleted' AND category <> 'admin'").fetchall():
        r = dst.execute("SELECT jj_compact_dataset(%s) AS r", (ds["id"],)).fetchone()["r"]
        if r.get("geometries_compacted"):
            print(f"- {ds['name']}: {r['geometries_compacted']:,} outlines compacted", flush=True)

    # 5. compact
    print("- compacting (VACUUM FULL) ...", flush=True)
    dst.execute("VACUUM (FULL, ANALYZE)")
    total, top = sizes(dst)
    print(f"\nCompact copy '{target}': {total:,.0f} MB  (free limit {FREE_LIMIT_MB} MB)  built in {time.time() - t0:,.0f} s")
    for r in top:
        print(f"    {r['table']:28s} {r['mb']:8.1f} MB")
    if total > FREE_LIMIT_MB * 0.9:
        print("  WARNING: close to or above the free limit.")


def push(local_url: str, remote_url: str) -> None:
    """Create the schema online, then copy every table (COPY, table by table). Foreign keys are dropped during
    the copy and re-created afterwards (some tables reference each other), so row order never matters."""
    print("- creating the schema online (backend/migrate.py) ...", flush=True)
    subprocess.run([sys.executable, str(ROOT / "backend" / "migrate.py"), "--database-url", remote_url], check=True)
    src = psycopg.connect(local_url, row_factory=dict_row)
    # keepalives: the Supabase pooler dropped the idle connection while the local side was still copying, and the
    # next statement (re-creating the foreign keys) then waited forever on a dead socket
    dst = psycopg.connect(remote_url, row_factory=dict_row, autocommit=True, prepare_threshold=None,
                          keepalives=1, keepalives_idle=30, keepalives_interval=10, keepalives_count=3)
    dst.execute("SET statement_timeout = 0")
    skip = {"spatial_ref_sys", "schema_migration"}
    tables = [r["t"] for r in src.execute(
        "SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename").fetchall()
        if r["t"] not in skip]
    remote_tables = {r["t"] for r in dst.execute("SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public'")}
    missing = [t for t in tables if t not in remote_tables]
    if missing:
        raise SystemExit(f"Tables missing online after migration: {', '.join(missing)}")
    fks = dst.execute(
        """SELECT conrelid::regclass::text AS tbl, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
           WHERE contype = 'f' AND connamespace = 'public'::regnamespace""").fetchall()
    for fk in fks:
        dst.execute(f'ALTER TABLE {fk["tbl"]} DROP CONSTRAINT "{fk["conname"]}"')
    try:
        dst.execute("TRUNCATE " + ", ".join(tables) + " RESTART IDENTITY")
        for t in tables:
            cols = [r["attname"] for r in src.execute(
                """SELECT attname FROM pg_attribute WHERE attrelid = %s::regclass AND attnum > 0 AND NOT attisdropped
                   AND attgenerated = '' ORDER BY attnum""", (t,)).fetchall()]
            n = src.execute(f"SELECT count(*) AS n FROM {t}").fetchone()["n"]
            if not n:
                continue
            t0 = time.time()
            col_list = ", ".join(cols)
            with src.cursor().copy(f"COPY {t} ({col_list}) TO STDOUT (FORMAT binary)") as out,                  dst.cursor().copy(f"COPY {t} ({col_list}) FROM STDIN (FORMAT binary)") as inp:
                for chunk in out:
                    inp.write(chunk)
            print(f"    {t:26s} {n:>9,} rows  {time.time() - t0:6.0f} s", flush=True)
    finally:
        print("- re-creating links between tables ...", flush=True)
        for fk in fks:
            dst.execute(f'ALTER TABLE {fk["tbl"]} ADD CONSTRAINT "{fk["conname"]}" {fk["def"]}')
    for r in dst.execute(
            """SELECT s.relname AS seq, t.relname AS tbl, a.attname AS col FROM pg_class s
               JOIN pg_depend d ON d.objid = s.oid JOIN pg_class t ON t.oid = d.refobjid
               JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
               WHERE s.relkind = 'S' AND s.relnamespace = 'public'::regnamespace""").fetchall():
        dst.execute(f"SELECT setval('{r['seq']}', greatest((SELECT max({r['col']}) FROM {r['tbl']}), 1))")
    dst.execute("ANALYZE")
    n = dst.execute("SELECT (SELECT count(*) FROM waterbody) AS wb, (SELECT count(*) FROM admin_unit) AS admin, "
                    "pg_database_size(current_database()) / 1e6::float8 AS mb").fetchone()
    print(f"Online database ready: {n['wb']:,} water bodies, {n['admin']:,} admin units, {n['mb']:,.0f} MB used.")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--database-url", help="the full local database (default: DATABASE_URL from .env)")
    ap.add_argument("--target", default="jaljeevika_cloud", help="name of the local compact copy")
    ap.add_argument("--push-env", type=Path, help="file with MIGRATE_DATABASE_URL of the online database")
    ap.add_argument("--skip-build", action="store_true", help="push an existing compact copy")
    a = ap.parse_args()
    src = database_url(a.database_url)
    if not a.skip_build:
        build(src, a.target)
    if a.push_env:
        local = with_db(src, a.target)
        with psycopg.connect(local, row_factory=dict_row) as c:
            total, _ = sizes(c)
        if total > FREE_LIMIT_MB:
            raise SystemExit(f"The compact copy is {total:,.0f} MB, above the {FREE_LIMIT_MB} MB free limit: not pushed.")
        push(local, read_env(a.push_env, "MIGRATE_DATABASE_URL"))


if __name__ == "__main__":
    main()
