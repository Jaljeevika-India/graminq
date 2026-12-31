"""PostgreSQL connection pool.

Works with a direct connection or with the Supabase transaction pooler
(pgbouncer), which is why prepared statements are disabled.
"""
from __future__ import annotations

from contextlib import contextmanager
from typing import Any, Iterator

import psycopg
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

from .config import get_settings

_pool: ConnectionPool | None = None


def _configure(conn: psycopg.Connection) -> None:
    conn.prepare_threshold = None  # pgbouncer transaction mode compatible


def get_pool() -> ConnectionPool:
    global _pool
    if _pool is None:
        s = get_settings()
        _pool = ConnectionPool(
            s.database_url,
            min_size=0,
            max_size=s.db_pool_max,
            # no "options" startup parameter: the Supabase pooler rejects it.
            # Long statements use SET LOCAL statement_timeout (see long_transaction).
            kwargs={"row_factory": dict_row, "prepare_threshold": None},
            configure=_configure,
            open=True,
            timeout=20,
        )
    return _pool


@contextmanager
def connection() -> Iterator[psycopg.Connection]:
    with get_pool().connection() as conn:
        yield conn


@contextmanager
def long_transaction(timeout_ms: int | None = None) -> Iterator[psycopg.Connection]:
    """A transaction with an explicit statement timeout (for derive/import work)."""
    ms = timeout_ms or get_settings().db_statement_timeout_ms
    with connection() as conn:
        with conn.transaction():
            conn.execute(f"SET LOCAL statement_timeout = {int(ms)}")
            yield conn


def fetch_all(sql: Any, params: Any = None) -> list[dict]:
    with connection() as conn:
        return conn.execute(sql, params).fetchall()


def fetch_one(sql: Any, params: Any = None) -> dict | None:
    with connection() as conn:
        return conn.execute(sql, params).fetchone()


def execute(sql: Any, params: Any = None) -> int:
    with connection() as conn:
        cur = conn.execute(sql, params)
        return cur.rowcount
