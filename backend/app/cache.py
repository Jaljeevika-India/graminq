"""Answers worked out once per data version (migration 017).

A statistic of a big state takes the small free-plan database seconds to count; the same dashboard is opened
again and again. `cached_json` keeps the JSON answer in api_cache together with the data version it was worked
out at, and reads it back while the version is unchanged. Any change to the data behind it (a survey, a status,
an import, loading a state, an assignment) adds to the version, so a changed answer is never served.

The version is read *before* the answer is worked out: an answer is then never older than its version (it may
already include a newer change, which only means the next reader works it out again).
"""
from __future__ import annotations

import hashlib
import json
import logging
import random
from typing import Any, Callable

import psycopg
from fastapi.encoders import jsonable_encoder
from fastapi.responses import Response

from . import db

log = logging.getLogger("jaljeevika")

MAX_BODY = 512_000          # bigger answers (long lists) are not kept
CLEAN_EVERY = 20            # about one store in CLEAN_EVERY also drops answers of older versions
COMPACT_ABOVE = 200         # data_change rows summed into one above this


def key(kind: str, flt: Any = None, *extra: Any) -> str:
    """Cache key: the endpoint and a hash of everything the answer depends on (filter incl. the user scope)."""
    raw = json.dumps([jsonable_encoder(flt), [jsonable_encoder(e) for e in extra]], sort_keys=True, separators=(",", ":"))
    return f"{kind}:{hashlib.sha256(raw.encode()).hexdigest()}"


def _lookup(k: str) -> dict | None:
    try:
        return db.fetch_one(
            """WITH v AS (SELECT jj_data_version() AS v)
               SELECT v.v, c.body FROM v LEFT JOIN api_cache c ON c.key = %s AND c.version = v.v""", (k,))
    except psycopg.errors.UndefinedTable:
        return None                     # database not migrated yet: work every answer out
    except psycopg.errors.UndefinedFunction:
        return None


def _store(k: str, version: int, body: str) -> None:
    try:
        with db.connection() as conn:
            conn.execute(
                """INSERT INTO api_cache (key, version, body) VALUES (%s, %s, %s)
                   ON CONFLICT (key) DO UPDATE SET version = EXCLUDED.version, body = EXCLUDED.body, created_at = now()""",
                (k, version, body))
            if random.randrange(CLEAN_EVERY) == 0:
                conn.execute("DELETE FROM api_cache WHERE version <> %s", (version,))
                conn.execute(f"SELECT jj_compact_data_change() WHERE (SELECT count(*) FROM data_change) > {COMPACT_ABOVE}")
    except psycopg.Error as e:          # the answer is still correct; keeping it just failed
        log.warning("api_cache store failed: %s", e)


def cached_json(k: str, compute: Callable[[], Any]) -> Response:
    hit = _lookup(k)
    if hit is not None and hit["body"] is not None:
        return Response(hit["body"], media_type="application/json", headers={"X-Cache": "hit"})
    body = json.dumps(jsonable_encoder(compute()), ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    if hit is not None and len(body) <= MAX_BODY:
        _store(k, hit["v"], body)
    return Response(body, media_type="application/json", headers={"X-Cache": "miss"})
