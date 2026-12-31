"""Several states on one database: distances that stay right far from the configured UTM zone, and the
compact form of original attributes (013_multistate.sql, 014_functions_attributes.sql). Needs a migrated
PostGIS database (TEST_DATABASE_URL, as for test_integration.py)."""
import json
import os

import pytest

from app.services.clusters import utm_srid

needs_db = pytest.mark.skipif(not os.environ.get("TEST_DATABASE_URL"), reason="TEST_DATABASE_URL not set")


def test_cluster_planning_measures_in_the_zone_of_the_planned_area():
    assert utm_srid(86.0, 26.1) == 32645          # Bihar: the zone it always used, so its plans are unchanged
    assert utm_srid(83.4, 25.0) == 32644
    assert utm_srid(73.9, 18.5) == 32643          # Pune
    assert utm_srid(78.5, 17.4) == 32644          # Hyderabad
    assert utm_srid(-0.1, 51.5) == 32630 and utm_srid(18.4, -33.9) == 32734
    assert utm_srid(None) is None


@needs_db
@pytest.mark.parametrize("lon, lat", [(73.0, 19.0), (80.5, 21.0), (77.4, 23.2), (85.5, 25.8), (83.4, 25.0)])
def test_distances_are_ground_metres_in_any_state(lon, lat):
    """A 1 km and a 20 km distance measured in Bihar's UTM 45N and divided by jj_dist_scale match the distance on
    the ellipsoid within 0.05 % (without the correction Maharashtra was 2.7 % long)."""
    from app import db
    for dx in (0.01, 0.2):
        r = db.fetch_one(
            """WITH p AS (SELECT ST_SetSRID(ST_MakePoint(%(lon)s, %(lat)s), 4326) AS a,
                                 ST_SetSRID(ST_MakePoint(%(lon)s + %(dx)s, %(lat)s + %(dx)s / 2), 4326) AS b)
               SELECT ST_Distance(ST_Transform(a, 32645), ST_Transform(b, 32645)) AS planar,
                      ST_Distance(a::geography, b::geography) AS ground,
                      jj_dist_scale(ST_LineInterpolatePoint(ST_MakeLine(a, b), 0.5), 32645) AS k FROM p""",
            {"lon": lon, "lat": lat, "dx": dx})
        assert r["planar"] / r["k"] == pytest.approx(r["ground"], rel=5e-4), (lon, lat, dx, r)
    other = db.fetch_one("SELECT jj_dist_scale(ST_SetSRID(ST_MakePoint(73, 19), 4326), 7755) AS k")["k"]
    assert other == 1                               # not a UTM system: no correction


ROW = {"source_id": "139060", "source_name": None, "source_type": "Tank/Pond", "area": 0.164926579418802,
       "lat": 26.2344103275, "lon": 87.8374859325}
# raw JSON text, so number formatting (139060.0, 2.50) is part of what must come back
CASES = [
    # the usual SAC row: id, type, area, lat / long equal to the row's columns
    '{"id2": 139060, "Name": "Tank/Pond", "area_ha": 0.164926579418802, "lat": 26.2344103275, "long": 87.8374859325,'
    ' "aqveg": "Yes", "turbidity": "Moderate", "objectid_1": 139060.0, "shape_length": 180.220122838308}',
    # equal text, other type: a string "139060" against the same column comes back as a string
    '{"id2": "139060", "Name": "Tank/Pond", "aqveg": "No"}',
    # equal number written differently: kept with the row, so it comes back written the same way
    '{"id2": 139060.0, "area_ha": 0.16492657941880200, "lat": "26.2344103275", "aqveg": null, "remarks": ""}',
    # nested values, keys absent
    '{"geom_note": {"a": [1, 2.50]}, "aqveg": "Yes"}',
    '{}',
]


@needs_db
@pytest.mark.parametrize("attrs", CASES)
def test_compact_attributes_rebuild_exactly(attrs):
    from app import db
    keys, pairs = ["aqveg", "turbidity", "Name"], {"id2": "source_id", "Name": "source_type", "area_ha": "source_area_ha",
                                                   "lat": "source_lat", "long": "source_lon"}
    p = {"full": attrs, "keys": keys, "pairs": json.dumps(pairs), **ROW}
    with db.connection() as conn:
        with conn.transaction(force_rollback=True):
            ds = conn.execute("""INSERT INTO dataset (name, category, status, metadata)
                                 VALUES ('attr test', 'waterbody', 'processed', '{"constant_attributes": {"state": "X"}}')
                                 RETURNING id""").fetchone()["id"]
            e = conn.execute("""SELECT profile, attrs::text, cols::text, rest::text
                                FROM jj_wb_encode(%(full)s::jsonb, %(keys)s, %(pairs)s::jsonb, %(source_id)s,
                                    %(source_name)s, %(source_type)s, %(area)s, %(lat)s, %(lon)s)""", p).fetchone()
            conn.execute("INSERT INTO attr_profile (dataset_id, id, attrs, cols) VALUES (%s, %s, %s::jsonb, %s::jsonb)",
                         (ds, e["profile"], e["attrs"], e["cols"]))
            r = conn.execute("""SELECT jj_wb_attributes(%(ds)s, %(prof)s, %(rest)s::jsonb, %(source_id)s, %(source_name)s,
                                       %(source_type)s, %(area)s, %(lat)s, %(lon)s)::text AS back,
                                       ('{"state": "X"}'::jsonb || %(full)s::jsonb)::text AS want""",
                                {**p, "ds": ds, "prof": e["profile"], "rest": e["rest"]}).fetchone()
    assert r["back"] == r["want"]                   # the same text, not only equal values
    if attrs == CASES[0]:
        assert set(json.loads(e["rest"])) == {"objectid_1", "shape_length"}   # only what is unique stays with the row


@needs_db
def test_profile_ids_are_the_same_in_every_database():
    from app import db
    sql = """SELECT profile FROM jj_wb_encode(%s::jsonb, ARRAY['aqveg'], '{"id2": "source_id"}', '1', NULL, NULL,
                                              NULL, NULL, NULL)"""
    a = db.fetch_one(sql, ('{"aqveg": "Yes", "id2": 1}',))["profile"]
    b = db.fetch_one(sql, ('{"id2": 1, "aqveg": "Yes", "x": 5}',))["profile"]
    c = db.fetch_one(sql, ('{"aqveg": "No", "id2": 1}',))["profile"]
    assert a == b != c                              # the profile's content decides the id, the row's own part does not
