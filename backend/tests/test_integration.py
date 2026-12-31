"""End-to-end tests against a real PostGIS database (skipped without TEST_DATABASE_URL).

Builds a tiny synthetic world with two districts, one road and water bodies,
including the brief's cross-boundary example (10 ha = 7 ha in A + 3 ha in B),
then exercises the API exactly as the frontend does.

Use a disposable database — the tests create and delete their own datasets.
"""
import os
import subprocess
import sys
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(not os.environ.get("TEST_DATABASE_URL"), reason="TEST_DATABASE_URL not set")
ROOT = Path(__file__).resolve().parents[2]

# Two districts side by side near Patna (lon 85.0–85.1, lat 25.5–25.6), split at lon 85.05.
# Metric sizes are computed by PostGIS; the test checks proportions, not hard-coded numbers.
W, M, E, S, N = 85.00, 85.05, 85.10, 25.50, 25.60


def poly(x0, y0, x1, y1):
    return {"type": "Polygon", "coordinates": [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]}


@pytest.fixture(scope="module")
def client():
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
        res = r.json()
        fin = c.post(f"/api/datasets/{ids['dataset_id']}/finish", json={"job_id": ids["job_id"], "status": "complete"})
        assert fin.status_code == 200, fin.text
        return ids["dataset_id"], res

    # admin: one state, two districts, one block + village per district
    upload("T state", "admin", [({"n": "Teststate"}, poly(W, S, E, N))], {"name_field": "n"}, "state")
    upload("T districts", "admin", [({"n": "Alpha"}, poly(W, S, M, N)), ({"n": "Beta"}, poly(M, S, E, N))],
           {"name_field": "n"}, "district")
    upload("T blocks", "admin", [({"n": "Alpha-B"}, poly(W, S, M, N)), ({"n": "Beta-B"}, poly(M, S, E, N))],
           {"name_field": "n"}, "block")
    upload("T villages", "admin", [({"n": "Alpha-V"}, poly(W, S, M, N)), ({"n": "Beta-V"}, poly(M, S, E, N))],
           {"name_field": "n"}, "village")
    # road along lat 25.55
    upload("T roads", "road", [({"osm_id": 1, "highway": "primary"}, {"type": "LineString", "coordinates": [[W, 25.55], [E, 25.55]]})],
           {"id_field": "osm_id", "class_field": "highway"})

    # water bodies. cross: 0.07° wide square spanning the split 7:3 (in degrees; PostGIS measures in metres)
    d = 0.0010  # ~100 m
    cross = poly(M - 0.0007, 25.58, M + 0.0003, 25.58 + d)
    bowtie = {"type": "Polygon", "coordinates": [[[85.02, 25.52], [85.0205, 25.5205], [85.0205, 25.52], [85.02, 25.5205], [85.02, 25.52]]]}
    wbs = [
        ({"id": "X1", "t": "Tank/Pond", "area_ha": 99}, cross),                          # crosses Alpha/Beta
        ({"id": "A1", "t": "Tank/Pond"}, poly(85.01, 25.5505, 85.0104, 25.5509)),        # tiny, ~40 m from road
        ({"id": "A2", "t": "Lake"}, poly(85.01, 25.590, 85.02, 25.598)),                 # big, far from road
        ({"id": "B1", "t": "Tank/Pond"}, bowtie),                                         # invalid -> repaired
        ({"id": "B1", "t": "Tank/Pond"}, poly(85.08, 25.51, 85.0805, 25.5105)),         # duplicate id
        ({"id": "E1", "t": "Tank/Pond"}, None),                                            # no geometry
    ]
    wb_ds, res = upload("T water bodies", "waterbody", wbs, {"id_field": "id", "type_field": "t", "area_field": "area_ha"})
    c.res = res
    c.wb_ds = wb_ds
    c.ids = {r["source_id"]: r["id"] for r in c.get(f"/api/water-bodies?datasets={wb_ds}&limit=50").json()["items"]}
    c.districts = {u["name"]: u["id"] for u in c.get("/api/districts").json() if u["name"] in ("Alpha", "Beta")}
    yield c
    for ds in created:
        c.delete(f"/api/datasets/{ds}")


def test_import_counts(client):
    r = client.res
    assert r["received"] == 6
    assert r["inserted"] == 5
    assert r["repaired"] == 1          # bowtie repaired, not dropped
    assert r["empty"] == 1             # missing geometry reported
    assert r["duplicates"] == 1        # duplicate kept + flagged
    logs = client.get(f"/api/datasets/{client.wb_ds}/logs").json()
    assert any("repaired with make_valid" in l["message"] for l in logs)
    assert any("no geometry" in l["message"] for l in logs)


def test_source_values_are_preserved(client):
    d = client.get(f"/api/water-bodies/{client.ids['X1']}").json()
    assert d["source_area_ha"] == 99                # source value untouched
    assert d["original_attributes"]["area_ha"] == 99
    assert 1.0 < d["calc_area_ha"] < 1.3            # derived value from geometry (~1.1 ha)
    assert d["analysis_area_ha"] == d["calc_area_ha"]


def test_cross_boundary_counted_once_area_split(client):
    x = client.get(f"/api/water-bodies/{client.ids['X1']}").json()
    assert x["cross_boundary_flag"] and x["cross_district"]
    splits = {s["name"]: s["area_ha"] for s in x["splits"] if s["level"] == "district"}
    assert set(splits) == {"Alpha", "Beta"}
    total = sum(splits.values())
    assert total == pytest.approx(x["calc_area_ha"], rel=1e-3)  # splits are rounded to 4 dp for display
    assert splits["Alpha"] / total == pytest.approx(0.7, abs=0.01)
    assert splits["Beta"] / total == pytest.approx(0.3, abs=0.01)

    a, b = client.districts["Alpha"], client.districts["Beta"]
    sa = client.get(f"/api/water-bodies/stats?datasets={client.wb_ds}&district={a}").json()
    sb = client.get(f"/api/water-bodies/stats?datasets={client.wb_ds}&district={b}").json()
    st = client.get(f"/api/water-bodies/stats?datasets={client.wb_ds}").json()
    assert sa["total"] + sb["total"] == st["total"] == 5      # every water body counted exactly once
    # the crossing pond's area is split 7:3 between the districts' "inside" area
    assert sa["region_area_ha"] + sb["region_area_ha"] == pytest.approx(st["total_area_ha"], rel=1e-6)
    # both districts at once (multi-select): everything, the crossing pond once, its area whole
    sab = client.get(f"/api/water-bodies/stats?datasets={client.wb_ds}&district={a},{b}").json()
    assert sab["total"] == 5
    assert sab["region_area_ha"] == pytest.approx(st["total_area_ha"], rel=1e-6)
    brk = client.get(f"/api/water-bodies/breakdown?datasets={client.wb_ds}&district={a},{b}").json()
    assert brk["level"] == "block" and {r["name"] for r in brk["rows"] if r["count"]} == {"Alpha-B", "Beta-B"}


def test_road_distance_and_combined_filter(client):
    a1 = client.get(f"/api/water-bodies/{client.ids['A1']}").json()
    assert 30 < a1["road_dist_m"] < 70 and a1["road_class"] == "primary"
    near = client.get(f"/api/water-bodies/near-road?distance=100&datasets={client.wb_ds}").json()
    assert {i["source_id"] for i in near["items"]} == {"A1"}
    # "larger than 0.5 ha AND within 5 km of a road AND not surveyed"
    r = client.get(f"/api/candidate-water-bodies?datasets={client.wb_ds}&area_min=0.5&road_max=5000&survey=not_surveyed").json()
    assert {i["source_id"] for i in r["items"]} == {"X1", "A2"}
    assert r["criteria"] == ["area ≥ 0.5 ha", "road distance ≤ 5000 m", "survey: not_surveyed"]


def test_water_bodies_outside_the_loaded_data(client):
    # A state whose boundaries / layers are not loaded yet (JJ-2: such uploads used to stall).
    # G1 ~500 m east of Beta -> Beta as 'nearest' (admin_nearest_max_m = 2 km), road ~500 m (the road
    #    ends at the east edge). Proves the index prefilters do not drop a real match.
    # G2 ~5 km east -> no admin unit (the 2 km limit holds), road distance still measured (< 50 km).
    # G3 ~60 km east -> no road within distance_search_max_m (50 km): no value, not "60 km".
    c = client
    ids = c.post("/api/datasets/upload", json={"name": "T outside", "category": "waterbody",
                                              "field_mapping": {"id_field": "id"}, "features_detected": 3}).json()
    try:
        feats = [{"i": 1, "p": {"id": "G1"}, "g": poly(E + 0.0050, 25.55, E + 0.0053, 25.5503)},
                 {"i": 2, "p": {"id": "G2"}, "g": poly(E + 0.0500, 25.55, E + 0.0503, 25.5503)},
                 {"i": 3, "p": {"id": "G3"}, "g": poly(E + 0.6000, 25.55, E + 0.6003, 25.5503)}]
        r = c.post(f"/api/datasets/{ids['dataset_id']}/features", json={"job_id": ids["job_id"], "srid": 4326, "features": feats})
        assert r.status_code == 200, r.text
        got = {w["source_id"]: w["id"] for w in c.get(f"/api/water-bodies?datasets={ids['dataset_id']}&limit=10").json()["items"]}
        g1, g2, g3 = (c.get(f"/api/water-bodies/{got[k]}").json() for k in ("G1", "G2", "G3"))
        assert g1["district"] == "Beta" and g1["admin_assign_method"] == "nearest"
        assert 400 < g1["road_dist_m"] < 700
        assert g2["district"] is None and g2["admin_assign_method"] == "none"
        assert 4000 < g2["road_dist_m"] < 6000
        assert g3["road_dist_m"] is None and g3["district"] is None
    finally:
        c.delete(f"/api/datasets/{ids['dataset_id']}")


def test_breakdown_and_tiles(client):
    b = client.get(f"/api/water-bodies/breakdown?datasets={client.wb_ds}").json()
    assert b["level"] == "district"
    rows = {r["name"]: r for r in b["rows"] if r["name"] in ("Alpha", "Beta")}
    assert rows["Alpha"]["count"] + rows["Beta"]["count"] == 5
    for z, x, y in [(6, 47, 27), (10, 753, 437), (14, 12060, 6995)]:
        t = client.get(f"/api/tiles/waterbodies/{z}/{x}/{y}.pbf?datasets={client.wb_ds}")
        assert t.status_code == 200
    adm = client.get("/api/tiles/admin/8/188/109.pbf")
    assert adm.status_code == 200 and len(adm.content) > 0


def test_export_formats(client):
    for fmt in ("csv", "geojson", "kml"):
        r = client.get(f"/api/export?format={fmt}&datasets={client.wb_ds}")
        assert r.status_code == 200, r.text
        body = r.text
        assert ("X1" in body) and ("A2" in body)
    import json
    gj = json.loads(client.get(f"/api/export?format=geojson&datasets={client.wb_ds}&area_min=0.5").text)
    assert {f["properties"]["source_id"] for f in gj["features"]} == {"X1", "A2"}


def test_survey_updates_status_and_history(client):
    wid = client.ids["A2"]
    r = client.post(f"/api/water-bodies/{wid}/surveys", json={"condition": "poor", "intervention_required": True,
                                                                "desilting_required": True, "lat": 25.594, "lon": 85.015})
    assert r.status_code == 201, r.text
    d = client.get(f"/api/water-bodies/{wid}").json()
    assert d["survey_status"] == "surveyed" and d["intervention_status"] == "required"
    assert len(client.get(f"/api/water-bodies/{wid}/surveys").json()) == 1


def test_roles(client):
    from fastapi.testclient import TestClient

    from app.main import app
    client.post("/api/users", json={"email": "fw@example.org", "full_name": "FW", "role": "field", "password": "fieldpass123"})
    fw = TestClient(app)
    tok = fw.post("/api/auth/login", json={"email": "fw@example.org", "password": "fieldpass123"}).json()["token"]
    fw.headers["Authorization"] = f"Bearer {tok}"
    assert fw.post("/api/datasets/upload", json={"name": "x", "category": "road"}).status_code == 403
    assert fw.get(f"/api/export?format=csv&datasets={client.wb_ds}").status_code == 403
    # field workers only see assigned water bodies
    assert fw.get(f"/api/water-bodies/stats?datasets={client.wb_ds}").json()["total"] == 0
    me = fw.get("/api/auth/me").json()
    client.post("/api/assignments", json={"user_id": me["id"], "waterbody_ids": [client.ids["A1"]]})
    assert fw.get(f"/api/water-bodies/stats?datasets={client.wb_ds}").json()["total"] == 1
    assert fw.get(f"/api/water-bodies/{client.ids['A2']}").status_code == 403
    assert fw.get("/api/water-bodies/stats").status_code == 200
    assert TestClient(app).get("/api/water-bodies/stats").status_code == 401


def test_multi_file_append_skips_already_imported(client):
    """A second file added to the dataset: overlapping features are skipped, new ones inserted.
    The browser names the KML id 'id' while GDAL (CLI) names it 'id2' — both must match."""
    ds = client.wb_ds
    a2 = client.get(f"/api/water-bodies/{client.ids['A2']}").json()
    job = client.post(f"/api/datasets/{ds}/jobs", json={"file_name": "part2.kml", "features_detected": 2})
    assert job.status_code == 201, job.text
    j = job.json()["job_id"]
    new_pond = poly(85.06, 25.57, 85.0605, 25.5705)
    feats = [
        {"i": 1, "p": {"id2": "A2", "t": "Lake"}, "g": a2["geometry"]},     # same id (GDAL name) + same place
        {"i": 2, "p": {"id2": "N1", "t": "Tank/Pond"}, "g": new_pond},       # genuinely new
    ]
    r = client.post(f"/api/datasets/{ds}/features", json={"job_id": j, "srid": 4326, "features": feats}).json()
    assert r["skipped"] == 1 and r["inserted"] == 1, r
    fin = client.post(f"/api/datasets/{ds}/finish", json={"job_id": j, "final": True}).json()
    assert fin["features_skipped"] == 1
    assert client.get(f"/api/water-bodies/stats?datasets={ds}").json()["total"] == 6


def test_file_without_the_id_field_is_refused(client):
    ds = client.wb_ds
    j = client.post(f"/api/datasets/{ds}/jobs", json={"file_name": "wrong.kml"}).json()["job_id"]
    before = client.get(f"/api/water-bodies/stats?datasets={ds}").json()["total"]
    r = client.post(f"/api/datasets/{ds}/features", json={"job_id": j, "srid": 4326, "features": [
        {"i": 1, "p": {"something_else": "x"}, "g": poly(85.07, 25.57, 85.0705, 25.5705)}]})
    assert r.status_code == 422 and "ID field" in r.json()["detail"]
    client.post(f"/api/datasets/{ds}/finish", json={"job_id": j, "status": "failed"})
    assert client.get(f"/api/water-bodies/stats?datasets={ds}").json()["total"] == before   # nothing written


def test_grid_clusters_and_river_filter(client):
    # unfiltered low-zoom tiles come from the precomputed grid; filtered ones are computed live
    t1 = client.get("/api/tiles/waterbodies/6/47/27.pbf")
    t2 = client.get(f"/api/tiles/waterbodies/6/47/27.pbf?datasets={client.wb_ds}")
    assert t1.status_code == 200 and t2.status_code == 200
    r = client.get(f"/api/water-bodies/stats?datasets={client.wb_ds}&near=river:500")
    assert r.status_code == 200 and r.json()["total"] == 0          # no river layer in the test world



def _tile_xy(z, lon, lat):
    import math
    return int((lon + 180) / 360 * 2 ** z), int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * 2 ** z)


def test_region_overview_tiles_come_from_the_grid(client):
    """A state / district / block overview (z <= 10) is read from the cluster grid: the same clusters as
    counting the ponds live, every pond exactly once."""
    from mvt import decode

    from app import db
    from app.filters import WaterbodyFilter
    from app.services import stats as stats_svc
    from app.services import tiles
    state = next(u["id"] for u in client.get("/api/states").json() if u["name"] == "Teststate")
    a, b = client.districts["Alpha"], client.districts["Beta"]
    blk = {u["name"]: u["id"] for u in client.get(f"/api/blocks?state_id={state}").json()}
    active = [r["id"] for r in db.fetch_all(
        "SELECT id FROM dataset WHERE category = 'waterbody' AND is_active AND status <> 'deleted'")]
    for f in ({}, {"state": [state]}, {"district": [a]}, {"state": [state], "district": [b]},
              {"block": [blk["Alpha-B"]]}, {"district": [a, b], "block": [blk["Beta-B"]]}):
        grid, live = WaterbodyFilter(**f), WaterbodyFilter(**f, datasets=active)   # same ponds; live can't use the grid
        assert tiles._grid_filter(grid) is not None and tiles._grid_filter(live) is None
        total = stats_svc.full_stats(grid)["total"]
        for z in (6, 8, 10):
            got = {}
            for k, flt in (("grid", grid), ("live", live)):
                got[k] = sorted((c["count"], round(c["area_ha"], 2), c.get("id"), x, y, c["x"], c["y"])
                                for x, y in {_tile_xy(z, lon, lat) for lon in (W, E) for lat in (S, N)}
                                for c in decode(tiles.waterbody_tile(z, x, y, flt)).get("clusters", []))
            assert [c[:5] for c in got["grid"]] == [c[:5] for c in got["live"]], (f, z)
            assert all(abs(g[5] - l[5]) <= 1 and abs(g[6] - l[6]) <= 1 for g, l in zip(got["grid"], got["live"]))
            assert sum(c[0] for c in got["grid"]) == total > 0, (f, z)
    tx, ty = _tile_xy(8, M, 25.55)
    assert client.get(f"/api/tiles/waterbodies/8/{tx}/{ty}.pbf?state={state}&district={a}").status_code == 200
    # any other filter is clustered live
    assert tiles._grid_filter(WaterbodyFilter(state=[state], survey=["surveyed"])) is None
    assert tiles._grid_filter(WaterbodyFilter(village=[1])) is None and tiles._grid_filter(WaterbodyFilter(assigned_to=1)) is None


def test_extent_covers_the_ponds(client):
    from app.filters import WaterbodyFilter
    from app.routers.waterbodies import _extent
    a = client.districts["Alpha"]
    cell = 360 / 2 ** 10 / 6        # the grid's finest cell, in degrees of longitude (wider than in latitude)
    for q, f in (("", {}), (f"district={a}", {"district": [a]})):
        box, exact = client.get(f"/api/water-bodies/extent?{q}").json(), _extent(WaterbodyFilter(**f))
        assert box[0] <= exact[0] and box[1] <= exact[1] and box[2] >= exact[2] and box[3] >= exact[3]
        assert max(exact[0] - box[0], exact[1] - box[1], box[2] - exact[2], box[3] - exact[3]) <= cell
    # a filter the grid cannot answer: measured exactly, then kept
    q = f"/api/water-bodies/extent?datasets={client.wb_ds}&area_min=0.5"
    r1, r2 = client.get(q), client.get(q)
    assert r1.json() == r2.json() == _extent(WaterbodyFilter(datasets=[client.wb_ds], area_min=0.5))
    assert (r1.headers["x-cache"], r2.headers["x-cache"]) == ("miss", "hit")


def test_statistics_are_kept_until_the_data_changes(client):
    q = f"/api/water-bodies/stats?datasets={client.wb_ds}&area_min=0"
    r1, r2 = client.get(q), client.get(q)
    assert (r1.headers["x-cache"], r2.headers["x-cache"]) == ("miss", "hit") and r1.json() == r2.json()
    # opening a state notes when it was last used: no number changes, the kept answers stay
    state = next(u["id"] for u in client.get("/api/states").json() if u["name"] == "Teststate")
    from app import db
    db.execute("INSERT INTO state_pack (state_unit_id, name, status) VALUES (%s, 'Teststate', 'loaded') "
               "ON CONFLICT (state_unit_id) DO UPDATE SET last_used = now() - interval '1 hour'", (state,))
    assert client.post(f"/api/state-packs/{state}/touch").status_code == 204
    assert client.get(q).headers["x-cache"] == "hit"
    wid = client.ids["A1"]
    before = client.get(f"/api/water-bodies/{wid}").json()["survey_status"]
    assert before != "needs_verification"
    try:
        assert client.patch(f"/api/water-bodies/{wid}/status", json={"survey_status": "needs_verification"}).status_code == 200
        r3 = client.get(q)
        assert r3.headers["x-cache"] == "miss"
        assert r3.json()["survey"]["needs_verification"] == r1.json()["survey"]["needs_verification"] + 1
    finally:
        client.patch(f"/api/water-bodies/{wid}/status", json={"survey_status": before})
    r4 = client.get(q)
    assert r4.headers["x-cache"] == "miss" and r4.json()["survey"] == r1.json()["survey"]
    for path in ("breakdown", "by-type"):
        b1, b2 = client.get(f"/api/water-bodies/{path}?datasets={client.wb_ds}"), client.get(f"/api/water-bodies/{path}?datasets={client.wb_ds}")
        assert b2.headers["x-cache"] == "hit" and b1.json() == b2.json()
    lv = client.get(f"/api/water-bodies/breakdown?datasets={client.wb_ds}&level=block").json()
    assert lv["level"] == "block"           # the level is part of the key


def test_road_distances_count_as_a_road_layer(client):
    """A state prepared with its roads keeps only the distances (its road lines are not in the database): the
    dashboard still shows road accessibility."""
    from app import db
    q = f"/api/water-bodies/stats?datasets={client.wb_ds}"
    assert client.get(q).json()["roads_loaded"]
    roads = [r["id"] for r in db.fetch_all("SELECT id FROM dataset WHERE category = 'road' AND is_active")]
    try:
        db.execute("UPDATE dataset SET is_active = false WHERE id = ANY(%s)", (roads,))
        s = client.get(q).json()
        assert s["roads_loaded"] and s["road"]["unknown"] < s["total"]
        none =client.get(f"/api/water-bodies/stats?datasets={client.wb_ds}&ids=-1").json()
        assert none["total"] == 0 and not none["roads_loaded"]          # nothing to measure: no layer
    finally:
        db.execute("UPDATE dataset SET is_active = true WHERE id = ANY(%s)", (roads,))


def test_a_state_loads_without_its_neighbour(client, monkeypatch):
    """A pack is built with every state loaded, so a pond near the border may lie in the neighbouring state or
    share its area with the neighbour's boundaries. Without that neighbour (not loaded, or on another site) the
    state still loads: those links are left out, nothing else changes."""
    import gzip

    from app import db
    from app.services import packs
    a = client.districts["Alpha"]
    state = next(u["id"] for u in client.get("/api/states").json() if u["name"] == "Teststate")
    gone = 987_654_321                                  # a boundary of a state that is not in this database
    files = {
        "wb.csv.gz": gzip.compress(
            (f'990000001,{client.wb_ds},NB1,"SRID=4326;POLYGON((85.01 25.51,85.011 25.51,85.011 25.511,85.01 25.51))",'
             f'{gone},{gone},contains\n'
             f'990000002,{client.wb_ds},NB2,"SRID=4326;POLYGON((85.02 25.51,85.021 25.51,85.021 25.511,85.02 25.51))",'
             f'{state},{a},contains\n').encode()),
        "split.csv.gz": gzip.compress(f"990000002,{a},district,0.5\n990000002,{gone},district,0.25\n".encode()),
    }
    monkeypatch.setattr(packs, "storage", lambda: type("S", (), {"get": staticmethod(lambda f: files[f])})())
    wb_cols = ["id", "dataset_id", "source_id", "geom", "calc_state_id", "calc_district_id", "admin_assign_method"]
    try:
        with db.connection() as conn:
            with conn.transaction():
                assert packs._load_part(conn, {"table": "waterbody", "file": "wb.csv.gz", "columns": wb_cols}) == 2
                assert packs._load_part(conn, {"table": "waterbody_admin_split", "file": "split.csv.gz",
                                               "columns": ["waterbody_id", "admin_unit_id", "level", "area_ha"]}) == 1
                rows = conn.execute("SELECT id, calc_state_id, calc_district_id, admin_assign_method FROM waterbody "
                                    "WHERE id IN (990000001, 990000002) ORDER BY id").fetchall()
                assert [tuple(r.values()) for r in rows] == [(990000001, None, None, "none"), (990000002, state, a, "contains")]
                assert conn.execute("SELECT admin_unit_id FROM waterbody_admin_split WHERE waterbody_id = 990000002"
                                    ).fetchall() == [{"admin_unit_id": a}]
                raise RuntimeError("roll back")
    except RuntimeError as e:
        assert str(e) == "roll back"
    assert db.fetch_one("SELECT count(*) AS n FROM waterbody WHERE id IN (990000001, 990000002)")["n"] == 0


def test_data_version_moves_only_with_committed_changes(client):
    import psycopg

    from app import db

    def version():
        return db.fetch_one("SELECT jj_data_version() AS v")["v"]

    v0 = version()
    with psycopg.connect(os.environ["TEST_DATABASE_URL"]) as other:
        other.execute("UPDATE waterbody SET updated_at = updated_at WHERE id = %s", (client.ids["A1"],))
        assert version() == v0                       # not committed: not seen (and nobody waits)
        other.execute("UPDATE waterbody SET updated_at = updated_at WHERE id = %s", (client.ids["A2"],))
        other.commit()
    assert version() == v0 + 1                       # one transaction, one step
    with psycopg.connect(os.environ["TEST_DATABASE_URL"]) as other:
        other.execute("UPDATE dataset SET name = name WHERE id = %s", (client.wb_ds,))
        other.rollback()
    assert version() == v0 + 1                       # rolled back: nothing changed
    db.execute("SELECT jj_compact_data_change()")
    assert version() == v0 + 1 and db.fetch_one("SELECT count(*) AS n FROM data_change")["n"] == 1


def test_outlines_and_panchayats_of_several_units_in_one_request(client):
    a, b = client.districts["Alpha"], client.districts["Beta"]
    got = client.get(f"/api/admin-units/outlines?ids={b},{a},999999999,{b}").json()
    assert [u["id"] for u in got] == [b, a]          # the order asked; unknown and repeated ids dropped
    one = client.get(f"/api/admin-units/{a}?geometry=true").json()
    assert {k: got[1][k] for k in ("geometry", "bbox", "name", "level", "state_name")} ==            {k: one[k] for k in ("geometry", "bbox", "name", "level", "state_name")}
    assert client.get("/api/admin-units/outlines?ids=1,x").status_code == 422
    assert client.get("/api/admin-units/outlines?ids=" + ",".join(["1"] * 61)).status_code == 422
    blocks = [u["id"] for d in (a, b) for u in client.get(f"/api/blocks?district_id={d}").json()]
    each = sorted((u for x in blocks for u in client.get(f"/api/panchayats?block_id={x}").json()), key=lambda u: u["name"])
    r = client.get(f"/api/panchayats?block_id={','.join(map(str, blocks))}")
    assert r.status_code == 200 and r.json() == each
    assert client.get("/api/panchayats?block_id=1,x").status_code == 422

def test_cluster_planning(client):
    ds = client.wb_ds
    # X1, A1, A2 and B1 lie within ~5 km chains of each other; the duplicate B1 (85.08, 25.51) is ~6 km from all
    q = f"datasets={ds}&radius_m=5000&min_size=2&within=none"
    p = client.get(f"/api/cluster-plans/preview?{q}").json()
    n = client.get(f"/api/water-bodies?datasets={ds}&limit=1").json()["total"]   # earlier tests append to the dataset
    assert (p["input_count"], p["cluster_count"], p["clustered"], p["unclustered"]) == (n, 1, n - 1, 1)
    assert p["geojson"]["features"][0]["properties"]["kind"] == "hull"
    # each cluster lists its villages, the one with most of its water bodies first
    assert p["clusters"][0]["village_names"][0] == "Alpha-V"
    assert p["geojson"]["features"][0]["properties"]["village_names"].startswith("Alpha-V")
    # the "Village" rule: no cluster crosses a village, and each is named after its village
    wide = f"datasets={ds}&radius_m=20000&min_size=2"
    mixed = client.get(f"/api/cluster-plans/preview?{wide}&within=none").json()["clusters"]
    assert any(set(x["village_names"]) == {"Alpha-V", "Beta-V"} for x in mixed)
    per_v = client.get(f"/api/cluster-plans/preview?{wide}&within=village").json()["clusters"]
    assert per_v and all(len(x["village_names"]) == 1 and x["villages"] == 1 for x in per_v)
    assert all(x["name"].startswith(f"{x['village_names'][0]} C") for x in per_v)
    assert client.get(f"/api/cluster-plans/preview?{wide}&within=hamlet").status_code == 422
    # the one left out is listed and on the map, with the reason
    (loose,) = p["unclustered_items"]
    assert loose["why"] == "few" and (p["unclustered_few"], p["unclustered_limit"]) == (1, 0)
    assert [f["properties"]["wb"] for f in p["geojson"]["features"] if f["properties"]["kind"] == "loose"] == [loose["id"]]
    # left-overs within reach join a cluster with room; out of reach or no room they stay out
    assert client.get(f"/api/cluster-plans/preview?{q}&attach_m=9000").json()["unclustered"] == 0
    assert client.get(f"/api/cluster-plans/preview?{q}&attach_m=9000&max_size={n - 1}").json()["unclustered"] == 1
    assert client.get(f"/api/cluster-plans/preview?{q}&attach_m=20").status_code == 422
    # summary (compare settings): the counts without outlines or lists
    s = client.get(f"/api/cluster-plans/preview?{q}&summary=1").json()
    assert (s["cluster_count"], s["clustered"], s["largest"]) == (1, n - 1, n - 1) and "clusters" not in s
    assert s["route_m"] > 0
    # size limit: every cluster keeps it (the old one-pass split could not promise that)
    lim = client.get(f"/api/cluster-plans/preview?{q}&max_size=2").json()
    assert lim["clusters"] and all(2 <= c["wb_count"] <= 2 for c in lim["clusters"])
    assert client.get(f"/api/cluster-plans/preview?datasets={ds}&radius_m=100&min_size=2").json()["cluster_count"] == 0

    r = client.post(f"/api/cluster-plans?{q}", json={"name": "T plan"})
    assert r.status_code == 201, r.text
    pid = r.json()["id"]
    plan = client.get(f"/api/cluster-plans/{pid}").json()
    (c,) = plan["clusters"]
    assert c["wb_count"] == c["present"] == n - 1 and plan["filters"] == {"datasets": str(ds)}
    assert c["village_names"] == p["clusters"][0]["village_names"]          # a saved plan lists them the same way
    members = client.get(f"/api/clusters/{c['id']}/members").json()
    assert [m["visit_order"] for m in members] == list(range(1, n))
    assert members[0]["source_id"] == "A1"                    # the route starts at the member nearest a road
    assert client.get(f"/api/water-bodies?cluster={c['id']}").json()["total"] == n - 1
    assert client.patch(f"/api/clusters/{c['id']}", json={"status": "approved"}).json()["status"] == "approved"
    csv_rows = client.get(f"/api/cluster-plans/{pid}/export?format=csv").text.strip().splitlines()
    assert len(csv_rows) == n                                  # header + one row per member
    gpx = client.get(f"/api/cluster-plans/{pid}/export?format=gpx")
    assert gpx.status_code == 200 and gpx.headers["content-type"].startswith("application/gpx+xml")
    assert gpx.text.count("<wpt ") == n - 1 and gpx.text.count("<trk>") == 1 and f"{c['name']} · stop 1<" in gpx.text
    # plan package: one file with every layer, re-importable
    pkg = client.get(f"/api/cluster-plans/{pid}/export?format=package").json()
    assert pkg["jaljeevika_plan"]["format"] == "jaljeevika-plan"
    layers = {f["properties"]["layer"] for f in pkg["features"]}
    assert {"cluster", "waterbody", "road"} <= layers              # the test road lies inside the plan area
    imp = client.post("/api/cluster-plans/import", json={"package": pkg}).json()
    assert (imp["clusters"], imp["matched"], imp["not_found"]) == (1, n - 1, 0)
    copy = client.get(f"/api/cluster-plans/{imp['id']}").json()
    assert copy["clusters"][0]["status"] == "approved" and copy["clusters"][0]["present"] == n - 1
    assert client.post("/api/cluster-plans/import", json={"package": {"type": "FeatureCollection"}}).status_code == 422
    client.delete(f"/api/cluster-plans/{imp['id']}")

    # progress follows the surveys: assigned -> in progress at the first survey -> completed at the last
    me = client.get("/api/auth/me").json()["id"]
    before = {m["id"]: m["survey_status"] for m in members}
    for wid in before:
        client.patch(f"/api/water-bodies/{wid}/status", json={"survey_status": "not_surveyed"})
    assert client.post(f"/api/clusters/{c['id']}/assign", json={"user_id": me}).status_code == 200
    status = lambda: next(x for x in client.get(f"/api/cluster-plans/{pid}").json()["clusters"] if x["id"] == c["id"])["status"]  # noqa: E731
    assert status() == "assigned"
    first, *rest = list(before)
    client.patch(f"/api/water-bodies/{first}/status", json={"survey_status": "needs_verification"})
    assert status() == "in_progress"
    for wid in rest:
        client.patch(f"/api/water-bodies/{wid}/status", json={"survey_status": "surveyed"})
    assert status() == "in_progress"                            # one still needs verification
    client.patch(f"/api/water-bodies/{first}/status", json={"survey_status": "surveyed"})
    assert status() == "completed"
    client.patch(f"/api/water-bodies/{first}/status", json={"survey_status": "not_surveyed"})
    assert status() == "completed"                              # never moved back automatically
    for wid, st in before.items():                              # leave the test world as it was
        client.patch(f"/api/water-bodies/{wid}/status", json={"survey_status": st})

    assert client.delete(f"/api/cluster-plans/{pid}").status_code == 204
    assert client.get(f"/api/cluster-plans/{pid}").status_code == 404


def test_a_large_selection_is_planned_in_parts_with_the_same_clusters(client, monkeypatch):
    """Above the size of one run (MAX_INPUT) a selection is planned district by district (blocks of a district
    that is too large): clusters stay inside a block, so the plan is the same as one run's."""
    from app import db
    from app.services import clusters as svc
    rules = "radius_m=20000&min_size=2&max_size=2000&within=block"
    sel = f"datasets={client.wb_ds}"

    def members(pid):
        return sorted(tuple(sorted(r["m"])) for r in db.fetch_all(
            """SELECT array_agg(m.waterbody_id) AS m FROM plan_cluster c JOIN plan_cluster_member m ON m.cluster_id = c.id
               WHERE c.plan_id = %s GROUP BY c.id""", (pid,)))

    one = client.post(f"/api/cluster-plans?{sel}&{rules}", json={"name": "one run"})
    assert one.status_code == 201, one.text
    whole = client.get(f"/api/cluster-plans/parts?{sel}").json()
    assert whole["limit"] == svc.MAX_INPUT and sum(p["count"] for p in whole["parts"]) + whole["outside"] == whole["total"]

    biggest = max(p["count"] for p in whole["parts"])
    assert len(whole["parts"]) >= 2 and biggest < whole["total"]
    # a district larger than one run is split into its blocks; a block still too large is flagged, not planned
    monkeypatch.setattr(svc, "MAX_INPUT", biggest - 1)
    split = client.get(f"/api/cluster-plans/parts?{sel}").json()
    assert any(p["block_id"] for p in split["parts"]) and all(p["count"] <= biggest - 1 or p["too_big"] for p in split["parts"])
    assert sum(p["count"] for p in split["parts"]) + split["outside"] == split["total"]
    # whole districts as parts: this small world now needs them
    monkeypatch.setattr(svc, "MAX_INPUT", biggest)
    pl = client.get(f"/api/cluster-plans/parts?{sel}").json()
    assert pl["total"] == whole["total"] > pl["limit"] == biggest
    assert sum(p["count"] for p in pl["parts"]) + pl["outside"] == pl["total"]
    assert not any(p.get("too_big") or p["block_id"] for p in pl["parts"])
    assert [p["district"] for p in pl["parts"]] == sorted(p["district"] for p in pl["parts"])
    assert client.get(f"/api/cluster-plans/preview?{sel}&{rules}").status_code == 422     # one run: too many now
    ok = pl["parts"]

    def q(p):
        return f"{sel}&district={p['district_id']}" + (f"&block={p['block_id']}" if p["block_id"] else "") + f"&{rules}"
    first = client.post(f"/api/cluster-plans?{q(ok[0])}", json={"name": "in parts", "part": True, "filters": {"datasets": str(client.wb_ds)}})
    assert first.status_code == 201, first.text
    pid = first.json()["id"]
    for p in ok[1:]:
        r = client.post(f"/api/cluster-plans/{pid}/parts?{q(p)}", json={})
        assert r.status_code == 201, r.text
    again = client.post(f"/api/cluster-plans/{pid}/parts?{q(ok[-1])}", json={}).json()
    assert again.get("already") or len(ok) == 1                                            # sent twice: added once
    assert client.post(f"/api/cluster-plans/{pid}/parts?{q(ok[0])}", json={}).json()["already"]
    plan = client.get(f"/api/cluster-plans/{pid}").json()
    assert members(pid) == members(one.json()["id"])                                       # the same clusters
    assert [c["seq"] for c in plan["clusters"]] == list(range(1, len(plan["clusters"]) + 1))
    assert plan["filters"] == {"datasets": str(client.wb_ds)} and plan["criteria"] == []
    assert plan["input_count"] == sum(p["count"] for p in ok)
    assert plan["params"]["radius_m"] == 20000 and len(plan["params"]["parts_done"]) == len(ok)
    assert client.get(f"/api/cluster-plans/{pid}/export?format=csv").status_code == 200
    for x in (pid, one.json()["id"]):
        assert client.delete(f"/api/cluster-plans/{x}").status_code == 204
    assert client.post(f"/api/cluster-plans/{pid}/parts?{q(ok[0])}", json={}).status_code == 404


def test_no_size_limit_is_said_not_left_out(client):
    sel = f"datasets={client.wb_ds}&radius_m=20000&min_size=50&within=block"
    assert client.get(f"/api/cluster-plans/preview?{sel}&max_size=none").status_code == 200      # "no limit"
    assert client.get(f"/api/cluster-plans/preview?{sel}").status_code == 422                    # left out: 25
    r = client.get(f"/api/cluster-plans/preview?datasets={client.wb_ds}&radius_m=20000&min_size=2&max_size=none&summary=1")
    assert r.status_code == 200 and r.json()["params"]["max_size"] is None


def test_browser_plan_stores_only_its_ponds_and_frees_them_on_archive(client):
    # JJ-16: a plan made in the browser from a file. New ponds are added (one dataset per source file),
    # a pond already in the database (A1: same source id, same place) is reused, the planner's distance
    # is kept where the database has no road nearby, and archiving frees the ponds nobody needs.
    c = client
    from app.services.plan_package import planned_dataset_name
    src = {"kind": "browser", "file": "test_state.kml"}
    dsn = planned_dataset_name(src)

    def wb(sid, geom, seq, order, **d):
        return {"type": "Feature", "geometry": geom, "properties": {
            "layer": "waterbody", "cluster_seq": seq, "visit_order": order, "source_id": sid, "dataset": dsn,
            "source_name": f"Pond {sid}", "waterbody_type": "Tank/Pond", "area_ha": 0.2, "attributes": {"wetcode": 7}, **d}}

    far = 85.70   # ~60 km east of the test road: no road within distance_search_max_m
    pkg = {"type": "FeatureCollection",
           "jaljeevika_plan": {"format": "jaljeevika-plan", "version": 1, "exported_at": "2026-09-24T10:00:00Z",
                               "plan": {"name": "Browser plan", "params": {"radius_m": 1000}, "input_count": 5, "source": src}},
           "features": [
               {"type": "Feature", "geometry": poly(85.005, 25.515, 85.035, 25.555),
                "properties": {"layer": "cluster", "seq": 1, "name": "Alpha C01", "wb_count": 4}},
               {"type": "Feature", "geometry": poly(far - 0.01, 25.51, far + 0.01, 25.53),
                "properties": {"layer": "cluster", "seq": 2, "name": "Far C01", "wb_count": 1}},
               wb("P1", poly(85.020, 25.520, 85.0204, 25.5204), 1, 2, road_dist_m=111),
               wb("P2", poly(85.022, 25.521, 85.0224, 25.5214), 1, 3, road_dist_m=112),
               wb("P3", poly(85.024, 25.522, 85.0244, 25.5224), 1, 4, road_dist_m=113),
               wb("A1", poly(85.01, 25.5505, 85.0104, 25.5509), 1, 1, road_dist_m=40),
               wb("P4", poly(far, 25.52, far + 0.0004, 25.5204), 2, 1, road_dist_m=333),
               {"type": "Feature", "geometry": {"type": "LineString", "coordinates": [[85.0, 25.5], [85.1, 25.6]]},
                "properties": {"layer": "road", "class": "primary"}}]}
    plans, ds_id = [], None
    try:
        r = c.post("/api/cluster-plans/import", json={"package": pkg})
        assert r.status_code == 201, r.text
        res = r.json(); plans.append(res["id"])
        assert (res["created"], res["matched"], res["not_found"]) == (4, 5, 0)
        ds = [d for d in c.get("/api/datasets?category=waterbody").json() if d["name"] == dsn]
        assert len(ds) == 1 and ds[0]["feature_count"] == 4
        ds_id = ds[0]["id"]
        ids = {w["source_id"]: w["id"] for w in c.get(f"/api/water-bodies?datasets={ds_id}&limit=10").json()["items"]}
        p1, p4 = c.get(f"/api/water-bodies/{ids['P1']}").json(), c.get(f"/api/water-bodies/{ids['P4']}").json()
        assert p1["district"] == "Alpha"                          # derived like any upload
        assert 3000 < p1["road_dist_m"] < 3700                    # the database's road network wins where it has one
        assert p4["road_dist_m"] == 333                           # the planner's distance where it has none
        assert p1["original_attributes"]["wetcode"] == 7
        cl = c.get(f"/api/cluster-plans/{res['id']}").json()["clusters"]
        sizes = {x["name"]: [m["source_id"] for m in c.get(f"/api/clusters/{x['id']}/members").json()] for x in cl}
        assert sizes == {"Alpha C01": ["A1", "P1", "P2", "P3"], "Far C01": ["P4"]}   # real members, in visit order

        # the same file planned again reuses the ponds
        r2 = c.post("/api/cluster-plans/import", json={"package": pkg, "name": "Again"}).json(); plans.append(r2["id"])
        assert (r2["created"], r2["matched"]) == (0, 5)

        # field work on P2, then archive both plans: P1, P3, P4 go; P2 (surveyed) and A1 (uploaded) stay
        assert c.post(f"/api/water-bodies/{ids['P2']}/surveys", json={"condition": "good"}).status_code == 201
        a = c.patch(f"/api/cluster-plans/{plans[0]}", json={"status": "archived"}).json()
        assert a["released_waterbodies"] == 0                     # the second plan still needs them
        b = c.patch(f"/api/cluster-plans/{plans[1]}", json={"status": "archived"}).json()
        assert b["released_waterbodies"] == 3
        left = {w["source_id"] for w in c.get(f"/api/water-bodies?datasets={ds_id}&limit=10").json()["items"]}
        assert left == {"P2"}
        assert c.get(f"/api/water-bodies/{c.ids['A1']}").status_code == 200
    finally:
        for pid in plans:
            c.delete(f"/api/cluster-plans/{pid}")
        if ds_id:
            c.delete(f"/api/datasets/{ds_id}")


def test_uploads_are_compacted(client):
    """Outlines lose sub-0.5 m detail (area ~unchanged); dataset-wide constants are stored once but still shown."""
    import math
    def circle(cx, cy, r_deg, n=400):   # a very detailed ~40 m pond
        pts = [[cx + r_deg * math.cos(2 * math.pi * i / n), cy + r_deg * math.sin(2 * math.pi * i / n)] for i in range(n)]
        return {"type": "Polygon", "coordinates": [pts + [pts[0]]]}
    feats = [{"i": i + 1, "p": {"id": f"C{i}", "state": "Teststate", "note": "", "depth": i},
              "g": circle(85.02 + i * 0.001, 25.57, 0.0004)} for i in range(25)]
    r = client.post("/api/datasets/upload", json={"name": "T compact", "category": "waterbody",
                                                  "field_mapping": {"id_field": "id"}, "features_detected": 25})
    ds, job = r.json()["dataset_id"], r.json()["job_id"]
    try:
        assert client.post(f"/api/datasets/{ds}/features", json={"job_id": job, "srid": 4326, "features": feats}).status_code == 200
        fin = client.post(f"/api/datasets/{ds}/finish", json={"job_id": job, "status": "complete"}).json()
        assert fin["compaction"]["constant_attributes"] == {"state": "Teststate"}
        assert fin["compaction"]["bytes_after"] < fin["compaction"]["bytes_before"]
        wid = client.get(f"/api/water-bodies?datasets={ds}&limit=1&sort=id").json()["items"][0]["id"]
        d = client.get(f"/api/water-bodies/{wid}").json()
        assert d["original_attributes"]["state"] == "Teststate"        # stored once, shown on every pond
        assert d["original_attributes"]["id"] == "C0" and "note" not in d["original_attributes"]   # empty not stored
        npts = sum(len(ring) for poly in d["geometry"]["coordinates"] for ring in poly)
        assert npts < 200                                              # 401 points before
        expected = math.pi * (0.0004 * 111320 * math.cos(math.radians(25.57))) * (0.0004 * 110700) / 1e4
        assert d["calc_area_ha"] == pytest.approx(expected, rel=0.02)
    finally:
        client.delete(f"/api/datasets/{ds}")


def test_state_pack_unload_and_load(client, tmp_path):
    """Pack a state, unload it (field work stays), load it back: everything returns unchanged."""
    from app.config import get_settings
    s = get_settings()
    old = (s.pack_storage, s.pack_dir)
    s.pack_storage, s.pack_dir = "local", str(tmp_path)
    try:
        states = client.get("/api/state-packs").json()["states"]
        st = next(x for x in states if x["name"] == "Teststate")
        sid, ds = st["id"], client.wb_ds

        def run(action):
            for _ in range(200):
                r = client.post(f"/api/state-packs/{sid}/{action}")
                assert r.status_code == 200, r.text
                if r.json().get("done"):
                    return r.json()
            raise AssertionError(f"{action} did not finish")

        before = client.get(f"/api/water-bodies/stats?datasets={ds}").json()
        districts = len(client.get(f"/api/districts?state_id={sid}").json())
        keep = ("original_attributes", "source", "source_agency", "source_date", "original_crs", "source_id",
                "source_type", "source_area_ha", "source_lat", "source_lon")
        detail = {k: {f: client.get(f"/api/water-bodies/{i}").json()[f] for f in keep} for k, i in client.ids.items()}
        x1 = client.ids["X1"]
        client.patch(f"/api/water-bodies/{x1}/status", json={"survey_status": "surveyed"})   # field work -> pinned

        assert client.post(f"/api/state-packs/{sid}/unload").status_code == 422   # no pack yet: refuse
        assert "Pack ready" in run("build")["message"]
        from app import db
        from app.services.packs import PINNED
        pinned = db.fetch_one(f"SELECT count(*) AS n FROM waterbody w WHERE w.dataset_id = %s AND {PINNED}", (ds,))["n"]
        assert pinned >= 1                                                               # at least the surveyed X1

        run("unload")
        st = next(x for x in client.get("/api/state-packs").json()["states"] if x["id"] == sid)
        assert st["status"] == "unloaded" and st["waterbodies_in_db"] == pinned        # only field-work ones kept
        assert client.get(f"/api/water-bodies/stats?datasets={ds}").json()["total"] == 0
        assert client.get(f"/api/districts?state_id={sid}").json() == []
        assert [x["name"] for x in client.get("/api/states").json()].count("Teststate") == 1   # still selectable

        assert run("load")["message"].startswith("Teststate loaded")
        after = client.get(f"/api/water-bodies/stats?datasets={ds}").json()
        assert after["total"] == before["total"]
        assert after["total_area_ha"] == pytest.approx(before["total_area_ha"])
        assert len(client.get(f"/api/districts?state_id={sid}").json()) == districts
        x = client.get(f"/api/water-bodies/{x1}").json()
        assert x["survey_status"] == "surveyed" and len(x["splits"]) >= 2               # kept + splits restored
        # the pack stores water bodies in compact form (013_multistate.sql); what people see is unchanged
        for k, i in client.ids.items():
            d = client.get(f"/api/water-bodies/{i}").json()
            assert {f: d[f] for f in keep} == detail[k], k
        compact = db.fetch_one("""SELECT count(*) FILTER (WHERE attr_profile IS NOT NULL) AS c, count(*) AS n,
                                         count(*) FILTER (WHERE source IS NOT NULL) AS src
                                  FROM waterbody WHERE dataset_id = %s""", (ds,))
        assert compact["c"] >= compact["n"] - pinned and compact["src"] <= pinned   # reloaded rows are compact
    finally:
        s.pack_storage, s.pack_dir = old
        client.patch(f"/api/water-bodies/{client.ids['X1']}/status", json={"survey_status": "not_surveyed"})


def test_farmer_and_owner_details(client):
    """Typed in on the water body page; checked on the way in; field workers only on their own water bodies."""
    from fastapi.testclient import TestClient

    from app.main import app
    wid, other = client.ids["A2"], client.ids["A1"]
    assert client.get(f"/api/water-bodies/{wid}").json()["details"] is None
    body = {"farmer_name": " Ramesh Kumar ", "owner_type": "gram_panchayat", "owner_name": "Gram Panchayat Rahika",
            "production_amount": 12.5, "status": "leased", "phone": "+91 98765 43210", "other_info": "Fish culture since 2019"}
    r = client.put(f"/api/water-bodies/{wid}/details", json=body)
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["farmer_name"] == "Ramesh Kumar" and d["production_unit"] == "quintal" and d["updated_by_name"]
    assert client.get(f"/api/water-bodies/{wid}").json()["details"]["phone"] == "+91 98765 43210"
    for bad in ({"phone": "12"}, {"phone": "98765abc10"}, {"phone": "1234567890123456789"}, {"status": "sold"},
                {"owner_type": "aadhaar"}, {"production_amount": -1}, {"production_unit": "litre"}):
        assert client.put(f"/api/water-bodies/{wid}/details", json={**body, **bad}).status_code == 422, bad
    assert client.put(f"/api/water-bodies/{wid}/details", json={**body, "phone": ""}).json()["phone"] is None
    assert client.put("/api/water-bodies/999999999/details", json=body).status_code == 404

    client.post("/api/users", json={"email": "fw-details@example.org", "full_name": "FW D", "role": "field", "password": "fieldpass123"})
    fw = TestClient(app)
    fw.headers["Authorization"] = "Bearer " + fw.post(
        "/api/auth/login", json={"email": "fw-details@example.org", "password": "fieldpass123"}).json()["token"]
    client.post("/api/assignments", json={"user_id": fw.get("/api/auth/me").json()["id"], "waterbody_ids": [other]})
    assert fw.put(f"/api/water-bodies/{wid}/details", json=body).status_code == 403          # not assigned to them
    assert fw.put(f"/api/water-bodies/{other}/details", json={"farmer_name": "Sita Devi"}).json()["farmer_name"] == "Sita Devi"
    assert TestClient(app).put(f"/api/water-bodies/{wid}/details", json=body).status_code == 401


def test_uploaded_water_bodies_are_marked_in_tiles(client):
    """The test datasets are not the NWIC / SAC layer: their water bodies carry up = true (their own colour)."""
    from mvt import decode
    x, y = _tile_xy(14, 85.015, 25.594)
    t = client.get(f"/api/tiles/waterbodies/14/{x}/{y}.pbf?datasets={client.wb_ds}")
    feats = decode(t.content)
    assert feats.get("polygons") and all(f["up"] is True for f in feats["polygons"])
    import app.db as db
    was = db.fetch_one("SELECT source FROM dataset WHERE id = %s", (client.wb_ds,))["source"]
    db.execute("UPDATE dataset SET source = 'NWIC / SAC Hydrological Layer' WHERE id = %s", (client.wb_ds,))
    try:
        feats = decode(client.get(f"/api/tiles/waterbodies/14/{x}/{y}.pbf?datasets={client.wb_ds}&v=2").content)
        assert all(f["up"] is False for f in feats["polygons"])
    finally:
        db.execute("UPDATE dataset SET source = %s WHERE id = %s", (was, client.wb_ds))


def test_drawn_boundaries_admin_only(client):
    """Admins draw water bodies / fields with fencing; area and perimeter on the ellipsoid; everyone else reads only."""
    from fastapi.testclient import TestClient

    from app.main import app
    sq = {"type": "Polygon", "coordinates": [[[85.030, 25.600], [85.031, 25.600], [85.031, 25.601], [85.030, 25.601], [85.030, 25.600]]]}
    r = client.post("/api/boundaries", json={"kind": "waterbody", "name": " New pond ", "geometry": sq, "fenced": True,
                                             "fence_type": "barbed_wire", "fence_height_m": 1.5, "post_spacing_m": 3, "gates": 1})
    assert r.status_code == 201, r.text
    f = r.json()
    p = f["properties"]
    # 0.001° x 0.001° at 25.6° N: about 100.5 m x 110.8 m
    assert abs(p["area_ha"] - 1.113) < 0.012 and abs(p["perimeter_m"] - 422.6) < 4, p
    assert len(p["sides_m"]) == 4 and abs(sum(p["sides_m"]) - p["perimeter_m"]) < 1
    assert p["name"] == "New pond" and p["posts"] == -(-p["perimeter_m"] // 3) and p["created_by_name"]
    bid = f["id"]
    assert any(x["id"] == bid for x in client.get("/api/boundaries").json()["features"])

    bad_shapes = [
        {"type": "Polygon", "coordinates": [[[85.03, 25.6], [85.031, 25.601], [85.031, 25.6], [85.03, 25.601], [85.03, 25.6]]]},   # crosses itself
        {"type": "Polygon", "coordinates": [[[85.03, 25.6], [85.031, 25.6], [85.03, 25.6]]]},                                     # 2 corners
        {"type": "Polygon", "coordinates": [[[10, 50], [10.01, 50], [10.01, 50.01], [10, 50]]]},                                   # not India
        None,
    ]
    for g in bad_shapes:
        assert client.post("/api/boundaries", json={"kind": "field", "geometry": g}).status_code == 422, g
    assert client.post("/api/boundaries", json={"kind": "lake", "geometry": sq}).status_code == 422
    assert client.post("/api/boundaries", json={"kind": "field", "geometry": sq, "fenced": True, "fence_type": "glass"}).status_code == 422

    # change the details, then the outline (area and perimeter follow), then delete
    r = client.put(f"/api/boundaries/{bid}", json={"kind": "field", "name": "Field A", "fenced": False})
    assert r.status_code == 200 and r.json()["properties"]["kind"] == "field" and r.json()["properties"]["posts"] is None
    big = {"type": "Polygon", "coordinates": [[[85.030, 25.600], [85.032, 25.600], [85.032, 25.602], [85.030, 25.602], [85.030, 25.600]]]}
    assert abs(client.put(f"/api/boundaries/{bid}", json={"kind": "field", "geometry": big}).json()["properties"]["area_ha"] - 4.45) < 0.05

    client.post("/api/users", json={"email": "an-b@example.org", "full_name": "An B", "role": "analyst", "password": "analystpass1"})
    an = TestClient(app)
    an.headers["Authorization"] = "Bearer " + an.post("/api/auth/login", json={"email": "an-b@example.org", "password": "analystpass1"}).json()["token"]
    assert an.get("/api/boundaries").status_code == 200                                   # sees them
    assert an.post("/api/boundaries", json={"kind": "field", "geometry": sq}).status_code == 403
    assert an.put(f"/api/boundaries/{bid}", json={"kind": "field"}).status_code == 403
    assert an.delete(f"/api/boundaries/{bid}").status_code == 403
    assert TestClient(app).get("/api/boundaries").status_code == 401
    assert client.delete(f"/api/boundaries/{bid}").status_code == 204
    assert client.delete(f"/api/boundaries/{bid}").status_code == 404


def test_villages_of_a_plan_for_sending_teams(client):
    """A saved plan, village by village: the list, narrowed to one field worker or a village name, and the files
    (Excel workbook, two CSVs) a coordinator sends to the team."""
    import csv
    import io
    ds = client.wb_ds
    pid = client.post(f"/api/cluster-plans?datasets={ds}&radius_m=20000&min_size=2&within=none",
                      json={"name": "Village sheet"}).json()["id"]
    try:
        plan = client.get(f"/api/cluster-plans/{pid}").json()
        in_plan = sum(c["wb_count"] for c in plan["clusters"])
        v = client.get(f"/api/cluster-plans/{pid}/villages").json()
        names = [x["village"] for x in v["villages"]]
        assert {"Alpha-V", "Beta-V"} <= set(names) and names.index("Alpha-V") < names.index("Beta-V")   # A to Z
        assert v["totals"]["ponds"] == in_plan == sum(x["ponds"] for x in v["villages"])
        alpha = next(x for x in v["villages"] if x["village"] == "Alpha-V")
        assert (alpha["block"], alpha["district"]) == ("Alpha-B", "Alpha") and alpha["to_visit"] == alpha["ponds"] - alpha["surveyed"]
        assert alpha["clusters"] == [plan["clusters"][0]["name"]] and alpha["map"].startswith("https://www.google.com/maps/?q=25.")
        # a village name, any case; nobody assigned yet: every pond is "not assigned", none is mine
        assert [x["village"] for x in client.get(f"/api/cluster-plans/{pid}/villages?village_name=beta").json()["villages"]] == ["Beta-V"]
        me = client.get("/api/auth/me").json()
        assert client.get(f"/api/cluster-plans/{pid}/villages?user_id={me['id']}").json()["totals"]["ponds"] == 0
        assert client.get(f"/api/cluster-plans/{pid}/villages?user_id=0").json()["totals"]["ponds"] == in_plan
        # a farmer typed with a leading "=" stays text in the CSV; a phone number stays as typed
        wid = client.ids["A1"]
        assert client.put(f"/api/water-bodies/{wid}/details", json={"farmer_name": "=HYPERLINK(1)", "phone": "+91 98765 43210"}).status_code == 200

        x = client.get(f"/api/cluster-plans/{pid}/export?format=villages")
        assert x.status_code == 200 and x.headers["content-type"].startswith("text/csv")
        rows = list(csv.reader(io.StringIO(x.text.lstrip("﻿"))))
        assert rows[0][:3] == ["Village", "Village code", "Block"] and len(rows) == len(names) + 1
        x = client.get(f"/api/cluster-plans/{pid}/export?format=village_ponds&village_name=alpha")
        rows = list(csv.reader(io.StringIO(x.text.lstrip("﻿"))))
        assert {r[0] for r in rows[1:]} == {"Alpha-V"} and len(rows) - 1 == alpha["ponds"]
        a1 = next(r for r in rows[1:] if r[5] == str(wid))
        assert a1[-2:] == ["'=HYPERLINK(1)", "+91 98765 43210"] and a1[11].startswith("https://www.google.com/maps/?q=")

        x = client.get(f"/api/cluster-plans/{pid}/export?format=village_sheet")
        assert x.status_code == 200 and "spreadsheetml" in x.headers["content-type"]
        assert x.headers["content-disposition"].endswith('.xlsx"')
        openpyxl = pytest.importorskip("openpyxl")
        wb = openpyxl.load_workbook(io.BytesIO(x.content))
        assert wb.sheetnames == ["Villages", "Ponds by village", "About this plan"]
        assert wb["Villages"].max_row == len(names) + 1 and wb["Ponds by village"].max_row == in_plan + 1
        assert wb["Villages"]["A1"].value == "Village" and wb["Villages"].freeze_panes == "A2"
        assert str(wb["Villages"]["M2"].value).startswith('=HYPERLINK("https://www.google.com/maps/?q=')
        about = {r[0].value: r[1].value for r in wb["About this plan"].iter_rows(min_row=2)}
        assert about["Plan"] == "Village sheet" and about["For"] == "Every field worker" and about["Ponds"] == in_plan
        assert client.get(f"/api/cluster-plans/{pid}/export?format=nope").status_code == 422
        # the same file inside an ordinary JSON answer (the page saves it): identical bytes, its name and type
        import base64
        w = client.get(f"/api/cluster-plans/{pid}/export?format=village_sheet&wrap=1")
        assert w.status_code == 200 and w.headers["content-type"].startswith("application/json")
        wj = w.json()
        assert base64.b64decode(wj["base64"])[:2] == b"PK" and wj["filename"].endswith(".xlsx") and "spreadsheetml" in wj["content_type"]
        assert openpyxl.load_workbook(io.BytesIO(base64.b64decode(wj["base64"])))["Villages"].max_row == len(names) + 1
        wc = client.get(f"/api/cluster-plans/{pid}/export?format=csv&wrap=1").json()
        assert base64.b64decode(wc["base64"]) == client.get(f"/api/cluster-plans/{pid}/export?format=csv").content
        from app.routers import clusters as rc               # too big for the server: says how to narrow it
        old, rc.MAX_DOWNLOAD = rc.MAX_DOWNLOAD, 100
        try:
            big = client.get(f"/api/cluster-plans/{pid}/export?format=village_sheet")
            assert big.status_code == 413 and "Choose one field worker" in big.json()["detail"]
            assert client.get(f"/api/cluster-plans/{pid}/export?format=village_ponds").status_code == 413
            assert client.get(f"/api/cluster-plans/{pid}/export?format=csv&wrap=1").status_code == 413
        finally:
            rc.MAX_DOWNLOAD = old
        assert client.get("/api/cluster-plans/999999/villages").status_code == 404
    finally:
        client.put(f"/api/water-bodies/{client.ids['A1']}/details", json={})
        client.delete(f"/api/cluster-plans/{pid}")
