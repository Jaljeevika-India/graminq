"""Apply SQL migrations in backend/migrations (idempotent, tracked in schema_migration).

    python backend/migrate.py                      # uses DATABASE_URL (or .env)
    python backend/migrate.py --admin-email a@b.org   # also create first admin (password asked, hidden)

--admin-password also works (tests, scripts), but a password typed on the command line stays in
the shell history, so leave it out when you type the command yourself.

Use the Supabase *direct* or *session pooler* connection string for migrations.
"""
from __future__ import annotations

import argparse
import getpass
import os
import sys
from pathlib import Path

import psycopg

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from app.auth import hash_password  # noqa: E402
from app.config import get_settings  # noqa: E402


def interactive() -> bool:
    """True only when someone can type at a hidden prompt. On Windows the NUL device (input redirected
    from nowhere: scheduled tasks, CI) reports isatty() = True, and getpass would wait forever."""
    if not sys.stdin.isatty():
        return False
    if os.name != "nt":
        return True
    import ctypes
    import msvcrt
    mode = ctypes.c_uint32()
    return bool(ctypes.windll.kernel32.GetConsoleMode(msvcrt.get_osfhandle(sys.stdin.fileno()), ctypes.byref(mode)))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--database-url", default=os.environ.get("MIGRATE_DATABASE_URL") or get_settings().database_url)
    ap.add_argument("--admin-email")
    ap.add_argument("--admin-password")
    ap.add_argument("--admin-name", default="Administrator")
    a = ap.parse_args()
    if a.admin_email and a.admin_password is None:
        # asked before the migrations run, so nobody waits for a prompt at the end
        if not interactive():
            sys.exit("--admin-email needs --admin-password when not run from a terminal")
        a.admin_password = getpass.getpass(f"Password for {a.admin_email} (hidden, min 8 characters): ")
        if a.admin_password != getpass.getpass("Type it again: "):
            sys.exit("The two passwords differ; nothing was changed.")

    with psycopg.connect(a.database_url, autocommit=True, prepare_threshold=None) as conn:
        conn.execute("""CREATE TABLE IF NOT EXISTS schema_migration (
                            name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())""")
        done = {r[0] for r in conn.execute("SELECT name FROM schema_migration")}
        for f in sorted((HERE / "migrations").glob("*.sql")):
            # function files are always re-applied (CREATE OR REPLACE) so fixes roll out
            if f.name in done and "functions" not in f.name:
                print(f"  = {f.name} (already applied)")
                continue
            print(f"  + applying {f.name}")
            with conn.transaction():
                conn.execute(f.read_text(encoding="utf8"))
                conn.execute("INSERT INTO schema_migration (name) VALUES (%s) ON CONFLICT DO NOTHING", (f.name,))
        v = conn.execute("SELECT postgis_full_version()").fetchone()[0]
        print("PostGIS:", v.split(" ")[0:2])

        if a.admin_email:
            if not a.admin_password or len(a.admin_password) < 8:
                sys.exit("--admin-password (min 8 characters) is required with --admin-email")
            conn.execute(
                """INSERT INTO app_user (email, full_name, role, password_hash) VALUES (%s, %s, 'admin', %s)
                   ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = 'admin',
                                                    is_active = true""",
                (a.admin_email, a.admin_name, hash_password(a.admin_password)),
            )
            print(f"Admin user ready: {a.admin_email}")
    print("Migrations complete.")


if __name__ == "__main__":
    main()
