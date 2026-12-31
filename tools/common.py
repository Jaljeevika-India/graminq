"""Shared helpers for the command-line GIS tools."""
from __future__ import annotations

import os
import sys
from pathlib import Path

import psycopg
from psycopg.rows import dict_row

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))


def database_url(cli_value: str | None = None) -> str:
    if cli_value:
        return cli_value
    if os.environ.get("MIGRATE_DATABASE_URL"):
        return os.environ["MIGRATE_DATABASE_URL"]
    from app.config import get_settings  # reads .env

    return get_settings().database_url


def connect(url: str) -> psycopg.Connection:
    conn = psycopg.connect(url, row_factory=dict_row, prepare_threshold=None, autocommit=True)
    conn.execute("SET statement_timeout = 0")
    return conn


def human(n: int | float) -> str:
    return f"{n:,}"
