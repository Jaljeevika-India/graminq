"""Application settings, read from environment variables (or a .env file)."""
from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path
from urllib.parse import urlsplit

from pydantic_settings import BaseSettings, SettingsConfigDict

ROOT = Path(__file__).resolve().parents[2]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=(ROOT / ".env", ROOT / "backend" / ".env"), extra="ignore")

    # Postgres + PostGIS connection string.
    # On Vercel use the Supabase *transaction pooler* URL (port 6543).
    database_url: str = "postgresql://postgres:postgres@localhost:5432/jaljeevika"
    db_pool_max: int = 4
    db_statement_timeout_ms: int = 55_000
    # dashboard queries (counts per location) stop after this long and answer 504 "narrow the filters", well
    # inside the 60 s a Vercel function may run, so a heavy selection never holds a database connection for minutes
    analytics_timeout_ms: int = 25_000

    jwt_secret: str = "change-me-in-production"
    jwt_expire_hours: int = 72

    cors_origins: str = "*"

    # Batch limits for browser-driven imports (Vercel request body limit is 4.5 MB)
    max_batch_features: int = 2000
    max_photo_bytes: int = 3_000_000

    # Export page size (each page must stay under the serverless response limit)
    export_page_size: int = 2000

    # State packs (load a state on demand). Storage: "local" (folder) or "supabase" (Supabase Storage).
    pack_storage: str = "local"
    pack_dir: str = str(ROOT / "data" / "packs")
    # other databases' deployments of this app, answering for their states (app/federation.py): JSON list of
    # {"url", "states": [state ids], "database_url" (users are copied there), "bboxes": [[w, s, e, n], ...]}
    remote_sites: str = ""
    supabase_url: str = ""                 # https://<project>.supabase.co
    supabase_service_key: str = ""         # service_role key (server only, never sent to browsers)
    pack_bucket: str = "state-packs"
    pack_part_rows: int = 15_000           # rows per pack part (one part = one request of < ~20 s)


@lru_cache
def get_settings() -> Settings:
    return Settings()


DEFAULT_JWT_SECRET = Settings.model_fields["jwt_secret"].default


def production_problems(s: Settings, env: dict | None = None) -> list[str]:
    """Settings that are fine on a laptop but wrong on Vercel. Empty off Vercel (no VERCEL variable).

    Each message names the setting, never its value, because it is shown to whoever opens the site.
    """
    env = os.environ if env is None else env
    if not env.get("VERCEL"):
        return []
    out = []
    if s.jwt_secret == DEFAULT_JWT_SECRET or len(s.jwt_secret) < 32:
        out.append("JWT_SECRET is not set (or is shorter than 32 characters): logins could be forged.")
    u = urlsplit(s.database_url)
    host = (u.hostname or "").lower()
    if host in ("", "localhost", "127.0.0.1", "::1"):
        out.append("DATABASE_URL is not set (it points at this machine, which has no database on Vercel).")
    elif host.endswith("pooler.supabase.com") and u.port != 6543:
        out.append("DATABASE_URL must use the Supabase transaction pooler (port 6543) on Vercel.")
    if s.pack_storage not in ("supabase", "none"):
        out.append("PACK_STORAGE must be 'supabase' (or 'none' on a site whose states stay loaded) on Vercel "
                   "(the local folder is not writable there).")
    elif s.pack_storage == "supabase" and not (s.supabase_url and s.supabase_service_key):
        out.append("SUPABASE_URL and SUPABASE_SERVICE_KEY are needed for PACK_STORAGE=supabase.")
    return out
