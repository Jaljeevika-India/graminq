"""Gram panchayats, end to end (skipped without TEST_DATABASE_URL).

No state has panchayat boundaries loaded yet, so this path has never run on real rows. Here it runs on a small world, loaded the way
it will be for real: the water bodies are already in the database, then a panchayat layer is uploaded, then the water bodies are
recomputed (Admin -> GIS settings) so they get their panchayat, then the Dashboard counts per panchayat.

        V1      V2    |    V3      V4          panchayats lie inside blocks and group villages:
    ----------------------------------            GP1 = V1 + V2 (block B1)   GP2 = V3 (block B2a)   GP3 = V4 (block B2b, no water bodies)
    D1: block B1      |  D2: B2a    B2b
"""
import os
import sys
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(not os.environ.get("TEST_DATABASE_URL"), reason="TEST_DATABASE_URL not set")
ROOT = Path(__file__).resolve().parents[2]

W, M1, M2, M3, E, S, N = 85.00, 85.05, 85.10, 85.15, 85.20, 25.50, 25.70


def poly(x0, y0, x1, y1):
    return {"type": "Polygon", "coordinates": [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]}


def pond(x, y, side):
    return poly(x, y, x + side, y + side)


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
        r = c.post(f"/api/datasets/{ids['dataset_id']}/features", json={"job_id": ids["job_id"], "srid": 4326,
                   "features": [{"i": i + 1, "p": f[0], "g": f[1]} for i, f in enumerate(features)]})
        assert r.status_code == 200, r.text
        fin = c.post(f"/api/datasets/{ids['dataset_id']}/finish", json={"job_id": ids["job_id"], "status": "complete"})
        assert fin.status_code == 200, fin.text
        return ids["dataset_id"]
    c.upload = upload

    nm = {"name_field": "n"}
    upload("PN state", "admin", [({"n": "PNState"}, poly(W, S, E, N))], nm, "state")
    upload("PN districts", "admin", [({"n": "PN-D1"}, poly(W, S, M2, N)), ({"n": "PN-D2"}, poly(M2, S, E, N))], nm, "district")
    upload("PN blocks", "admin", [({"n": "PN-B1"}, poly(W, S, M2, N)), ({"n": "PN-B2a"}, poly(M2, S, M3, N)), ({"n": "PN-B2b"}, poly(M3, S, E, N))], nm, "block")
    upload("PN villages", "admin", [({"n": "PN-V1"}, poly(W, S, M1, N)), ({"n": "PN-V2"}, poly(M1, S, M2, N)),
                                    ({"n": "PN-V3"}, poly(M2, S, M3, N)), ({"n": "PN-V4"}, poly(M3, S, E, N))], nm, "village")
    wbs = [({"id": "P1"}, pond(85.010, 25.51, 0.001)), ({"id": "P2"}, pond(85.012, 25.52, 0.001)), ({"id": "P3"}, pond(85.020, 25.53, 0.002)),
           ({"id": "P4"}, pond(85.030, 25.54, 0.003)), ({"id": "P5"}, pond(85.040, 25.55, 0.001)),
           ({"id": "X12"}, poly(M1 - 0.0007, 25.58, M1 + 0.0003, 25.581)),            # across V1 / V2, inside GP1
           ({"id": "Q1"}, pond(85.060, 25.52, 0.002)), ({"id": "Q2"}, pond(85.070, 25.54, 0.003)),
           ({"id": "R1"}, pond(85.110, 25.55, 0.005)), ({"id": "R2"}, pond(85.120, 25.56, 0.001)), ({"id": "R3"}, pond(85.130, 25.57, 0.001)),
           ({"id": "Y"}, poly(M2 - 0.0007, 25.545, M2 + 0.0003, 25.546))]        # across GP1 / GP2 (and the block and district border): 7 : 3, centre in GP1
    c.wb_ds = upload("PN water bodies", "waterbody", wbs, {"id_field": "id"})
    c.state = next(u["id"] for u in c.get("/api/states").json() if u["name"] == "PNState")
    c.ids = {r["source_id"]: r["id"] for r in c.get(f"/api/water-bodies?datasets={c.wb_ds}&limit=50").json()["items"]}
    yield c
    for ds in created:
        c.delete(f"/api/datasets/{ds}")


def locs(c, level, extra="", limit=500):
    r = c.get(f"/api/analytics/locations?state={c.state}&loc_level={level}&limit={limit}{('&' + extra) if extra else ''}")
    assert r.status_code == 200, r.text
    return r.json()


def names(d):
    return {r["name"]: r for r in d["rows"]}


def test_1_before_any_panchayats_are_loaded(client):
    d = locs(client, "panchayat", "loc_count=gte:1")
    assert d["rows"] == [] and d["level_available"] is False
    assert client.get("/api/panchayats?block_id=1").json() == []
    assert locs(client, "village")["level_available"] is True


def test_2_loading_a_panchayat_layer_and_recomputing_assigns_the_water_bodies(client):
    client.gp_ds = client.upload("PN panchayats", "admin", [({"n": "PN-GP1"}, poly(W, S, M2, N)), ({"n": "PN-GP2"}, poly(M2, S, M3, N)),
                                                           ({"n": "PN-GP3"}, poly(M3, S, E, N))], {"name_field": "n"}, "panchayat")
    after = 0
    for _ in range(50):                                                   # Admin -> GIS settings -> Recompute, page by page
        r = client.post("/api/water-bodies/recompute", json={"after_id": after, "limit": 1500})
        assert r.status_code == 200, r.text
        if r.json()["done"]:
            break
        after = r.json()["next_after_id"]
    assert client.post("/api/analytics/refresh").status_code == 200
    from app import db
    got = {r["source_id"]: r["gp"] for r in db.fetch_all(
        "SELECT w.source_id, p.name AS gp FROM waterbody w LEFT JOIN admin_unit p ON p.id = w.calc_panchayat_id WHERE w.dataset_id = %s", (client.wb_ds,))}
    assert {k: v for k, v in got.items() if k in ("P1", "X12", "Q2")} == {"P1": "PN-GP1", "X12": "PN-GP1", "Q2": "PN-GP1"}
    assert {got[k] for k in ("R1", "R2", "R3")} == {"PN-GP2"} and got["Y"] == "PN-GP1"
    assert {r["source_id"] for r in db.fetch_all("SELECT source_id FROM waterbody WHERE dataset_id = %s AND cross_panchayat", (client.wb_ds,))} == {"Y"}


def test_2b_assigning_panchayats_alone_gives_the_same_answer_and_leaves_the_rest_alone(client):
    from app import db
    ids = [r["id"] for r in db.fetch_all("SELECT id FROM waterbody WHERE dataset_id = %s ORDER BY id", (client.wb_ds,))]

    def panchayat_state():
        return (db.fetch_all("SELECT id, calc_panchayat_id, cross_panchayat, cross_boundary_flag FROM waterbody WHERE dataset_id = %s ORDER BY id", (client.wb_ds,)),
                db.fetch_all("SELECT s.waterbody_id, s.admin_unit_id, round(s.area_ha::numeric, 6) AS ha FROM waterbody_admin_split s "
                             "JOIN waterbody w ON w.id = s.waterbody_id WHERE w.dataset_id = %s AND s.level = 'panchayat' ORDER BY 1, 2", (client.wb_ds,)))

    def the_rest():
        return db.fetch_all("SELECT id, calc_state_id, calc_district_id, calc_block_id, calc_village_id, road_dist_m, river_dist_m, canal_dist_m, derived_at "
                            "FROM waterbody WHERE dataset_id = %s ORDER BY id", (client.wb_ds,))
    full, rest = panchayat_state(), the_rest()
    assert len(full[1]) == 2                                                      # Y has a share in each of its two panchayats
    with db.long_transaction() as conn:
        conn.execute("UPDATE waterbody SET calc_panchayat_id = NULL, cross_panchayat = false, cross_boundary_flag = false WHERE dataset_id = %s", (client.wb_ds,))
        conn.execute("DELETE FROM waterbody_admin_split WHERE level = 'panchayat' AND waterbody_id = ANY(%s)", (ids,))
    assert db.fetch_one("SELECT jj_assign_panchayats(%s) AS n", (ids,))["n"] == 12
    assert panchayat_state() == full
    assert the_rest() == rest                                                     # distances, other levels, derived_at: untouched
    assert db.fetch_one("SELECT jj_assign_panchayats(%s) AS n", (ids,))["n"] == 0  # nothing left to change
    assert client.post("/api/analytics/refresh").status_code == 200              # the water bodies changed: the summary is out of date


def test_3_the_panchayat_boxes_have_something_to_choose(client):
    blocks = {u["name"]: u["id"] for u in client.get(f"/api/blocks?state_id={client.state}").json()}
    gps = client.get(f"/api/panchayats?block_id={blocks['PN-B1']},{blocks['PN-B2a']}").json()
    assert {g["name"] for g in gps} == {"PN-GP1", "PN-GP2"}
    assert all(g["block_id"] in blocks.values() and g["state_id"] == client.state for g in gps)


def test_4_the_dashboard_counts_per_panchayat(client):
    d = locs(client, "panchayat")
    r = names(d)
    assert d["level_available"] is True
    assert {k: x["water_bodies"] for k, x in r.items()} == {"PN-GP1": 9, "PN-GP2": 3}                  # GP3 holds none: not listed
    total = client.get(f"/api/water-bodies/stats?datasets={client.wb_ds}").json()
    assert sum(x["area_ha"] for x in r.values()) == pytest.approx(total["total_area_ha"], rel=1e-3)   # nothing lost, nothing twice
    assert r["PN-GP1"]["district"] == "PN-D1" and r["PN-GP1"]["block"] == "PN-B1" and r["PN-GP1"]["state"] == "PNState"
    assert (r["PN-GP1"]["villages"], r["PN-GP1"]["blocks"]) == (None, None)
    big = locs(client, "panchayat", "loc_count=gte:5")
    assert set(names(big)) == {"PN-GP1"}
    # Y (7 : 3) counts once, in GP1, and lends 30 % of its area to GP2: the two panchayats together hold the whole area
    y = client.get(f"/api/water-bodies/{client.ids['Y']}").json()
    shares = {x["name"]: x["area_ha"] for x in y["splits"] if x["level"] == "panchayat"}
    assert set(shares) == {"PN-GP1", "PN-GP2"} and shares["PN-GP1"] / (shares["PN-GP1"] + shares["PN-GP2"]) == pytest.approx(0.7, abs=0.02)
    area_cut = (r["PN-GP1"]["area_acres"] + r["PN-GP2"]["area_acres"]) / 2
    assert set(names(locs(client, "panchayat", f"loc_area=gte:{area_cut}"))) in ({"PN-GP1"}, {"PN-GP2"})


def test_5_choosing_a_state_or_district_uses_the_summary_for_panchayats_too(client):
    d1 = client.get(f"/api/districts?state_id={client.state}").json()
    d1 = next(u["id"] for u in d1 if u["name"] == "PN-D1")
    fast = client.get(f"/api/analytics/locations?district={d1}&loc_level=panchayat&limit=50").json()
    live = client.get(f"/api/analytics/locations?district={d1}&loc_level=panchayat&limit=50&area_min=0").json()   # a pond filter: counted live
    assert (fast["strategy"], live["strategy"]) == ("summary", "live")
    assert {(r["name"], r["water_bodies"]) for r in fast["rows"]} == {(r["name"], r["water_bodies"]) for r in live["rows"]} == {("PN-GP1", 9)}
    assert fast["rows"][0]["area_ha"] == pytest.approx(live["rows"][0]["area_ha"], rel=1e-9)


def test_6_villages_say_which_panchayat_they_are_in(client):
    v = names(locs(client, "village"))
    assert v["PN-V1"]["panchayat"] == "PN-GP1" and v["PN-V2"]["panchayat"] == "PN-GP1" and v["PN-V3"]["panchayat"] == "PN-GP2"


def test_7_a_chosen_panchayat_narrows_everything_else(client):
    gps = {u["name"]: u["id"] for u in client.get(
        "/api/panchayats?block_id=" + ",".join(str(b["id"]) for b in client.get(f"/api/blocks?state_id={client.state}").json())).json()}
    stats = client.get(f"/api/water-bodies/stats?datasets={client.wb_ds}&panchayat={gps['PN-GP2']}").json()
    assert stats["total"] == 3
    lst = client.get(f"/api/water-bodies?datasets={client.wb_ds}&panchayat={gps['PN-GP1']}&limit=50").json()
    assert {i["source_id"] for i in lst["items"]} == {"P1", "P2", "P3", "P4", "P5", "X12", "Q1", "Q2", "Y"}
    # villages inside a chosen panchayat: a position relation the summary cannot answer, so it counts live
    r = client.get(f"/api/analytics/locations?panchayat={gps['PN-GP1']}&loc_level=village&limit=50").json()
    assert r["strategy"] == "live" and {x["name"] for x in r["rows"]} == {"PN-V1", "PN-V2"}


def test_8_tiles_of_panchayats(client):
    import math

    import mvt
    def tile(z, lon, lat):
        n = 2 ** z
        t = client.get(f"/api/tiles/analytics/{z}/{int((lon + 180) / 360 * n)}/{int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)}.pbf"
                       f"?state={client.state}&loc_level=panchayat&loc_count=gte:3")
        assert t.status_code == 200
        return mvt.decode(t.content)
    pts = {p["name"]: p for p in tile(7, 85.1, 25.6)["points"]}                 # panchayats are points below zoom 8 ...
    assert set(pts) == {"PN-GP1", "PN-GP2"} and pts["PN-GP1"]["count"] == 9
    assert {p["name"] for p in tile(10, 85.02, 25.55)["locations"]} == {"PN-GP1"}   # ... and outlines from zoom 8


def test_9_a_criterion_per_panchayat_works_in_a_cluster_job(client):
    r = client.post(f"/api/analytics/cluster-jobs?state={client.state}&loc_level=panchayat&loc_count=gte:3&radius_m=5000&min_size=3&max_size=20&within=block",
                    json={"name": "PN job"})
    assert r.status_code == 202, r.text
    assert r.json()["eligible_units"] == 2
    done = client.post(f"/api/analytics/cluster-jobs/{r.json()['id']}/run").json()
    assert done["status"] == "completed" and done["clustered"] == 12
    client.delete(f"/api/cluster-plans/{done['plan_id']}")
