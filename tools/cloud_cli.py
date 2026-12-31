"""Command-line access to the ONLINE (Supabase) database and storage, using .env.cloud.

    cloud status                              connection, size, row counts
    cloud keys                                update password / secret key (hidden prompts)
    cloud tables                              tables with row counts and sizes

  CRUD on any table (rows as JSON; changes ask for confirmation, --yes to skip)
    cloud list   <table> [--where "col = 'x'"] [--limit 20] [--columns a,b]
    cloud get    <table> <id>
    cloud insert <table> '{"col": "value"}'
    cloud update <table> <id> '{"col": "new"}'
    cloud delete <table> <id>
    cloud query  "SELECT ..."                 read-only SQL (add --write to allow changes)

  App shortcuts
    cloud users                               list users
    cloud user-add  <email> "<full name>" <admin|analyst|field>     (password asked, hidden)
    cloud user-password <email>               set a new password (hidden)
    cloud user-disable  <email> | user-enable <email>
    cloud datasets                            datasets with status and counts
    cloud states                              state packs: loaded / available, sizes
    cloud state-load <name> | state-unload <name> | state-build <name>
    cloud state-push <name>                   send a state prepared on this computer (tools/add_state.py):
                                              its pack goes to storage, the state is listed online, unloaded

  Storage (bucket state-packs)
    cloud storage-ls [prefix] | storage-get <path> <file> | storage-put <file> <path> | storage-rm <path>

  Another site's database (one site per database: docs/DEPLOYMENT.md, "Several sites")
    cloud --env .env.neon migrate            create / update the app's tables there
    cloud --env .env.neon users-copy         copy the main site's logins (same emails and passwords)
    cloud --env .env.neon state-push <name>  list a state there; its pack stays in the main site's storage
    cloud --env .env.neon ids-from           rows made online there get their own numbers (1,000,000,000 in the
                                             first other database, 1,100,000,000 in the next, ...)
    cloud --env .env.neon join-main <url>    the main site answers for that database's states through <url>
                                             (its deployment); written to .env.cloud as REMOTE_SITES
  The settings file needs only DATABASE_URL (the pooled address the site uses); the direct address these
  commands use is worked out from it. Every site keeps its packs in the main site's storage (.env.cloud).

Windows: run  cloud.bat <command>  from the project folder.
"""
from __future__ import annotations

import argparse
import getpass
import json
import os
import sys
from pathlib import Path
from urllib.parse import quote

import psycopg
from psycopg import sql
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
MAIN_ENV = Path(os.environ.get("JJ_MAIN_ENV", ROOT / ".env.cloud"))  # the main site (and every site's packs)
ENV = Path(os.environ.get("JJ_CLOUD_ENV", MAIN_ENV))             # --env chooses another site's database
BLOCKED_TABLES = {"spatial_ref_sys", "schema_migration"}


# ---------------------------------------------------------------------------
def load_env() -> dict[str, str]:
    if not ENV.exists():
        raise SystemExit(f"{ENV} not found: run setup_cloud.bat first (or create it with a DATABASE_URL line).")
    return _read(ENV)


def _read(path: Path) -> dict[str, str]:
    vals = {}
    for ln in path.read_text(encoding="utf8").splitlines():
        s = ln.strip()
        if s and not s.startswith("#") and "=" in s:
            k, v = s.split("=", 1)
            vals[k.strip()] = v.strip().strip('"').strip("'")
    return vals


def save_env(updates: dict[str, str]) -> None:
    lines = ENV.read_text(encoding="utf8").splitlines()
    out, seen = [], set()
    for ln in lines:
        s = ln.strip()
        k = s.split("=", 1)[0].strip() if s and not s.startswith("#") and "=" in s else None
        if k in updates:
            out.append(f"{k}={updates[k]}")
            seen.add(k)
        else:
            out.append(ln)
    out += [f"{k}={v}" for k, v in updates.items() if k not in seen]
    ENV.write_text("\n".join(out) + "\n", encoding="utf8")


def direct_url(url: str) -> str:
    """The direct (session) address behind a pooled one: Supabase's transaction pooler (port 6543) -> its
    session port 5432 on the same host; Neon's pooler host (<endpoint>-pooler.<region>...) -> the endpoint."""
    from urllib.parse import urlsplit, urlunsplit
    u = urlsplit(url)
    host = u.hostname or ""
    if host.endswith("pooler.supabase.com") and u.port == 6543:
        return urlunsplit(u._replace(netloc=u.netloc.rsplit(":6543", 1)[0] + ":5432"))
    if host.endswith(".neon.tech") and "-pooler." in host:
        return urlunsplit(u._replace(netloc=u.netloc.replace("-pooler.", ".", 1)))
    return url


def connect(env: dict[str, str]) -> psycopg.Connection:
    url = env.get("MIGRATE_DATABASE_URL") or direct_url(env.get("DATABASE_URL", ""))
    if not url or "[YOUR-PASSWORD]" in url:
        raise SystemExit("The database password is not set yet: run  cloud keys  (or setup_cloud.bat).")
    try:
        c = psycopg.connect(url, row_factory=dict_row, autocommit=True, prepare_threshold=None, connect_timeout=20)
    except psycopg.OperationalError as e:
        raise SystemExit(f"Cannot connect: {str(e).split('DETAIL')[0].strip()[:200]}\n"
                         "Check the password with  cloud keys  and that the Supabase project is not paused.")
    c.execute("SET statement_timeout = '120s'")
    return c


def confirm(msg: str, yes: bool) -> None:
    if yes:
        return
    if input(f"{msg} [y/N] ").strip().lower() not in ("y", "yes"):
        raise SystemExit("Cancelled.")


def show(rows: list[dict], max_width: int = 60) -> None:
    if not rows:
        print("(no rows)")
        return
    cols = list(rows[0].keys())

    def cell(v) -> str:
        if isinstance(v, (dict, list)):
            v = json.dumps(v, ensure_ascii=False, default=str)
        s = "" if v is None else str(v)
        if isinstance(v, (bytes, memoryview)) or (isinstance(s, str) and len(s) > 400 and s[:2] in ("01", "00")):
            return "<geometry>"
        return s if len(s) <= max_width else s[:max_width - 1] + "…"
    table = [[cell(r[c]) for c in cols] for r in rows]
    w = [max(len(c), *(len(t[i]) for t in table)) for i, c in enumerate(cols)]
    print("  ".join(c.ljust(w[i]) for i, c in enumerate(cols)))
    print("  ".join("-" * w[i] for i in range(len(cols))))
    for t in table:
        print("  ".join(t[i].ljust(w[i]) for i in range(len(cols))))
    print(f"({len(rows)} row{'s' if len(rows) != 1 else ''})")


def columns(c, table: str) -> dict[str, dict]:
    rows = c.execute(
        """SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attgenerated <> '' AS generated
           FROM pg_attribute a WHERE a.attrelid = %s::regclass AND a.attnum > 0 AND NOT a.attisdropped
           ORDER BY a.attnum""", (table,)).fetchall()
    return {r["name"]: r for r in rows}


def check_table(c, table: str) -> dict[str, dict]:
    if table in BLOCKED_TABLES:
        raise SystemExit(f"{table} is managed by the system; not editable here.")
    ok = c.execute("SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = %s", (table,)).fetchone()
    if not ok:
        raise SystemExit(f"No table '{table}'. See  cloud tables")
    return columns(c, table)


def pk(c, table: str) -> str:
    r = c.execute(
        """SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
           WHERE i.indrelid = %s::regclass AND i.indisprimary""", (table,)).fetchall()
    if len(r) != 1:
        raise SystemExit(f"{table} has no single-column primary key; use  cloud query ... --write")
    return r[0]["attname"]


def select_list(cols: dict[str, dict], wanted: list[str] | None) -> sql.Composed:
    names = wanted or list(cols)
    parts = []
    for n in names:
        if n not in cols:
            raise SystemExit(f"Unknown column {n}")
        t = cols[n]["type"]
        ident = sql.Identifier(n)
        if t.startswith("geometry"):   # show geometry as type + size, not raw bytes
            parts.append(sql.SQL("GeometryType({0}) || ' (' || ST_NPoints({0}) || ' pts)' AS {0}").format(ident))
        else:
            parts.append(ident)
    return sql.SQL(", ").join(parts)


def parse_values(cols: dict[str, dict], text: str) -> dict:
    try:
        vals = json.loads(text)
    except json.JSONDecodeError as e:
        raise SystemExit(f"Values must be JSON, e.g. '{{\"name\": \"x\"}}' ({e})")
    if not isinstance(vals, dict) or not vals:
        raise SystemExit("Values must be a non-empty JSON object")
    for k in vals:
        if k not in cols:
            raise SystemExit(f"Unknown column {k}")
        if cols[k]["generated"]:
            raise SystemExit(f"{k} is calculated automatically")
    return {k: Jsonb(v) if isinstance(v, (dict, list)) and cols[k]["type"] in ("jsonb", "json") else v
            for k, v in vals.items()}


# ---------------------------------------------------------------------------
def cmd_status(c, a):
    v = c.execute("SELECT version() AS v, pg_size_pretty(pg_database_size(current_database())) AS size, "
                  "pg_database_size(current_database()) / 1e6::float8 AS mb").fetchone()
    print(f"Connected: {v['v'].split(',')[0]}")
    print(f"Database size: {v['size']} of 500 MB (free plan)")
    for t in ("waterbody", "admin_unit", "layer_feature", "dataset", "app_user", "survey", "cluster_plan", "state_pack"):
        try:
            n = c.execute(sql.SQL("SELECT count(*) AS n FROM {}").format(sql.Identifier(t))).fetchone()["n"]
            print(f"  {t:16s} {n:>10,}")
        except psycopg.Error:
            print(f"  {t:16s}  (missing: run setup_cloud.bat)")


def cmd_tables(c, a):
    show(c.execute(
        """SELECT c.relname AS table, c.reltuples::bigint AS approx_rows,
                  pg_size_pretty(pg_total_relation_size(c.oid)) AS size
           FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
           ORDER BY pg_total_relation_size(c.oid) DESC""").fetchall())


def cmd_list(c, a):
    cols = check_table(c, a.table)
    q = sql.SQL("SELECT {} FROM {}").format(select_list(cols, a.columns.split(",") if a.columns else None),
                                            sql.Identifier(a.table))
    if a.where:
        q = q + sql.SQL(" WHERE ") + sql.SQL(a.where)      # typed by you, read-only transaction below
    q = q + sql.SQL(" ORDER BY 1 LIMIT {}").format(sql.Literal(a.limit))
    with c.transaction():
        c.execute("SET TRANSACTION READ ONLY")
        show(c.execute(q).fetchall())


def cmd_get(c, a):
    cols = check_table(c, a.table)
    key = pk(c, a.table)
    row = c.execute(sql.SQL("SELECT {} FROM {} WHERE {} = %s").format(
        select_list(cols, None), sql.Identifier(a.table), sql.Identifier(key)), (a.id,)).fetchone()
    if not row:
        raise SystemExit("Not found")
    for k, v in row.items():
        print(f"{k:26s} {json.dumps(v, ensure_ascii=False, default=str) if isinstance(v, (dict, list)) else v}")


def cmd_insert(c, a):
    cols = check_table(c, a.table)
    vals = parse_values(cols, a.values)
    confirm(f"Insert into {a.table}: {a.values}?", a.yes)
    q = sql.SQL("INSERT INTO {} ({}) VALUES ({}) RETURNING *").format(
        sql.Identifier(a.table), sql.SQL(", ").join(map(sql.Identifier, vals)),
        sql.SQL(", ").join(sql.Placeholder() * len(vals)))
    row = c.execute(q, list(vals.values())).fetchone()
    print("Inserted:", {k: row[k] for k in list(row)[:6]})


def cmd_update(c, a):
    cols = check_table(c, a.table)
    key = pk(c, a.table)
    vals = parse_values(cols, a.values)
    confirm(f"Update {a.table} {key}={a.id} with {a.values}?", a.yes)
    q = sql.SQL("UPDATE {} SET {} WHERE {} = %s").format(
        sql.Identifier(a.table),
        sql.SQL(", ").join(sql.SQL("{} = %s").format(sql.Identifier(k)) for k in vals), sql.Identifier(key))
    n = c.execute(q, [*vals.values(), a.id]).rowcount
    print(f"Updated {n} row(s).")


def cmd_delete(c, a):
    check_table(c, a.table)
    key = pk(c, a.table)
    confirm(f"DELETE {a.table} {key}={a.id}? This cannot be undone.", a.yes)
    n = c.execute(sql.SQL("DELETE FROM {} WHERE {} = %s").format(sql.Identifier(a.table), sql.Identifier(key)),
                  (a.id,)).rowcount
    print(f"Deleted {n} row(s).")


def cmd_query(c, a):
    if a.write:
        confirm(f"Run this SQL with write access?\n  {a.sql}", a.yes)
        cur = c.execute(a.sql)
        print(f"{cur.statusmessage}")
        if cur.description:
            show(cur.fetchall())
        return
    with c.transaction():
        c.execute("SET TRANSACTION READ ONLY")
        cur = c.execute(a.sql)
        show(cur.fetchall() if cur.description else [])


# ---- app shortcuts ---------------------------------------------------------
def cmd_users(c, a):
    show(c.execute("SELECT id, email, full_name, role, is_active, last_login_at FROM app_user ORDER BY id").fetchall())


def _hash(pw: str) -> str:
    sys.path.insert(0, str(ROOT / "backend"))
    from app.auth import hash_password
    return hash_password(pw)


def _new_password() -> str:
    pw = getpass.getpass("New password (hidden, min 8 characters): ")
    if len(pw) < 8:
        raise SystemExit("Password must have at least 8 characters.")
    if getpass.getpass("Repeat it: ") != pw:
        raise SystemExit("The two passwords differ.")
    return pw


def cmd_user_add(c, a):
    if a.role not in ("admin", "analyst", "field"):
        raise SystemExit("role must be admin, analyst or field")
    pw = _new_password()
    c.execute("INSERT INTO app_user (email, full_name, role, password_hash) VALUES (%s, %s, %s, %s)",
              (a.email.lower(), a.full_name, a.role, _hash(pw)))
    print(f"User {a.email} ({a.role}) created.")


def cmd_user_password(c, a):
    if not c.execute("SELECT 1 FROM app_user WHERE email = %s", (a.email.lower(),)).fetchone():
        raise SystemExit("No such user")
    c.execute("UPDATE app_user SET password_hash = %s WHERE email = %s", (_hash(_new_password()), a.email.lower()))
    print("Password changed.")


def _set_active(c, email: str, active: bool):
    n = c.execute("UPDATE app_user SET is_active = %s WHERE email = %s", (active, email.lower())).rowcount
    print(f"{'Enabled' if active else 'Disabled'} {n} user(s).")


def cmd_datasets(c, a):
    show(c.execute(
        """SELECT d.id, d.name, d.category, d.status, d.is_active, d.feature_count, s.name AS state
           FROM dataset d LEFT JOIN admin_unit s ON s.id = d.state_unit_id ORDER BY d.id""").fetchall())


def cmd_states(c, a):
    show(c.execute(
        """SELECT state_unit_id AS id, name, status, round(est_db_mb) AS mb_when_loaded,
                  pg_size_pretty(pack_bytes) AS pack, pack_built_at::date AS packed, last_used::date AS last_used
           FROM state_pack ORDER BY name""").fetchall())


def _state_step(env, a, action: str):
    # run the app's own step functions against the online database and storage (another site: its packs are in
    # the main site's storage)
    st = env if env.get("SUPABASE_URL") or env.get("PACK_STORAGE") == "local" or ENV == MAIN_ENV else _read(MAIN_ENV)
    os.environ.update({"DATABASE_URL": env["DATABASE_URL"], "PACK_STORAGE": st.get("PACK_STORAGE", "supabase"),
                       "SUPABASE_URL": st.get("SUPABASE_URL", ""),
                       "SUPABASE_SERVICE_KEY": st.get("SUPABASE_SERVICE_KEY", "")})
    if st.get("PACK_DIR"):
        os.environ["PACK_DIR"] = st["PACK_DIR"]
    sys.path.insert(0, str(ROOT / "backend"))
    from app import db
    from app.services import packs
    st = db.fetch_one("SELECT state_unit_id FROM state_pack WHERE lower(name) = lower(%s)", (a.name,))
    if not st:
        raise SystemExit(f"No state '{a.name}'. See  cloud states")
    fn = {"load": packs.load_step, "unload": packs.unload_step, "build": packs.build_step}[action]
    if action == "unload":
        confirm(f"Unload {a.name}? (its pack keeps the data; field work stays)", a.yes)
    while True:
        r = fn(st["state_unit_id"])
        print(" ", r.get("message"), flush=True)
        if r.get("done"):
            break
        if r.get("busy"):
            import time
            time.sleep(3)


# ---- a state prepared locally -> online -------------------------------------
STORAGE_LIMIT_MB = 1000          # Supabase free plan: 1 GB of storage


def _local_db():
    sys.path.insert(0, str(HERE))
    from common import database_url
    return psycopg.connect(database_url(None), row_factory=dict_row, autocommit=True, prepare_threshold=None)


def _local_store():
    sys.path.insert(0, str(ROOT / "backend"))
    from app.config import get_settings
    from app.services.packs import LocalStorage
    s = get_settings()
    if s.pack_storage != "local":
        raise SystemExit("state-push sends packs built on this computer: set PACK_STORAGE=local in .env")
    return LocalStorage(s.pack_dir)


def _stored_mb(env) -> float:
    """Everything in the online bucket (two levels: <state>/<build>/<file>)."""
    store = _store(env)
    if not hasattr(store, "base"):                       # local folder (testing)
        return sum(f.stat().st_size for f in Path(store.root).rglob("*") if f.is_file()) / 1e6

    def ls(prefix):
        body = json.dumps({"prefix": prefix, "limit": 1000}).encode()
        return json.loads(store._req("POST", f"{store.base}/object/list/{store.bucket}", body, "application/json"))
    total = 0
    for top in ls(""):
        for build in ls(top["name"]):
            for f in ls(f"{top['name']}/{build['name']}"):
                total += (f.get("metadata") or {}).get("size") or 0
    return total / 1e6


def cmd_state_push(env, a):
    """Send a state prepared on this computer (tools/add_state.py) online. Nothing in the online database is
    changed until every check has passed and every file is uploaded; then, in one transaction, the state's
    outline and its pack are listed there (unloaded). Load it online with  cloud state-load <name>."""
    loc = _local_db()
    sp = loc.execute("SELECT * FROM state_pack WHERE lower(name) = lower(%s)", (a.name,)).fetchone()
    if not sp or not sp["manifest"]:
        raise SystemExit(f"No pack for '{a.name}' on this computer: run  python tools/add_state.py --state "
                         f"\"{a.name}\" --steps pack")
    sid, man = sp["state_unit_id"], sp["manifest"]
    files = [pt["file"] for pt in man["parts"]]
    files.append(files[0].rsplit("/", 1)[0] + "/manifest.json")
    lstore = _local_store()
    sizes = {f: (Path(lstore.root) / f).stat().st_size for f in files}
    ds_ids = [d["id"] if isinstance(d, dict) else d for d in man.get("datasets", [])]
    ranges = {}
    for t, where in (("waterbody", "dataset_id = ANY(%(ds)s)"), ("layer_feature", "dataset_id = ANY(%(ds)s)"),
                     ("admin_unit", "dataset_id = ANY(%(ds)s)")):
        ranges[t] = loc.execute(f"SELECT min(id) AS lo, max(id) AS hi FROM {t} WHERE {where}", {"ds": ds_ids}).fetchone()
    state_row = loc.execute("SELECT * FROM admin_unit WHERE id = %s", (sid,)).fetchone()
    print(f"{sp['name']} (state id {sid}): {sum(man['counts'].values()):,} rows in {len(man['parts'])} parts, "
          f"{sum(sizes.values()) / 1e6:,.1f} MB, about {float(sp['est_db_mb'] or 0):,.0f} MB when loaded")

    c = connect(env)
    problems = []
    # 1. the online app must already have this version's tables (deploy and migrate first)
    for pt in man["parts"]:
        have = set(columns(c, pt["table"])) if c.execute("SELECT to_regclass(%s) AS t", (pt["table"],)).fetchone()["t"] else set()
        missing = [col for col in pt["columns"] if col not in have and col != "rep_point_3857"]
        if missing:
            problems.append(f"online table {pt['table']} lacks {', '.join(sorted(set(missing)))}: deploy the app "
                            "and run its migrations first")
            break
    # 2. the state: new online, or the same state (a re-push), and then not loaded there
    on_sp = c.execute("SELECT status FROM state_pack WHERE state_unit_id = %s", (sid,)).fetchone()
    on_st = c.execute("SELECT name, level FROM admin_unit WHERE id = %s", (sid,)).fetchone()
    if on_st and (on_st["level"] != "state" or on_st["name"].lower() != sp["name"].lower()):
        problems.append(f"admin unit {sid} online is {on_st['level']} '{on_st['name']}', not this state")
    if on_sp and on_sp["status"] != "unloaded":
        problems.append(f"{sp['name']} is {on_sp['status']} online: unload it there first "
                        f"(cloud state-unload {sp['name']}), or changes made online would be lost")
    same = c.execute("SELECT id FROM admin_unit WHERE level = 'state' AND lower(name) = lower(%s) AND id <> %s",
                     (sp["name"], sid)).fetchone()
    if same:
        problems.append(f"another state called {sp['name']} exists online (id {same['id']})")
    # 3. no id of the pack may be taken online by anything else (loading never overwrites: a taken id = a lost row)
    for t, r in ranges.items():
        if r["lo"] is None:
            continue
        n = c.execute(f"SELECT count(*) AS n FROM {t} WHERE id BETWEEN %s AND %s AND NOT (dataset_id = ANY(%s))"
                      + (" AND id <> %s" if t == "admin_unit" else ""),
                      (r["lo"], r["hi"], ds_ids) + ((sid,) if t == "admin_unit" else ())).fetchone()["n"]
        if n:
            problems.append(f"{n:,} {t} rows online use ids {r['lo']:,}–{r['hi']:,} of this pack")
    clash = c.execute("SELECT id, name FROM dataset WHERE id = ANY(%s)", (ds_ids,)).fetchall()
    local_names = {r["id"]: r["name"] for r in loc.execute("SELECT id, name FROM dataset WHERE id = ANY(%s)", (ds_ids,))}
    for d in clash:
        if d["name"] != local_names.get(d["id"]):
            problems.append(f"dataset id {d['id']} online is '{d['name']}', here '{local_names.get(d['id'])}'")
    # 4. room in storage for what is not stored yet (the database is checked when the state is loaded)
    stored = _stored_mb(env)
    already = _stored_files(_store(env), files[0].rsplit("/", 1)[0])
    new_mb = sum(n for f, n in sizes.items() if already.get(f.rsplit("/", 1)[1]) != n) / 1e6
    if stored + new_mb > STORAGE_LIMIT_MB * 0.95:
        problems.append(f"storage: {stored:,.0f} MB used + {new_mb:,.0f} MB would pass the "
                        f"{STORAGE_LIMIT_MB} MB free limit")
    if problems:
        raise SystemExit("Not sent:\n  - " + "\n  - ".join(problems))
    print(f"Checks passed. Storage online: {stored:,.0f} MB used of {STORAGE_LIMIT_MB} MB.")
    confirm(f"Upload {new_mb:,.1f} MB of {len(files)} files ({len(files) - len([f for f in files if already.get(f.rsplit('/', 1)[1]) != sizes[f]])} "
            f"already stored) and list {sp['name']} in {ENV.name}?", a.yes)

    # 5. upload what is not stored yet (a pack another site uses is already there), then verify every file by size
    rstore = _store(env)
    for i, f in enumerate(files, 1):
        if already.get(f.rsplit("/", 1)[1]) == sizes[f]:
            print(f"  {i}/{len(files)} {f} (already stored)", flush=True)
            continue
        rstore.put(f, lstore.get(f))
        print(f"  {i}/{len(files)} {f}", flush=True)
    for f in files:
        got = len(rstore.get(f)) if not hasattr(rstore, "base") else None
        if got is not None and got != sizes[f]:
            raise SystemExit(f"Upload check failed for {f}: nothing was listed online; run state-push again")
    if hasattr(rstore, "base"):
        prefix = files[0].rsplit("/", 1)[0]
        body = json.dumps({"prefix": prefix, "limit": 1000}).encode()
        listed = {i["name"]: (i.get("metadata") or {}).get("size")
                  for i in json.loads(rstore._req("POST", f"{rstore.base}/object/list/{rstore.bucket}", body,
                                                   "application/json"))}
        bad = [f for f in files if listed.get(f.rsplit("/", 1)[1]) != sizes[f]]
        if bad:
            raise SystemExit(f"Upload check failed for {len(bad)} file(s), e.g. {bad[0]}: nothing was listed online; "
                             "run state-push again")

    # 6. list the state online (one transaction)
    old = None
    full_manifest = json.loads(lstore.get(files[-1]))
    with c.transaction():
        # the state's datasets first (inactive until it is loaded; the outline points to its boundary dataset), as
        # loading would create them (packs._restore_datasets), then linked to the state once its outline is there
        for d in full_manifest.get("datasets", []):
            if not isinstance(d, dict):
                continue
            c.execute(
                """INSERT INTO dataset (id, name, category, admin_level, source, source_agency, source_date, source_url,
                       license, description, file_name, file_format, original_crs, geometry_types, fields, field_mapping,
                       style, metadata, status, is_active)
                   VALUES (%(id)s, %(name)s, %(category)s, %(admin_level)s, %(source)s, %(source_agency)s, %(source_date)s,
                       %(source_url)s, %(license)s, %(description)s, %(file_name)s, %(file_format)s, %(original_crs)s,
                       %(geometry_types)s, %(fields)s, %(field_mapping)s, %(style)s, %(metadata)s, 'processed',
                       %(active)s)
                   ON CONFLICT (id) DO NOTHING""",
                # the boundary dataset is active from the start, as for an unloaded state: the state is listed
                # in the State selector (its districts and villages stay hidden until it is loaded)
                {**d, "active": d.get("category") == "admin",
                 "fields": Jsonb(d.get("fields") or []), "field_mapping": Jsonb(d.get("field_mapping") or {}),
                 "style": Jsonb(d.get("style") or {}), "metadata": Jsonb(d.get("metadata") or {})})
        if not on_st:
            acols = columns(c, "admin_unit")
            cols = [k for k in state_row if k in acols and not acols[k]["generated"]]
            c.execute(sql.SQL("INSERT INTO admin_unit ({}) VALUES ({})").format(
                sql.SQL(", ").join(map(sql.Identifier, cols)), sql.SQL(", ").join(sql.Placeholder() * len(cols))),
                [Jsonb(state_row[k]) if acols[k]["type"] in ("json", "jsonb") and state_row[k] is not None
                 else state_row[k] for k in cols])
        c.execute("UPDATE dataset SET state_unit_id = %s WHERE id = ANY(%s) AND state_unit_id IS NULL", (sid, ds_ids))
        prev = c.execute("SELECT manifest FROM state_pack WHERE state_unit_id = %s", (sid,)).fetchone()
        old = (prev or {}).get("manifest")
        c.execute("""INSERT INTO state_pack (state_unit_id, name, status, manifest, pack_built_at, pack_bytes, est_db_mb,
                                             last_used)
                     VALUES (%s, %s, 'unloaded', %s, %s, %s, %s, now() - interval '1 day')
                     ON CONFLICT (state_unit_id) DO UPDATE SET manifest = EXCLUDED.manifest, status = 'unloaded',
                         pack_built_at = EXCLUDED.pack_built_at, pack_bytes = EXCLUDED.pack_bytes,
                         est_db_mb = EXCLUDED.est_db_mb, progress = '{}', error = NULL""",
                  (sid, sp["name"], Jsonb(man), sp["pack_built_at"], sp["pack_bytes"], sp["est_db_mb"]))
    # 7. a re-push replaces the previous pack: free its files now that the new one is listed (main site only:
    #    the storage is shared, and another site's database may still list the old pack)
    if ENV == MAIN_ENV and old and old.get("parts") and old["parts"][0]["file"].rsplit("/", 1)[0] != files[0].rsplit("/", 1)[0]:
        oldf = [pt["file"] for pt in old["parts"]]
        try:
            rstore.delete(oldf + [oldf[0].rsplit("/", 1)[0] + "/manifest.json"])
        except Exception:
            print("  (the previous pack's files could not be removed; remove them with storage-rm)")
    print(f"{sp['name']} is listed online (unloaded). Load it with:  cloud state-load {sp['name']}")


# ---- another site's database ------------------------------------------------
def _hide(text: str, env: dict[str, str]) -> str:
    for v in env.values():
        if len(v) > 12:
            text = text.replace(v, "<hidden>").replace(direct_url(v), "<hidden>")
    return text


def cmd_migrate(env, a):
    """The app's tables, functions and settings in this database (safe to run again)."""
    import subprocess
    url = env.get("MIGRATE_DATABASE_URL") or direct_url(env.get("DATABASE_URL", ""))
    if not url:
        raise SystemExit(f"{ENV.name} has no DATABASE_URL line")
    r = subprocess.run([sys.executable, str(ROOT / "backend" / "migrate.py"), "--database-url", url],
                       capture_output=True, text=True)
    print(_hide(r.stdout[-4000:], env), _hide(r.stderr[-4000:], env))
    if r.returncode:
        raise SystemExit("Migration failed (each file is one transaction: the failed one left nothing behind).")


ONLINE_TABLES = ("cluster_plan", "plan_cluster", "survey", "survey_photo", "intervention", "field_assignment",
                 "saved_query", "import_job", "import_log", "analytics_job")


def _online_ranges():
    sys.path.insert(0, str(ROOT / "backend"))
    from app.federation import ONLINE_SPAN, REMOTE_ID_BASE
    return REMOTE_ID_BASE, ONLINE_SPAN


def _free_online_from() -> int:
    """The first range of online numbers no other database of REMOTE_SITES uses (1,000,000,000, 1,100,000,000...)."""
    base, span = _online_ranges()
    mine = load_env().get("DATABASE_URL")
    used = {int(e.get("online_from", base)) for e in json.loads(_read(MAIN_ENV).get("REMOTE_SITES") or "[]")
            if e.get("database_url") != mine}
    while base in used:
        base += span
    return base


def cmd_ids_from(c, a):
    """Rows made online here are numbered from <start> on (another database of the same site: their ids must
    never be the main database's nor another database's, see backend/app/federation.py ONLINE_SPAN). Without
    <start>: the first range no other database uses. Only raises counters."""
    if ENV == MAIN_ENV:
        raise SystemExit("ids-from is for another database: add --env .env.<site>")
    if a.start is None:
        a.start = _free_online_from()
    for t in ONLINE_TABLES:
        if not c.execute("SELECT to_regclass(%s) AS t", (t,)).fetchone()["t"]:
            continue
        seq = c.execute("SELECT pg_get_serial_sequence(%s, 'id') AS s", (t,)).fetchone()["s"]
        top = c.execute(f"SELECT coalesce(max(id), 0) AS m FROM {t}").fetchone()["m"]
        if top and top < a.start:
            raise SystemExit(f"{t} already has rows numbered below {a.start:,}: not changed")
        nxt = max(a.start, top + 1)
        c.execute("SELECT setval(%s, %s, false)", (seq, nxt))
        print(f"  {t:20s} next id {nxt:,}")


def cmd_join_main(c, a):
    """REMOTE_SITES of the main site (.env.cloud): this database's loaded states, their boxes (map tiles), its
    deployment's address and its database address (users are copied there). Values are not shown."""
    if ENV == MAIN_ENV:
        raise SystemExit("join-main adds ANOTHER database to the main site: add --env .env.<site>")
    states = c.execute("""SELECT sp.state_unit_id AS id, sp.name, u.bbox FROM state_pack sp
                          JOIN admin_unit u ON u.id = sp.state_unit_id WHERE sp.status = 'loaded' ORDER BY 1""").fetchall()
    if not states:
        raise SystemExit("No state is loaded there yet: load them first (state-load)")
    base, span = _online_ranges()
    seq = c.execute("SELECT pg_get_serial_sequence('cluster_plan', 'id') AS s").fetchone()["s"]
    nxt = c.execute(sql.SQL("SELECT last_value FROM {}").format(sql.Identifier(*seq.split(".")))).fetchone()["last_value"]
    if nxt < base:
        raise SystemExit("Its online rows are still numbered like the main site's: run ids-from there first")
    online_from = nxt // span * span
    url = a.url.rstrip("/")
    if not url.startswith("https://") and "127.0.0.1" not in url and "localhost" not in url:
        raise SystemExit("The address of its deployment, e.g. https://jaljeevika-mh-mp.vercel.app")
    main = _read(MAIN_ENV)
    entries = [e for e in json.loads(main.get("REMOTE_SITES") or "[]") if e.get("url") != url]
    clash = [e["url"] for e in entries if int(e.get("online_from", base)) == online_from]
    if clash:
        raise SystemExit(f"{', '.join(clash)} already numbers its online rows from {online_from:,}: run ids-from here")
    entries.append({"url": url, "states": [s["id"] for s in states], "database_url": load_env()["DATABASE_URL"],
                    "bboxes": [s["bbox"] for s in states], "online_from": online_from})
    lines = [ln for ln in MAIN_ENV.read_text(encoding="utf8").splitlines() if not ln.startswith("REMOTE_SITES=")]
    lines.append("REMOTE_SITES=" + json.dumps(entries, separators=(",", ":")))
    MAIN_ENV.write_text("\n".join(lines) + "\n", encoding="utf8")
    print(f"The main site answers for {', '.join(s['name'] for s in states)} through {url} "
          f"({len(entries)} other database(s) in REMOTE_SITES of {MAIN_ENV.name}). Send it to Vercel: vercel_env.bat")


def cmd_users_copy(c, a):
    """Copy every login of the main site into this database with the same id, email and password, so people sign
    in to each site with the same details (same ids: assignments and plans keep pointing to the same person)."""
    if ENV == MAIN_ENV:
        raise SystemExit("users-copy copies the main site's users INTO another database: add --env .env.<site>")
    main = connect(_read(MAIN_ENV))
    here = {r["column_name"] for r in c.execute(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'app_user'")}
    cols = [r["column_name"] for r in main.execute(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'app_user' ORDER BY ordinal_position")
        if r["column_name"] in here]
    users = main.execute(sql.SQL("SELECT {} FROM app_user ORDER BY id").format(
        sql.SQL(", ").join(map(sql.Identifier, cols)))).fetchall()
    main.close()
    clash = [u["email"] for u in users if c.execute(
        "SELECT 1 FROM app_user WHERE lower(email) = lower(%s) AND id <> %s", (u["email"], u["id"])).fetchone()]
    if clash:
        raise SystemExit("Not copied: these emails exist there with another id: " + ", ".join(clash))
    confirm(f"Copy {len(users)} user(s) into {ENV.name}?", a.yes)
    upd = sql.SQL(", ").join(sql.SQL("{0} = EXCLUDED.{0}").format(sql.Identifier(k)) for k in cols if k != "id")
    with c.transaction():
        for u in users:
            c.execute(sql.SQL("INSERT INTO app_user ({}) VALUES ({}) ON CONFLICT (id) DO UPDATE SET {}").format(
                sql.SQL(", ").join(map(sql.Identifier, cols)), sql.SQL(", ").join(sql.Placeholder() * len(cols)), upd),
                [Jsonb(u[k]) if isinstance(u[k], (dict, list)) else u[k] for k in cols])
        c.execute("SELECT setval(pg_get_serial_sequence('app_user', 'id'), greatest((SELECT max(id) FROM app_user), 1))")
    print(f"Copied {len(users)} user(s): " + ", ".join(f"{u['email']} ({u['role']})" for u in users))


# ---- storage ---------------------------------------------------------------
def _store(env):
    sys.path.insert(0, str(ROOT / "backend"))
    from app.services.packs import LocalStorage, SupabaseStorage
    if env.get("PACK_STORAGE") == "local":               # a local stand-in for testing (JJ_CLOUD_ENV)
        return LocalStorage(env["PACK_DIR"])
    if not env.get("SUPABASE_URL") and ENV != MAIN_ENV and MAIN_ENV.exists():
        env = _read(MAIN_ENV)                             # another site: its packs are in the main site's storage
        if env.get("PACK_STORAGE") == "local":
            return LocalStorage(env["PACK_DIR"])
    return SupabaseStorage(env.get("SUPABASE_URL", ""), env.get("SUPABASE_SERVICE_KEY", ""), "state-packs")


def _stored_files(store, prefix: str) -> dict[str, int]:
    """name -> size of the files stored in one pack folder (a pack sent before is not sent again)."""
    if not hasattr(store, "base"):
        root = Path(store.root) / prefix
        return {f.name: f.stat().st_size for f in root.iterdir() if f.is_file()} if root.exists() else {}
    body = json.dumps({"prefix": prefix, "limit": 1000}).encode()
    items = json.loads(store._req("POST", f"{store.base}/object/list/{store.bucket}", body, "application/json"))
    return {i["name"]: (i.get("metadata") or {}).get("size") for i in items}


def cmd_storage_ls(env, a):
    s = _store(env)
    body = json.dumps({"prefix": a.prefix, "limit": 1000, "sortBy": {"column": "name", "order": "asc"}}).encode()
    items = json.loads(s._req("POST", f"{s.base}/object/list/{s.bucket}", body, "application/json"))
    rows = [{"name": (a.prefix.rstrip('/') + '/' if a.prefix else '') + i["name"],
             "size": (i.get("metadata") or {}).get("size"), "updated": i.get("updated_at")} for i in items]
    show(rows)


# ---------------------------------------------------------------------------
def main() -> None:
    ap = argparse.ArgumentParser(prog="cloud", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--yes", action="store_true", help="do not ask for confirmation")
    ap.add_argument("--env", help="settings file of the database to use (default .env.cloud), e.g. .env.neon")
    sp = ap.add_subparsers(dest="cmd", required=True)
    sp.add_parser("migrate"); sp.add_parser("users-copy")
    sp.add_parser("ids-from").add_argument("start", type=int, nargs="?", default=None)
    sp.add_parser("join-main").add_argument("url")
    sp.add_parser("status"); sp.add_parser("keys"); sp.add_parser("tables")
    p = sp.add_parser("list"); p.add_argument("table"); p.add_argument("--where"); p.add_argument("--limit", type=int, default=20)
    p.add_argument("--columns")
    p = sp.add_parser("get"); p.add_argument("table"); p.add_argument("id")
    p = sp.add_parser("insert"); p.add_argument("table"); p.add_argument("values")
    p = sp.add_parser("update"); p.add_argument("table"); p.add_argument("id"); p.add_argument("values")
    p = sp.add_parser("delete"); p.add_argument("table"); p.add_argument("id")
    p = sp.add_parser("query"); p.add_argument("sql"); p.add_argument("--write", action="store_true")
    sp.add_parser("users")
    p = sp.add_parser("user-add"); p.add_argument("email"); p.add_argument("full_name"); p.add_argument("role")
    for n in ("user-password", "user-disable", "user-enable"):
        sp.add_parser(n).add_argument("email")
    sp.add_parser("datasets"); sp.add_parser("states")
    for n in ("state-load", "state-unload", "state-build", "state-push"):
        sp.add_parser(n).add_argument("name")
    p = sp.add_parser("storage-ls"); p.add_argument("prefix", nargs="?", default="")
    p = sp.add_parser("storage-get"); p.add_argument("path"); p.add_argument("file")
    p = sp.add_parser("storage-put"); p.add_argument("file"); p.add_argument("path")
    p = sp.add_parser("storage-rm"); p.add_argument("path")
    a = ap.parse_args()
    global ENV
    if a.env:
        ENV = Path(a.env) if Path(a.env).is_absolute() else ROOT / a.env
    env = load_env()
    if ENV != MAIN_ENV:
        print(f"Database: {ENV.name}")
    if a.cmd == "migrate":
        cmd_migrate(env, a)
        return

    if a.cmd == "keys":                          # you type the secrets; hidden; saved only in .env.cloud
        upd = {}
        pw = getpass.getpass("Database password (hidden; Enter = keep current): ")
        if pw:
            enc = quote(pw, safe="")
            for k in ("DATABASE_URL", "MIGRATE_DATABASE_URL"):
                cur = env.get(k, "")
                if "[YOUR-PASSWORD]" in cur:
                    upd[k] = cur.replace("[YOUR-PASSWORD]", enc)
                elif "://" in cur and "@" in cur:
                    head, rest = cur.split("://", 1)
                    user = rest.split(":", 1)[0]
                    host = rest.rsplit("@", 1)[1]
                    upd[k] = f"{head}://{user}:{enc}@{host}"
        key = getpass.getpass("Supabase secret key sb_secret_... (hidden; Enter = keep current): ").strip()
        if key:
            upd["SUPABASE_SERVICE_KEY"] = key
        if upd:
            save_env(upd)
            print(f"Updated {', '.join(upd)} in .env.cloud. Remember to update the same values in Vercel.")
            env = load_env()
            if "DATABASE_URL" in upd:
                connect(env).close()
                print("Database connection OK.")
        else:
            print("Nothing changed.")
        return

    if a.cmd.startswith("storage-"):
        s = _store(env)
        if a.cmd == "storage-ls":
            cmd_storage_ls(env, a)
        elif a.cmd == "storage-get":
            Path(a.file).write_bytes(s.get(a.path)); print(f"Saved {a.file}")
        elif a.cmd == "storage-put":
            confirm(f"Upload {a.file} to {a.path}?", a.yes); s.put(a.path, Path(a.file).read_bytes()); print("Uploaded.")
        elif a.cmd == "storage-rm":
            confirm(f"Delete {a.path} from storage? This cannot be undone.", a.yes); s.delete([a.path]); print("Deleted.")
        return
    if a.cmd == "state-push":
        cmd_state_push(env, a)
        return
    if a.cmd.startswith("state-"):
        _state_step(env, a, a.cmd.split("-", 1)[1])
        return

    c = connect(env)
    try:
        {"status": cmd_status, "tables": cmd_tables, "list": cmd_list, "get": cmd_get, "insert": cmd_insert,
         "update": cmd_update, "delete": cmd_delete, "query": cmd_query, "users": cmd_users,
         "user-add": cmd_user_add, "user-password": cmd_user_password, "users-copy": cmd_users_copy, "ids-from": cmd_ids_from, "join-main": cmd_join_main,
         "user-disable": lambda c, a: _set_active(c, a.email, False),
         "user-enable": lambda c, a: _set_active(c, a.email, True),
         "datasets": cmd_datasets, "states": cmd_states}[a.cmd](c, a)
    except psycopg.Error as e:
        raise SystemExit(f"Database error: {str(e).strip()[:400]}")
    finally:
        c.close()


if __name__ == "__main__":
    main()
