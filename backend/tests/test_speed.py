"""Without a database: the cache key, which filters the cluster grid answers, the busy-database answer."""
import asyncio

import psycopg
from psycopg_pool import PoolTimeout

from app import cache
from app.filters import NearFilter, WaterbodyFilter
from app.main import db_down
from app.services import tiles


def test_cache_key_covers_everything_the_answer_depends_on():
    base = WaterbodyFilter(state=[1], district=[2])
    assert cache.key("stats", base) == cache.key("stats", WaterbodyFilter(district=[2], state=[1]))
    others = [WaterbodyFilter(state=[1], district=[3]), WaterbodyFilter(state=[1], district=[2], assigned_to=7),
              WaterbodyFilter(state=[1], district=[2], near=[NearFilter(category="river", within_m=500)]),
              WaterbodyFilter(state=[1], district=[2], survey=["surveyed"]), WaterbodyFilter(state=[1])]
    keys = {cache.key("stats", f) for f in others} | {cache.key("stats", base)}
    assert len(keys) == len(others) + 1              # a field worker's numbers are never someone else's
    assert cache.key("stats", base) != cache.key("by-type", base)
    assert cache.key("breakdown", base, None) != cache.key("breakdown", base, "village")
    big = WaterbodyFilter(polygon={"type": "Polygon", "coordinates": [[[i / 1000, 0] for i in range(5000)]]})
    assert len(cache.key("stats", big)) < 100        # a drawn polygon does not make a huge key


def test_only_state_district_block_filters_use_the_grid():
    assert tiles._grid_filter(WaterbodyFilter()) == ("TRUE", {})
    cond, params = tiles._grid_filter(WaterbodyFilter(state=[1], block=[5, 6]))
    assert cond == "g.state_id = ANY(%(g_state)s::int[]) AND g.block_id = ANY(%(g_block)s::int[])"
    assert params == {"g_state": [1], "g_block": [5, 6]}
    for f in (WaterbodyFilter(village=[1]), WaterbodyFilter(panchayat=[1]), WaterbodyFilter(state=[1], datasets=[2]),
              WaterbodyFilter(state=[1], area_min=1), WaterbodyFilter(assigned_to=3), WaterbodyFilter(cluster=4),
              WaterbodyFilter(ids=[1, 2]), WaterbodyFilter(q="tank")):
        assert tiles._grid_filter(f) is None, f


def test_busy_database_asks_to_retry_and_never_blames_the_settings():
    r = asyncio.run(db_down(None, PoolTimeout("couldn't get a connection after 20.00 sec")))
    assert r.status_code == 503 and r.headers["retry-after"] == "3" and b"busy" in r.body
    r = asyncio.run(db_down(None, psycopg.OperationalError("connection refused")))
    assert r.status_code == 503 and b"DATABASE_URL" not in r.body
