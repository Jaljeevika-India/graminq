"""Dashboard analytics against a real PostGIS database (skipped without TEST_DATABASE_URL).

A small world: one state, two districts, three blocks, four villages and water bodies whose numbers are known by
construction. The same questions are asked of the pre-aggregated summary and of the live count (an attribute filter
that every pond passes forces the live count) and must give the same answer; the cluster job runs end to end.

        V1      V2    |    V3      V4
    ----------------------------------      V1: 5 ponds + one that crosses into V2 (counted in V1, area 7 : 3)
    D1: block B1      |  D2: B2a    B2b     V2: 2 ponds        V3: 3 ponds        V4: none
"""
import os
import sys
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(not os.environ.get("TEST_DATABASE_URL"), reason="TEST_DATABASE_URL not set")
ROOT = Path(__file__).resolve().parents[2]
ACRES = 2.4710538146716534

W, M1, M2, M3, E, S, N = 85.00, 85.05, 85.10, 85.15, 85.20, 25.50, 25.70
MID = 85.10                       # district border


def poly(x0, y0, x1, y1):
    return {"type": "Polygon", "coordinates": [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]}


def pond(x, y, side):
    return poly(x, y, x + side, y + side)


def tile_xy(z, lon, lat):
    import math
    n = 2 ** z
    return int((lon + 180) / 360 * n), int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)


@pytest.fixture(scope="module")
def client():
    import subprocess
    subprocess.run([sys.executable, str(ROOT / "backend" / "migrate.py"), "--database-url", os.environ["TEST_DATABASE_URL"],
                    "--admin-email", "test-admin@example.org", "--admin-password", "test-password-123"], check=True)
    from fastapi.testclient import TestClient

    from app.main import app
    c = TestClient(app)
    tok = c.post("/api/auth/login", json={"email": "test-admin@example.org", "password": "test-password-123"}).json()["token"]
    c.headers["Authorization"] = f"Bearer {tok}"
    created = []

    def upload(name, category, features, mapping, admin_level=None):
        r = c.post("/api/datasets/upload", json={"name": name, "category": category, "admin_level": admin_level,
                                                 "field_mapping": mapping, "features_detected": len(features)})
        assert r.status_code == 201, r.text
        ids = r.json()
        created.append(ids["dataset_id"])
        r = c.post(f"/api/datasets/{ids['dataset_id']}/features",
                   json={"job_id": ids["job_id"], "srid": 4326,
                         "features": [{"i": i + 1, "p": f[0], "g": f[1]} for i, f in enumerate(features)]})
        assert r.status_code == 200, r.text
        fin = c.post(f"/api/datasets/{ids['dataset_id']}/finish", json={"job_id": ids["job_id"], "status": "complete"})
        assert fin.status_code == 200, fin.text
        return ids["dataset_id"]
    c.upload = upload

    nm = {"name_field": "n"}
    upload("AN state", "admin", [({"n": "ANState"}, poly(W, S, E, N))], nm, "state")
    upload("AN districts", "admin", [({"n": "AN-D1"}, poly(W, S, MID, N)), ({"n": "AN-D2"}, poly(MID, S, E, N))], nm, "district")
    upload("AN blocks", "admin", [({"n": "AN-B1"}, poly(W, S, MID, N)), ({"n": "AN-B2a"}, poly(MID, S, M3, N)),
                                  ({"n": "AN-B2b"}, poly(M3, S, E, N))], nm, "block")
    upload("AN villages", "admin", [({"n": "AN-V1"}, poly(W, S, M1, N)), ({"n": "AN-V2"}, poly(M1, S, M2, N)),
                                    ({"n": "AN-V3"}, poly(M2, S, M3, N)), ({"n": "AN-V4"}, poly(M3, S, E, N))], nm, "village")
    wbs = [
        # V1: five ponds ...
        ({"id": "P1"}, pond(85.010, 25.51, 0.001)), ({"id": "P2"}, pond(85.012, 25.52, 0.001)),
        ({"id": "P3"}, pond(85.020, 25.53, 0.002)), ({"id": "P4"}, pond(85.030, 25.54, 0.003)),
        ({"id": "P5"}, pond(85.040, 25.55, 0.001)),
        # ... and one across the V1 / V2 border (7 : 3), whose centre is in V1
        ({"id": "X12"}, poly(M1 - 0.0007, 25.58, M1 + 0.0003, 25.581)),
        # V2
        ({"id": "Q1"}, pond(85.060, 25.52, 0.002)), ({"id": "Q2"}, pond(85.070, 25.54, 0.003)),
        # V3: one big, two small
        ({"id": "R1"}, pond(85.110, 25.55, 0.005)), ({"id": "R2"}, pond(85.120, 25.56, 0.001)),
        ({"id": "R3"}, pond(85.130, 25.57, 0.001)),
    ]
    c.wb_ds = upload("AN water bodies", "waterbody", wbs, {"id_field": "id"})
    c.state = next(u["id"] for u in c.get("/api/states").json() if u["name"] == "ANState")
    c.districts = {u["name"]: u["id"] for u in c.get(f"/api/districts?state_id={c.state}").json()}
    c.blocks = {u["name"]: u["id"] for u in c.get(f"/api/blocks?state_id={c.state}").json()}
    c.villages = {}
    for d in c.districts.values():
        c.villages.update({u["name"]: u["id"] for u in c.get(f"/api/villages?district_id={d}").json()})
    c.ids = {r["source_id"]: r["id"] for r in c.get(f"/api/water-bodies?datasets={c.wb_ds}&limit=50").json()["items"]}
    assert c.post("/api/analytics/refresh").status_code == 200
    yield c
    for ds in created:
        c.delete(f"/api/datasets/{ds}")


def locs(c, level="village", extra="", limit=500):
    """(the page size is part of the cache key: a test that must not be served an answer kept earlier asks for another)"""
    r = c.get(f"/api/analytics/locations?state={c.state}&loc_level={level}&limit={limit}{('&' + extra) if extra else ''}")
    assert r.status_code == 200, r.text
    return r.json()


def by_name(data):
    return {r["name"]: r for r in data["rows"]}


# a filter every pond passes: the numbers then come from a live count instead of the summary
LIVE = "area_min=0"


# ---------------------------------------------------------------------------
# the numbers
# ---------------------------------------------------------------------------
def test_villages_are_counted_once_and_a_border_pond_shares_its_area(client):
    d = locs(client)
    v = by_name(d)
    assert d["strategy"] == "summary"
    assert {k: x["water_bodies"] for k, x in v.items()} == {"AN-V1": 6, "AN-V2": 2, "AN-V3": 3}      # V4 has none: not listed
    x = client.get(f"/api/water-bodies/{client.ids['X12']}").json()
    splits = {s["name"]: s["area_ha"] for s in x["splits"] if s["level"] == "village"}
    own = {n: client.get(f"/api/water-bodies?datasets={client.wb_ds}&village={client.villages[n]}&limit=50").json()["items"]
           for n in ("AN-V1", "AN-V2")}
    a1 = sum(i["area_ha"] for i in own["AN-V1"] if i["source_id"] != "X12")
    a2 = sum(i["area_ha"] for i in own["AN-V2"])
    assert v["AN-V1"]["area_ha"] == pytest.approx(a1 + splits["AN-V1"], rel=1e-3)
    assert v["AN-V2"]["area_ha"] == pytest.approx(a2 + splits["AN-V2"], rel=1e-3)
    assert splits["AN-V1"] / (splits["AN-V1"] + splits["AN-V2"]) == pytest.approx(0.7, abs=0.02)
    # nothing is lost or counted twice: the villages add up to the whole
    total = client.get(f"/api/water-bodies/stats?datasets={client.wb_ds}").json()
    assert sum(r["water_bodies"] for r in d["rows"]) == total["total"] == 11
    assert sum(r["area_ha"] for r in d["rows"]) == pytest.approx(total["total_area_ha"], rel=1e-3)
    assert v["AN-V1"]["area_acres"] == pytest.approx(v["AN-V1"]["area_ha"] * ACRES)
    assert v["AN-V1"]["avg_area_acres"] == pytest.approx(v["AN-V1"]["area_acres"] / 6)
    assert (v["AN-V1"]["state"], v["AN-V1"]["district"], v["AN-V1"]["block"]) == ("ANState", "AN-D1", "AN-B1")
    assert v["AN-V1"]["lon"] and v["AN-V1"]["lat"] and len(v["AN-V1"]["bbox"]) == 4


def test_the_summary_and_the_live_count_agree(client):
    for level in ("village", "block", "district", "state"):
        fast, live = locs(client, level), locs(client, level, LIVE)
        assert (fast["strategy"], live["strategy"]) == ("summary", "live"), level
        assert len(fast["rows"]) == len(live["rows"]) > 0
        assert fast["total"] == live["total"] and fast["scope"]["water_bodies"] == live["scope"]["water_bodies"]
        for a, b in zip(sorted(fast["rows"], key=lambda r: r["id"]), sorted(live["rows"], key=lambda r: r["id"])):
            assert (a["id"], a["name"], a["water_bodies"]) == (b["id"], b["name"], b["water_bodies"]), level
            assert a["area_ha"] == pytest.approx(b["area_ha"], rel=1e-9), level
            assert (a["villages"], a["blocks"]) == (b["villages"], b["blocks"]), level


def test_higher_levels_add_their_villages_and_blocks(client):
    d = by_name(locs(client, "district"))
    assert d["AN-D1"]["water_bodies"] == 8 and d["AN-D2"]["water_bodies"] == 3
    assert (d["AN-D1"]["villages"], d["AN-D1"]["blocks"]) == (2, 1)           # villages / blocks that hold water bodies
    assert (d["AN-D2"]["villages"], d["AN-D2"]["blocks"]) == (1, 1)           # B2b (and V4) hold none
    st = locs(client, "state")
    assert st["rows"][0]["name"] == "ANState" and st["rows"][0]["water_bodies"] == 11
    assert (st["rows"][0]["villages"], st["rows"][0]["blocks"]) == (3, 2)


# ---------------------------------------------------------------------------
# count criteria
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("crit,expected", [
    ("gte:3", {"AN-V1", "AN-V3"}), ("gte:6", {"AN-V1"}), ("gt:6", set()), ("lte:2", {"AN-V2"}), ("lt:3", {"AN-V2"}),
    ("eq:3", {"AN-V3"}), ("eq:4", set()), ("btw:2:3", {"AN-V2", "AN-V3"}), ("btw:3:6", {"AN-V1", "AN-V3"}),
])
def test_count_criteria_at_village_level(client, crit, expected):
    assert set(by_name(locs(client, extra=f"loc_count={crit}"))) == expected
    assert set(by_name(locs(client, extra=f"loc_count={crit}&{LIVE}"))) == expected          # live count: the same


def test_the_level_decides_what_is_compared(client):
    # no village has 8 ponds, but district D1 has: thresholds are judged per location of the chosen level
    assert by_name(locs(client, extra="loc_count=gte:8")) == {}
    assert set(by_name(locs(client, "district", "loc_count=gte:8"))) == {"AN-D1"}
    assert set(by_name(locs(client, "block", "loc_count=gte:3"))) == {"AN-B1", "AN-B2a"}
    assert set(by_name(locs(client, "state", "loc_count=gte:11"))) == {"ANState"}


# ---------------------------------------------------------------------------
# area criteria (acres first; ha and km2 are the same numbers in another unit)
# ---------------------------------------------------------------------------
def test_area_criteria_in_three_units_agree(client):
    v = by_name(locs(client))
    big = v["AN-V3"]
    assert big["area_acres"] > v["AN-V1"]["area_acres"] > v["AN-V2"]["area_acres"]
    cut_ac = (big["area_acres"] + v["AN-V1"]["area_acres"]) / 2
    for crit in (f"gte:{cut_ac}:ac", f"gte:{cut_ac / ACRES}:ha", f"gte:{cut_ac / ACRES / 100}:km2", f"gte:{cut_ac}"):
        assert set(by_name(locs(client, extra=f"loc_area={crit}"))) == {"AN-V3"}, crit
    assert set(by_name(locs(client, extra=f"loc_area=lt:{cut_ac}"))) == {"AN-V1", "AN-V2"}
    assert set(by_name(locs(client, extra=f"loc_area=btw:{v['AN-V2']['area_acres'] - .01}:{v['AN-V1']['area_acres'] + .01}:ac"))) == {"AN-V1", "AN-V2"}
    assert set(by_name(locs(client, extra=f"loc_area=eq:{round(v['AN-V2']['area_acres'], 2)}:ac"))) == {"AN-V2"}


def test_count_and_area_must_both_hold(client):
    v = by_name(locs(client))
    cut = (v["AN-V3"]["area_acres"] + v["AN-V1"]["area_acres"]) / 2
    assert set(by_name(locs(client, extra=f"loc_count=gte:3&loc_area=gte:{cut}"))) == {"AN-V3"}       # V1 has the ponds, V3 the water
    assert set(by_name(locs(client, extra=f"loc_count=gte:6&loc_area=gte:{cut}"))) == set()
    assert set(by_name(locs(client, extra=f"loc_count=lte:3&loc_area=gte:{cut}"))) == {"AN-V3"}


def test_district_area_is_the_sum_of_its_ponds_not_one_pond(client):
    d = by_name(locs(client, "district"))
    one_big_pond = max(i["area_ha"] for i in client.get(f"/api/water-bodies?datasets={client.wb_ds}&limit=50").json()["items"]) * ACRES
    cut = one_big_pond * 1.05                                  # larger than any single pond, smaller than the D1 total
    assert d["AN-D1"]["area_acres"] > cut
    assert "AN-D1" in by_name(locs(client, "district", f"loc_area=gte:{cut}"))


# ---------------------------------------------------------------------------
# geography
# ---------------------------------------------------------------------------
def test_chosen_places_narrow_the_locations(client):
    d1, d2 = client.districts["AN-D1"], client.districts["AN-D2"]
    r = client.get(f"/api/analytics/locations?district={d1}&loc_level=village").json()
    assert set(by_name(r)) == {"AN-V1", "AN-V2"} and r["scope"]["water_bodies"] == 8
    r = client.get(f"/api/analytics/locations?district={d1},{d2}&loc_level=village&loc_count=gte:3").json()
    assert set(by_name(r)) == {"AN-V1", "AN-V3"}
    r = client.get(f"/api/analytics/locations?block={client.blocks['AN-B2a']}&loc_level=village").json()
    assert set(by_name(r)) == {"AN-V3"}
    r = client.get(f"/api/analytics/locations?village={client.villages['AN-V2']}&loc_level=village").json()
    assert set(by_name(r)) == {"AN-V2"}
    assert r["strategy"] == "summary"
    # a place deeper than the level (districts that hold the chosen block): only a live count can say what is in it
    r = client.get(f"/api/analytics/locations?block={client.blocks['AN-B2a']}&loc_level=district").json()
    assert r["strategy"] == "live" and {x["name"]: x["water_bodies"] for x in r["rows"]} == {"AN-D2": 3}


def test_geography_and_criteria_work_together(client):
    d2 = client.districts["AN-D2"]
    r = client.get(f"/api/analytics/locations?district={d2}&loc_level=village&loc_count=gte:3&loc_area=gte:1").json()
    assert set(by_name(r)) == {"AN-V3"} and r["totals"]["locations"] == 1
    assert r["scope"]["locations"] == 1 and r["totals"]["water_bodies"] == 3


# ---------------------------------------------------------------------------
# table: search, sort, pages, totals
# ---------------------------------------------------------------------------
def test_sort_search_and_pages(client):
    rows = locs(client, extra="sort=count&dir=desc")["rows"]
    assert [r["name"] for r in rows] == ["AN-V1", "AN-V3", "AN-V2"]
    assert [r["name"] for r in locs(client, extra="sort=name&dir=asc")["rows"]] == ["AN-V1", "AN-V2", "AN-V3"]
    assert [r["name"] for r in locs(client, extra="sort=area&dir=asc")["rows"]][0] == "AN-V2"
    assert locs(client, extra="sort=avg&dir=desc")["rows"][0]["name"] == "AN-V3"
    assert [r["name"] for r in locs(client, extra="search=v2")["rows"]] == ["AN-V2"]
    assert {r["name"] for r in locs(client, extra="search=AN-B1")["rows"]} == {"AN-V1", "AN-V2"}        # a parent's name finds its villages
    page = client.get(f"/api/analytics/locations?state={client.state}&loc_level=village&sort=count&limit=2&offset=2").json()
    assert page["total"] == 3 and [r["name"] for r in page["rows"]] == ["AN-V2"] and (page["limit"], page["offset"]) == (2, 2)
    beyond = client.get(f"/api/analytics/locations?state={client.state}&loc_level=village&limit=2&offset=50").json()
    assert beyond["rows"] == [] and beyond["total"] == 3 and beyond["scope"]["water_bodies"] == 11     # totals survive an empty page
    d = locs(client, extra="loc_count=gte:3")
    assert d["totals"] == pytest.approx({**d["totals"], "locations": 2, "water_bodies": 9}) and d["scope"]["locations"] == 3
    assert d["totals"]["villages"] == 2 and d["criteria"] == "villages with at least 3 water bodies"


def test_a_level_without_boundaries_says_so(client):
    r = locs(client, "panchayat", "loc_count=gte:1")
    assert r["rows"] == [] and r["level_available"] is False
    assert locs(client)["level_available"] is True


def test_answers_are_kept_per_data_version(client):
    url = f"/api/analytics/locations?state={client.state}&loc_level=village&loc_count=gte:3&limit=7"
    first, second = client.get(url), client.get(url)
    assert first.json() == second.json() and second.headers["x-cache"] == "hit"
    assert "server-timing" in second.headers


# ---------------------------------------------------------------------------
# requests that must be refused
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("query,message", [
    ("loc_count=min:5", "unknown condition"), ("loc_count=btw:50:10", "larger than the maximum"),
    ("loc_count=gte:-1", "cannot be negative"), ("loc_count=gte:x", "not a number"), ("loc_area=gte:5:acre", "unknown unit"),
    ("loc_level=country", "Aggregation level"), ("sort=zzz", "Sort by"), ("dir=up", "asc or desc"),
    ("limit=0", "limit must be"), ("limit=99999", "limit must be"), ("offset=-1", "offset 0 or more"), ("limit=abc", "whole number"),
])
def test_bad_requests_get_a_message(client, query, message):
    r = client.get(f"/api/analytics/locations?state={client.state}&{query}")
    assert r.status_code == 422 and message in r.text, r.text


def test_only_analysts_and_admins(client):
    from fastapi.testclient import TestClient

    from app.main import app
    client.post("/api/users", json={"email": "an-field@example.org", "full_name": "FW", "role": "field", "password": "fieldpass123"})
    fw = TestClient(app)
    fw.headers["Authorization"] = "Bearer " + fw.post("/api/auth/login", json={"email": "an-field@example.org", "password": "fieldpass123"}).json()["token"]
    for path in ("/api/analytics/locations", "/api/analytics/status", "/api/analytics/cluster-jobs", "/api/tiles/analytics/8/1/1.pbf"):
        assert fw.get(path).status_code == 403, path
    assert fw.post("/api/analytics/refresh").status_code == 403
    assert TestClient(app).get("/api/analytics/locations").status_code == 401


# ---------------------------------------------------------------------------
# the criteria as a filter on water bodies: the map, the list, the statistics
# ---------------------------------------------------------------------------
def test_criteria_filter_the_water_bodies_themselves(client):
    base = f"datasets={client.wb_ds}&state={client.state}"
    allwb = client.get(f"/api/water-bodies/stats?{base}").json()
    some = client.get(f"/api/water-bodies/stats?{base}&loc_level=village&loc_count=gte:3").json()
    assert (allwb["total"], some["total"]) == (11, 9)                  # ponds of V1 and V3 only
    lst = client.get(f"/api/water-bodies?{base}&loc_level=village&loc_count=gte:3&limit=50").json()
    assert {i["source_id"] for i in lst["items"]} == {"P1", "P2", "P3", "P4", "P5", "X12", "R1", "R2", "R3"}
    assert client.get(f"/api/water-bodies/stats?{base}&loc_level=village&loc_count=gte:3&survey=not_surveyed").json()["total"] == 9   # live path
    none = client.get(f"/api/water-bodies/stats?{base}&loc_level=village&loc_count=gte:99").json()
    assert none["total"] == 0


def test_criteria_follow_the_pond_filters_when_the_summary_cannot(client):
    # "villages with at least 2 ponds of 1.5 ha or more": the ponds are filtered first, then counted per village.
    # Ponds that big: P3 (4.4 ha) and P4 (10 ha) in V1, Q1 and Q2 in V2, R1 in V3.
    r = locs(client, extra="area_min=1.5&loc_count=gte:2")
    assert r["strategy"] == "live"
    assert {k: x["water_bodies"] for k, x in by_name(r).items()} == {"AN-V1": 2, "AN-V2": 2}
    assert by_name(locs(client, extra="area_min=1.5&loc_count=gte:3")) == {}
    assert locs(client, extra="area_min=1.5")["scope"]["water_bodies"] == 5          # the ponds that pass the filter, all villages


# ---------------------------------------------------------------------------
# the summary keeps itself honest
# ---------------------------------------------------------------------------
def test_surveys_do_not_make_the_summary_stale_but_new_water_bodies_do(client):
    from app import db
    from app.services import analytics
    assert client.get("/api/analytics/status").json()["summary"]["fresh"] is True
    db.execute("UPDATE waterbody SET survey_status = 'surveyed' WHERE id = %s", (client.ids["P1"],))
    try:
        assert analytics.summary_fresh() is True                           # a survey changes no count
        extra = client.upload("AN extra", "waterbody", [({"id": "Z1"}, pond(85.015, 25.56, 0.001)),
                                                         ({"id": "Z2"}, pond(85.017, 25.57, 0.001))], {"id": "id"})
        try:
            assert client.get("/api/analytics/status").json()["summary"]["fresh"] is False
            stale = locs(client, limit=499)
            assert stale["strategy"] == "live" and by_name(stale)["AN-V1"]["water_bodies"] == 8      # never a wrong answer, only a slower one
            r = client.post("/api/analytics/refresh?if_stale=1").json()
            assert r["rebuilt"] is True and r["summary"]["fresh"] is True
            fresh = locs(client, limit=498)
            assert fresh["strategy"] == "summary" and by_name(fresh)["AN-V1"]["water_bodies"] == 8
            assert client.post("/api/analytics/refresh?if_stale=1").json()["rebuilt"] is False     # nothing to do the second time
        finally:
            client.delete(f"/api/datasets/{extra}")
        gone = locs(client, limit=497)
        assert gone["strategy"] == "live" and by_name(gone)["AN-V1"]["water_bodies"] == 6          # deleting them is a change too
        assert client.post("/api/analytics/refresh").status_code == 200
        assert locs(client, limit=496)["strategy"] == "summary"
    finally:
        db.execute("UPDATE waterbody SET survey_status = 'not_surveyed' WHERE id = %s", (client.ids["P1"],))


# ---------------------------------------------------------------------------
# map tiles of the qualifying locations
# ---------------------------------------------------------------------------
def test_tiles_hold_the_qualifying_locations(client):
    import mvt
    q = f"state={client.state}&loc_level=village&loc_count=gte:3"
    z = 8                                                       # villages are points below zoom 9
    x, y = tile_xy(z, 85.1, 25.6)
    t = client.get(f"/api/tiles/analytics/{z}/{x}/{y}.pbf?{q}")
    assert t.status_code == 200 and t.headers["content-type"].startswith("application/vnd.mapbox-vector-tile")
    pts = {p["name"]: p for p in mvt.decode(t.content)["points"]}
    assert set(pts) == {"AN-V1", "AN-V3"} and pts["AN-V1"]["count"] == 6 and pts["AN-V3"]["count"] == 3
    assert pts["AN-V1"]["acres"] > 0 and pts["AN-V1"]["district"] == "AN-D1"
    z = 12                                                      # polygons from zoom 9
    x, y = tile_xy(z, 85.02, 25.55)
    polys = mvt.decode(client.get(f"/api/tiles/analytics/{z}/{x}/{y}.pbf?{q}").content)
    assert {p["name"] for p in polys["locations"]} == {"AN-V1"}
    live = mvt.decode(client.get(f"/api/tiles/analytics/{8}/{tile_xy(8, 85.1, 25.6)[0]}/{tile_xy(8, 85.1, 25.6)[1]}.pbf?{q}&survey=not_surveyed").content)
    assert {p["name"] for p in live["points"]} == {"AN-V1", "AN-V3"}
    # the water body tiles obey the same criteria: V2's ponds (Q1 lies in this tile) are left out
    wb = mvt.decode(client.get(f"/api/tiles/waterbodies/12/{x}/{y}.pbf?{q}&datasets={client.wb_ds}").content)
    ids = {p["id"] for p in wb["points"]}
    assert ids and ids <= {client.ids[k] for k in ("P1", "P2", "P3", "P4", "P5", "X12")}
    unfiltered = mvt.decode(client.get(f"/api/tiles/waterbodies/12/{x}/{y}.pbf?datasets={client.wb_ds}").content)
    assert client.ids["Q1"] in {p["id"] for p in unfiltered["points"]}
    assert client.get("/api/tiles/analytics/99/0/0.pbf").status_code == 400


# ---------------------------------------------------------------------------
# cluster jobs
# ---------------------------------------------------------------------------
RULES = "radius_m=5000&min_size=3&max_size=10&within=village"


def new_job(client, query, name="AN job"):
    return client.post(f"/api/analytics/cluster-jobs?{query}", json={"name": name})


def test_a_cluster_job_runs_in_parts_and_leaves_an_ordinary_plan(client):
    from app.services import analytics_jobs as jobs
    r = new_job(client, f"state={client.state}&loc_level=village&loc_count=gte:3&{RULES}")
    assert r.status_code == 202, r.text
    job = r.json()
    assert job["status"] == "queued" and job["progress"]["parts_total"] == 2 and job["progress"]["percent"] == 0     # D1 and D2
    assert job["input_count"] == 9 and job["eligible_units"] == 2 and job["criteria"] == "in villages with at least 3 water bodies"
    assert jobs._step(job["id"]) == "more"                                     # one part by hand: progress is kept
    mid = client.get(f"/api/analytics/cluster-jobs/{job['id']}").json()
    assert mid["status"] == "running" and mid["progress"]["parts_done"] == 1 and mid["progress"]["percent"] == 50 and mid["plan_id"]
    done = client.post(f"/api/analytics/cluster-jobs/{job['id']}/run").json()
    assert done["status"] == "completed" and done["progress"]["percent"] == 100 and done["errors"] == []
    assert (done["cluster_count"], done["clustered"], done["unclustered"], done["input_count"]) == (2, 9, 0, 9)
    plan = client.get(f"/api/cluster-plans/{done['plan_id']}").json()
    assert plan["status"] == "draft" and len(plan["clusters"]) == 2 and plan["input_count"] == 9
    assert sorted(c["wb_count"] for c in plan["clusters"]) == [3, 6]
    assert "in villages with at least 3 water bodies" in plan["criteria"]
    assert sum(c["total_area_ha"] for c in plan["clusters"]) == pytest.approx(done["area_ha"])
    again = client.post(f"/api/analytics/cluster-jobs/{job['id']}/run").json()                 # repeating does no work twice
    assert again["status"] == "completed" and len(client.get(f"/api/cluster-plans/{done['plan_id']}").json()["clusters"]) == 2
    assert any(j["id"] == job["id"] for j in client.get("/api/analytics/cluster-jobs").json())
    assert client.get(f"/api/analytics/cluster-jobs/{job['id']}?parts=1").json()["parts"][0]["status"] == "done"
    # the plan works like any other: a cluster can be assigned to a field worker
    me = client.get("/api/auth/me").json()
    c0 = plan["clusters"][0]["id"]
    assert client.post(f"/api/clusters/{c0}/assign", json={"user_id": me["id"]}).status_code == 200
    client.delete(f"/api/cluster-plans/{done['plan_id']}")


def test_clusters_below_the_minimum_combined_area_are_dropped(client):
    v = by_name(locs(client))
    cut_ac = (v["AN-V3"]["area_acres"] + v["AN-V1"]["area_acres"]) / 2                         # V1's cluster is under it, V3's over
    r = new_job(client, f"state={client.state}&loc_level=village&loc_count=gte:3&{RULES}&min_area_acres={cut_ac}")
    assert r.status_code == 202, r.text
    done = client.post(f"/api/analytics/cluster-jobs/{r.json()['id']}/run").json()
    assert (done["cluster_count"], done["clustered"], done["unclustered"]) == (1, 3, 6)
    pv = client.get(f"/api/cluster-plans/preview?state={client.state}&loc_level=village&loc_count=gte:3&{RULES}"
                    f"&min_area_ha={cut_ac / ACRES}").json()
    assert pv["cluster_count"] == 1 and pv["unclustered_area"] == 6 and {i["why"] for i in pv["unclustered_items"]} == {"area"}
    client.delete(f"/api/cluster-plans/{done['plan_id']}")


def test_a_job_can_be_cancelled(client):
    job = new_job(client, f"state={client.state}&{RULES}").json()
    assert client.post(f"/api/analytics/cluster-jobs/{job['id']}/cancel").json()["status"] == "cancelled"
    after = client.post(f"/api/analytics/cluster-jobs/{job['id']}/run").json()
    assert after["status"] == "cancelled" and after["progress"]["parts_done"] == 0 and after["plan_id"] is None


@pytest.mark.parametrize("query,message", [
    ("loc_level=village&loc_count=gte:3", "Choose at least one state"),
    ("STATE&loc_level=state&loc_count=gte:3", "inside a state"),
    ("STATE&loc_level=village&loc_count=gte:99", "meets the criteria"),
    ("STATE&loc_level=village&loc_count=gte:3&radius_m=5", "radius_m"),
    ("STATE&loc_level=village&loc_count=gte:3&min_size=10&max_size=5", "max_size"),
    ("STATE&loc_count=gte:x", "not a number"),
    ("STATE&loc_level=village&loc_count=gte:3&min_area_acres=abc", "min_area_acres"),
])
def test_a_job_that_cannot_work_is_refused_with_a_reason(client, query, message):
    r = new_job(client, query.replace("STATE", f"state={client.state}"))
    assert r.status_code == 422 and message in r.text, r.text


def test_unknown_jobs(client):
    assert client.post("/api/analytics/cluster-jobs/999999/run").status_code == 404
    assert client.post("/api/analytics/cluster-jobs/999999/cancel").status_code == 404
    assert client.get("/api/analytics/cluster-jobs/999999").status_code == 404


def test_status_reports_how_the_queries_behaved(client):
    # (deleting a cluster plan runs a DELETE on waterbody that matches no row; a statement trigger still fires, so the
    # summary may be marked out of date for nothing: the answers stay right and the Dashboard rebuilds it in the background)
    assert client.post("/api/analytics/refresh?if_stale=1").status_code == 200
    locs(client)
    st = client.get("/api/analytics/status").json()
    assert st["summary"]["fresh"] is True and st["summary"]["by_level"]["village"]["locations"] >= 3
    assert st["summary"]["build_ms"] is not None and st["panchayats_loaded"] is False
    assert st["timings"]["by_kind"]["locations"]["n"] >= 1 and st["timeout_ms"] > 0

# ---------------------------------------------------------------------------
# found in review: how a job is worked, and what a failing request must not do
# ---------------------------------------------------------------------------
def make_job(client):
    r = new_job(client, f"state={client.state}&loc_level=village&loc_count=gte:3&{RULES}")
    assert r.status_code == 202, r.text
    return r.json()["id"]


def job_view(client, jid):
    return client.get(f"/api/analytics/cluster-jobs/{jid}?parts=1").json()


def test_a_part_is_claimed_by_one_runner_and_stored_with_its_claim(client):
    from app.services import analytics_jobs as jobs
    jid = make_job(client)
    (s1, c1), (s2, c2), (s3, c3) = jobs._claim(jid), jobs._claim(jid), jobs._claim(jid)
    assert (s1, s2, s3) == ("claimed", "claimed", "busy") and {c1["idx"], c2["idx"]} == {0, 1}      # two parts, never the same one twice
    assert [p["status"] for p in job_view(client, jid)["parts"]] == ["working", "working"]
    assert all("token" not in p for p in job_view(client, jid)["parts"])                          # claims are not shown
    res1 = jobs._plan_part(c1["job"], c1["job"]["parts"][c1["idx"]])
    assert jobs._finish(jid, c1["idx"], "not-my-claim", res1, 1) == "discarded"                  # only the claim holder may store it
    assert jobs._finish(jid, c1["idx"], c1["token"], res1, 1) == "more"
    res2 = jobs._plan_part(c2["job"], c2["job"]["parts"][c2["idx"]])
    assert jobs._finish(jid, c2["idx"], c2["token"], res2, 1) == "finished"                     # the last part closes the job
    done = job_view(client, jid)
    assert done["status"] == "completed" and done["cluster_count"] == 2 and done["progress"]["parts_done"] == 2
    client.delete(f"/api/cluster-plans/{done['plan_id']}")


def test_cancel_does_not_wait_for_a_part_and_the_part_is_then_discarded(client):
    import time
    from app.services import analytics_jobs as jobs
    jid = make_job(client)
    state, c = jobs._claim(jid)
    assert state == "claimed"
    t0 = time.perf_counter()
    assert client.post(f"/api/analytics/cluster-jobs/{jid}/cancel").json()["status"] == "cancelled"
    assert time.perf_counter() - t0 < 2                                                         # nothing is locked while a part is planned
    res = jobs._plan_part(c["job"], c["job"]["parts"][c["idx"]])
    assert jobs._finish(jid, c["idx"], c["token"], res, 1) == "discarded"
    after = job_view(client, jid)
    assert after["status"] == "cancelled" and after["plan_id"] is None and after["progress"]["parts_done"] == 0


def test_a_claim_that_was_never_finished_is_taken_over(client, monkeypatch):
    from app.services import analytics_jobs as jobs
    jid = make_job(client)
    monkeypatch.setattr(jobs, "CLAIM_TTL_S", 0)
    _, c1 = jobs._claim(jid)
    _, c2 = jobs._claim(jid)
    state, c3 = jobs._claim(jid)
    assert state == "claimed" and c3["token"] not in (c1["token"], c2["token"])                  # a runner that never came back
    res = jobs._plan_part(c3["job"], c3["job"]["parts"][c3["idx"]])
    old = c1 if c3["idx"] == c1["idx"] else c2
    assert jobs._finish(jid, old["idx"], old["token"], res, 1) == "discarded"                   # ... and its late answer is refused
    assert jobs._finish(jid, c3["idx"], c3["token"], res, 1) in ("more", "finished")
    client.post(f"/api/analytics/cluster-jobs/{jid}/cancel")
    plan = job_view(client, jid)["plan_id"]
    if plan:
        client.delete(f"/api/cluster-plans/{plan}")


def test_a_database_error_leaves_the_job_runnable(client, monkeypatch):
    import psycopg
    from app.services import analytics_jobs as jobs
    jid = make_job(client)
    real, calls = jobs.svc.compute, {"n": 0}

    def flaky(flt, p, summary=False):
        calls["n"] += 1
        if calls["n"] == 1:
            raise psycopg.OperationalError("connection dropped")
        return real(flt, p, summary)
    monkeypatch.setattr(jobs.svc, "compute", flaky)
    with pytest.raises(psycopg.OperationalError):
        jobs.run(jid)
    mid = job_view(client, jid)
    assert mid["status"] in ("queued", "running") and [p["status"] for p in mid["parts"]][0] == "pending"   # given back, not lost
    done = client.post(f"/api/analytics/cluster-jobs/{jid}/run").json()                          # "Resume" works
    assert done["status"] == "completed" and done["cluster_count"] == 2
    client.delete(f"/api/cluster-plans/{done['plan_id']}")


def test_an_unexpected_error_fails_the_part_not_the_job(client, monkeypatch):
    from app.services import analytics_jobs as jobs
    jid = make_job(client)
    real, calls = jobs.svc.compute, {"n": 0}

    def broken(flt, p, summary=False):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("something nobody planned for")
        return real(flt, p, summary)
    monkeypatch.setattr(jobs.svc, "compute", broken)
    done = client.post(f"/api/analytics/cluster-jobs/{jid}/run").json()
    assert done["status"] == "completed" and done["cluster_count"] == 1                          # the other district was planned
    assert len(done["errors"]) == 1 and "Unexpected error" in done["errors"][0]["error"]
    client.delete(f"/api/cluster-plans/{done['plan_id']}")


def test_planning_in_parts_refuses_criteria_it_could_not_judge_whole(client):
    for path in ("preview", "parts"):
        r = client.get(f"/api/cluster-plans/{path}?state={client.state}&loc_level=district&loc_count=gte:3")
        assert r.status_code == 422 and "Criteria judged per district" in r.text and "Cluster generation" in r.text, (path, r.text)
    assert client.get(f"/api/cluster-plans/parts?state={client.state}&loc_level=village&loc_count=gte:3").status_code == 200


def test_requests_for_the_same_count_at_once_share_one_answer(client):
    """Ten tiles ask for the same live count together: one counts, the rest wait without holding a connection (the pool has
    four), then all read its answer."""
    from concurrent.futures import ThreadPoolExecutor

    from app.filters import WaterbodyFilter
    from app.services import analytics
    flt = WaterbodyFilter.from_params({"state": str(client.state), "survey": "not_surveyed", "loc_level": "village", "loc_count": "gte:2"})
    base = flt.model_copy(update={"loc": None})
    with ThreadPoolExecutor(10) as ex:
        keys = list(ex.map(lambda _: analytics.ensure_eligible(base, flt.loc), range(10)))
    assert len(set(keys)) == 1
