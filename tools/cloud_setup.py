"""One-time online setup: put the app's data into your Supabase project.

    setup_cloud.bat                      (double-click)  or:  python tools/cloud_setup.py

It asks for the database password and the Supabase secret key (typing is hidden;
they are saved only in .env.cloud on this computer), then:

  1. checks the connection and PostGIS
  2. creates the tables online
  3. builds the compact copy (fits the 500 MB free plan) and uploads it
  4. uploads the state packs to Supabase Storage
  5. prints what to paste into Vercel

Safe to run again: the online tables are replaced by a fresh copy each time.
"""
from __future__ import annotations

import argparse
import getpass
import secrets
import sys
import time
from pathlib import Path
from urllib.parse import quote

import psycopg
from psycopg.rows import dict_row

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
ENV = ROOT / ".env.cloud"
sys.path.insert(0, str(ROOT / "backend"))
sys.path.insert(0, str(HERE))

import make_cloud_db as mc  # noqa: E402
from common import database_url  # noqa: E402


def read_env() -> tuple[list[str], dict[str, str]]:
    lines = ENV.read_text(encoding="utf8").splitlines() if ENV.exists() else []
    vals = {}
    for ln in lines:
        s = ln.strip()
        if s and not s.startswith("#") and "=" in s:
            k, v = s.split("=", 1)
            vals[k.strip()] = v.strip().strip('"').strip("'")
    return lines, vals


def write_env(lines: list[str], vals: dict[str, str]) -> None:
    out, seen = [], set()
    for ln in lines:
        s = ln.strip()
        if s and not s.startswith("#") and "=" in s:
            k = s.split("=", 1)[0].strip()
            if k in vals:
                out.append(f"{k}={vals[k]}")
                seen.add(k)
                continue
        out.append(ln)
    for k, v in vals.items():
        if k not in seen:
            out.append(f"{k}={v}")
    ENV.write_text("\n".join(out) + "\n", encoding="utf8")


def masked(url: str) -> str:
    try:
        head, rest = url.split("://", 1)
        user = rest.split(":", 1)[0]
        host = rest.rsplit("@", 1)[1]
        return f"{head}://{user}:***@{host}"
    except (ValueError, IndexError):
        return "***"


def step(n: int, text: str) -> None:
    print(f"\n[{n}/5] {text}", flush=True)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--skip-data", action="store_true", help="only check settings and upload packs")
    a = ap.parse_args()
    if not ENV.exists():
        raise SystemExit(f"{ENV} not found. It should contain the Supabase connection lines.")
    lines, v = read_env()

    # ---- secrets (typed by you, hidden, saved only in .env.cloud) ----
    if "[YOUR-PASSWORD]" in v.get("DATABASE_URL", "") or "[YOUR-PASSWORD]" in v.get("MIGRATE_DATABASE_URL", ""):
        pw = getpass.getpass("Supabase DATABASE password (typing is hidden, press Enter when done): ")
        if not pw:
            raise SystemExit("No password entered.")
        enc = quote(pw, safe="")          # @ : / ? # % are made safe for the connection string
        for k in ("DATABASE_URL", "MIGRATE_DATABASE_URL"):
            v[k] = v[k].replace("[YOUR-PASSWORD]", enc)
    if not v.get("SUPABASE_SERVICE_KEY"):
        key = getpass.getpass("Supabase SECRET key, starts with sb_secret_ (hidden, press Enter): ").strip()
        if not key:
            raise SystemExit("No secret key entered.")
        v["SUPABASE_SERVICE_KEY"] = key
    v.setdefault("PACK_STORAGE", "supabase")
    if not v.get("JWT_SECRET"):
        v["JWT_SECRET"] = secrets.token_urlsafe(48)      # signs login tokens on the website
    write_env(lines, v)
    print(f"Saved to {ENV.name} (this file stays on this computer).")

    remote = v["MIGRATE_DATABASE_URL"]
    step(1, f"Connecting to {masked(remote)} ...")
    try:
        with psycopg.connect(remote, connect_timeout=20, prepare_threshold=None, autocommit=True) as c:
            ver = c.execute("SELECT version()").fetchone()[0].split(",")[0]
            c.execute("CREATE EXTENSION IF NOT EXISTS postgis")
            pgis = c.execute("SELECT extversion FROM pg_extension WHERE extname = 'postgis'").fetchone()[0]
            print(f"      connected: {ver}, PostGIS {pgis}")
    except Exception as e:  # noqa: BLE001
        msg = str(e).replace(v["MIGRATE_DATABASE_URL"], masked(remote))
        print(f"      FAILED: {type(e).__name__}: {msg[:300]}")
        if "password" in msg.lower() or "authentication" in msg.lower():
            print("      The password was not accepted. Open .env.cloud, put [YOUR-PASSWORD] back in both lines "
                  "(or reset the password in Supabase: Project Settings -> Database) and run this again.")
        raise SystemExit(1)

    step(2, "Checking Supabase Storage (for the state packs) ...")
    from app.services.packs import SupabaseStorage
    store = SupabaseStorage(v["SUPABASE_URL"], v["SUPABASE_SERVICE_KEY"], "state-packs")
    try:
        store.put("healthcheck.txt", b"ok")
        assert store.get("healthcheck.txt") == b"ok"
        store.delete(["healthcheck.txt"])
        print("      storage works (private bucket 'state-packs')")
    except Exception as e:  # noqa: BLE001
        print(f"      FAILED: {e}. Check SUPABASE_URL and the secret key in .env.cloud "
              "(Project Settings -> API Keys -> Secret keys).")
        raise SystemExit(1)

    local = database_url(None)
    if not a.skip_data:
        step(3, "Building the compact copy for the free plan (about 1 minute) ...")
        mc.build(local, "jaljeevika_cloud")
        with psycopg.connect(mc.with_db(local, "jaljeevika_cloud"), row_factory=dict_row) as c:
            total, _ = mc.sizes(c)
        if total > mc.FREE_LIMIT_MB:
            raise SystemExit(f"The compact copy is {total:,.0f} MB, above the {mc.FREE_LIMIT_MB} MB free limit.")
        step(4, f"Uploading {total:,.0f} MB to Supabase (Tokyo). This can take 10-30 minutes on a normal connection ...")
        t0 = time.time()
        mc.push(mc.with_db(local, "jaljeevika_cloud"), remote)
        print(f"      uploaded in {(time.time() - t0) / 60:,.1f} min")
    else:
        print("\n[3-4/5] skipped (--skip-data)")

    step(5, "Uploading state packs to Supabase Storage ...")
    pack_dir = ROOT / "data" / "packs"
    with psycopg.connect(local, row_factory=dict_row) as c:
        rows = c.execute("SELECT name, manifest FROM state_pack WHERE manifest IS NOT NULL").fetchall()
    for r in rows:
        files = [p["file"] for p in r["manifest"]["parts"]]
        stamp_dir = files[0].rsplit("/", 1)[0]
        files.append(f"{stamp_dir}/manifest.json")
        done = 0
        for f in files:
            p = pack_dir / f
            if p.exists():
                store.put(f, p.read_bytes())
                done += 1
        print(f"      {r['name']}: {done} of {len(files)} files")

    print("\nOnline database ready. Next: the settings go to Vercel (go_live.bat does this now; on its own,\n"
          "double-click vercel_env.bat). Values stay in .env.cloud on this computer; do not share them.")


if __name__ == "__main__":
    main()
