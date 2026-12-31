"""One site, several databases (app/federation.py): which database answers, and how answers are joined."""
import json
import os

import pytest

from app import federation as fed
from app import mvt

REMOTE = json.dumps([{"url": "https://second.example", "states": [10000001, 30000001],
                      "bboxes": [[72.6, 15.6, 80.9, 22.1], [74.0, 21.0, 82.8, 26.9]]}])
MH, MP, BIHAR, TG = 10000001, 30000001, 1, 20000001


@pytest.fixture
def two_databases(monkeypatch):
    from app.config import get_settings
    monkeypatch.setattr(get_settings(), "remote_sites", REMOTE)
    monkeypatch.setattr(fed, "_boxes_here", lambda: [(83.3, 24.3, 88.3, 27.6), (77.2, 15.8, 81.4, 19.95)])  # Bihar, TG
    return fed.remotes()[0]


def plan(method, url, body=b""):
    from urllib.parse import parse_qs, urlsplit
    u = urlsplit(url)
    return fed.plan(method, u.path, parse_qs(u.query, keep_blank_values=True), body)


def test_each_request_goes_to_the_database_of_its_state(two_databases):
    r = two_databases
    cases = {
        ("GET", f"/api/water-bodies/stats?state={MH}"): ("remote", r),
        ("GET", f"/api/water-bodies/stats?state={BIHAR}"): ("local", None),
        ("GET", f"/api/water-bodies/stats?state={MH}&district=10000026&block=10000286,10000287"): ("remote", r),
        ("GET", "/api/water-bodies/10079682"): ("remote", r),               # a Maharashtra pond (by its id)
        ("PATCH", "/api/water-bodies/20048000/status"): ("local", None),    # a Telangana pond
        ("POST", "/api/water-bodies/30000005/surveys"): ("remote", r),
        ("GET", "/api/admin-units/10000026?geometry=true"): ("remote", r),
        ("GET", f"/api/districts?state_id={MP}"): ("remote", r),
        ("GET", "/api/villages?district_id=26"): ("local", None),
        ("GET", "/api/tiles/layers/1003/8/180/114.pbf"): ("remote", r),     # Maharashtra rivers
        ("GET", "/api/tiles/layers/3/8/180/114.pbf"): ("local", None),      # Bihar roads
        ("POST", f"/api/state-packs/{MH}/touch"): ("remote", r),
        ("GET", "/api/photos/1000000005"): ("remote", r),                   # made online in the other database
        ("GET", "/api/photos/5"): ("local", None),
        ("PATCH", "/api/clusters/56"): ("local", None),
        ("POST", "/api/auth/login"): ("local", None),
        ("GET", "/api/users"): ("local", None),
        ("GET", "/api/boundaries"): ("local", None),                       # drawn boundaries: all in the main database
        ("PUT", "/api/boundaries/7"): ("local", None),
        ("GET", f"/api/tiles/waterbodies/6/45/28.pbf?state={MH}"): ("remote", r),
        ("GET", "/api/tiles/waterbodies/8/188/109.pbf"): ("local", None),   # over Bihar only
        ("GET", "/api/tiles/admin/8/180/114.pbf"): ("remote", r),           # over Maharashtra only
    }
    for (method, url), (kind, site) in cases.items():
        p = plan(method, url)
        assert (p.kind, p.site) == (kind, site), (method, url, p)


def test_requests_about_several_databases_are_joined(two_databases):
    r = two_databases
    for url, merge in {"/api/states": "units", "/api/water-bodies/stats": "stats",
                       f"/api/water-bodies/stats?state={BIHAR},{MH}": "stats", "/api/water-bodies?sort=area_desc": "list",
                       "/api/water-bodies/breakdown": "breakdown", "/api/meta": "meta", "/api/state-packs": "packs",
                       f"/api/admin-units/outlines?ids=26,10000026": "outlines", "/api/admin-units/search?q=pune": "search",
                       "/api/export?format=csv&part=body": "export", "/api/assignments": "concat"}.items():
        p = plan("GET", url)
        assert (p.kind, p.merge, p.sites) == ("merge", merge, [None, r]), url
    border = plan("GET", "/api/tiles/waterbodies/7/91/58.pbf")             # Telangana - Maharashtra border
    assert (border.kind, border.merge) == ("merge", "tile") and border.sites == [None, r]
    mixed = plan("POST", "/api/assignments", json.dumps({"user_id": 3, "waterbody_ids": [5, 10000007]}).encode())
    assert (mixed.kind, mixed.merge) == ("merge", "assign")
    across = plan("POST", f"/api/cluster-plans?state={BIHAR},{MH}")
    assert (across.kind, across.status) == ("refuse", 422)
    # a part of a two-state selection names both states and one district: the district decides
    assert plan("POST", f"/api/cluster-plans?state={BIHAR},{MH}&district=26").kind == "local"
    assert plan("POST", f"/api/cluster-plans?state={BIHAR},{MH}&district=10000026").site is r
    assert plan("GET", f"/api/water-bodies/stats?state={BIHAR},{MH}&district=10000026&block=10000286").site is r
    q = {"state": [f"{BIHAR},{MH}"], "district": ["26,10000026"]}
    assert fed.site_query(q, None) == {"state": [str(BIHAR)], "district": ["26"]}
    assert fed.site_query(q, r) == {"state": [str(MH)], "district": ["10000026"]}
    assert fed.site_query({"state": [str(BIHAR)], "district": ["10000026"]}, None) is None    # holds none of the districts
    assert fed.site_query({"state": [str(BIHAR)], "district": ["10000026"]}, r) == {"district": ["10000026"]}


def test_a_plan_file_is_saved_where_its_ponds_are(two_databases):
    r = two_databases

    def pkg(*wbs):
        return json.dumps({"package": {"type": "FeatureCollection", "features": [
            {"type": "Feature", "properties": {"layer": "cluster", "seq": 1}, "geometry": None}, *wbs]}}).encode()

    def wb(wid=None, lon=None, lat=None):
        return {"type": "Feature", "properties": {"layer": "waterbody", "waterbody_id": wid, "source_id": "x"},
                "geometry": {"type": "Polygon", "coordinates": [[[lon, lat], [lon + 0.001, lat], [lon, lat + 0.001], [lon, lat]]]}
                if lon is not None else None}
    assert plan("POST", "/api/cluster-plans/import", pkg(wb(10079682), wb(10079700))).site is r         # Maharashtra ponds
    assert plan("POST", "/api/cluster-plans/import", pkg(wb(15, 85.1, 25.6))).kind == "local"            # Bihar
    # new ponds (no app id): by the state outlines of this database, else the other database's boxes
    here = {(85.1, 25.6)}
    from unittest import mock
    with mock.patch.object(fed, "_owners_at", lambda pts: {None if tuple(p[:2]) in here else r for p in pts}):
        assert plan("POST", "/api/cluster-plans/import", pkg(wb(None, 73.85, 18.52))).site is r          # near Pune
        assert plan("POST", "/api/cluster-plans/import", pkg(wb(None, 85.1, 25.6))).kind == "local"      # in Bihar
    both = plan("POST", "/api/cluster-plans/import", pkg(wb(15), wb(10079682)))
    assert (both.kind, both.status) == ("refuse", 422)
    assert plan("POST", "/api/cluster-plans/import", b"not json").kind == "local"


AP, WB = 40000001, 50000001


def test_each_other_database_has_its_own_online_numbers(monkeypatch):
    """Two other databases: each numbers the rows made online in it from its own online_from."""
    from app.config import get_settings
    second = json.loads(REMOTE)[0]
    third = {"url": "https://third.example", "states": [AP, WB], "online_from": 1_100_000_000,
             "bboxes": [[76.7, 12.6, 84.8, 19.95], [85.8, 21.5, 89.9, 27.3]]}
    monkeypatch.setattr(get_settings(), "remote_sites", json.dumps([second, third]))
    monkeypatch.setattr(fed, "_boxes_here", lambda: [(83.3, 24.3, 88.3, 27.6), (77.2, 15.8, 81.4, 19.95)])
    r2, r3 = fed.remotes()
    assert r2.online_from == 1_000_000_000 and r3.online_from == 1_100_000_000     # the first keeps its old numbers
    for (method, url), site in {
        ("GET", "/api/photos/1000000005"): r2, ("GET", "/api/cluster-plans/1099999999"): r2,
        ("GET", "/api/cluster-plans/1100000003"): r3, ("PATCH", "/api/clusters/1100000010"): r3,
        ("GET", "/api/photos/5"): None, ("GET", "/api/photos/1200000000"): None,
        ("GET", f"/api/water-bodies/stats?state={AP}"): r3, ("GET", "/api/water-bodies/50000123"): r3,
        ("GET", f"/api/water-bodies/stats?state={MH}"): r2,
    }.items():
        assert plan(method, url).site is site, (method, url)
    assert plan("GET", "/api/states").sites == [None, r2, r3]
    assert plan("GET", f"/api/water-bodies/stats?state={AP},{WB}").site is r3
    s = plan("GET", f"/api/water-bodies/stats?state={MH},{AP}")
    assert (s.kind, s.sites) == ("merge", [r2, r3])
    assert plan("POST", f"/api/cluster-plans?state={MH},{AP}").kind == "refuse"


def test_new_ponds_go_to_the_state_whose_outline_holds_them(monkeypatch):
    """Boxes of neighbouring states overlap (Maharashtra, Andhra Pradesh): the state outline decides, boxes only
    where no outline is known."""
    from app import db
    from app.config import get_settings
    third = {"url": "https://third.example", "states": [AP], "online_from": 1_100_000_000, "bboxes": [[76.7, 12.6, 84.8, 19.95]]}
    monkeypatch.setattr(get_settings(), "remote_sites", json.dumps([json.loads(REMOTE)[0], third]))
    r2, r3 = fed.remotes()
    at = {(78.0, 17.0): AP, (79.0, 19.0): MH, (85.1, 25.6): BIHAR}             # 79, 19 lies in both boxes
    monkeypatch.setattr(db, "fetch_all", lambda q, p: [{"n": i + 1, "state": at.get((x, y))}
                                                       for i, (x, y) in enumerate(zip(p["x"], p["y"]))])
    assert fed._owners_at([[78.0, 17.0]]) == {r3}
    assert fed._owners_at([[79.0, 19.0]]) == {r2}
    assert fed._owners_at([[85.1, 25.6]]) == {None}
    assert fed._owners_at([[80.0, 14.0]]) == {r3}                               # no outline known: the box


def test_one_database_only_means_no_change(monkeypatch):
    from app.config import get_settings
    monkeypatch.setattr(get_settings(), "remote_sites", "")
    assert plan("GET", f"/api/water-bodies/stats?state={MH}").kind == "local"
    assert plan("GET", "/api/states").kind == "local"


def test_joined_statistics_add_up():
    a = {"total": 10, "total_area_ha": 20.0, "area_unknown": 0, "avg_area_ha": 2.0, "gt1": 4, "roads_loaded": False,
         "area_classes": {"lt0.1": 1, "gt5": 2}, "road": {"lt100": 1, "unknown": 0}, "region_area_ha": None,
         "river": {"loaded": True, "lt500": 2}, "largest": {"id": 1, "area_ha": 9.0}, "smallest": {"id": 2, "area_ha": 0.1}}
    b = {"total": 30, "total_area_ha": 40.0, "area_unknown": 10, "avg_area_ha": 2.0, "gt1": 6, "roads_loaded": True,
         "area_classes": {"lt0.1": 3, "gt5": 0}, "road": {"lt100": 2, "unknown": 5}, "region_area_ha": None,
         "river": {"loaded": False, "lt500": 1}, "largest": {"id": 7, "area_ha": 15.0}, "smallest": {"id": 8, "area_ha": 0.05}}
    s = fed.merge_stats([a, b])
    assert s["total"] == 40 and s["total_area_ha"] == 60.0 and s["gt1"] == 10 and s["roads_loaded"] is True
    assert s["area_classes"] == {"lt0.1": 4, "gt5": 2} and s["road"] == {"lt100": 3, "unknown": 5}
    assert s["river"] == {"loaded": True, "lt500": 3}
    assert s["avg_area_ha"] == pytest.approx(60.0 / 30)                     # over the ponds with a known area
    assert s["largest"]["id"] == 7 and s["smallest"]["id"] == 8 and s["region_area_ha"] is None
    assert fed.merge_stats([{**a, "region_area_ha": 5.0}, {**b, "region_area_ha": 2.5}])["region_area_ha"] == 7.5


def test_joined_lists_keep_the_order_and_the_page():
    a = {"total": 3, "total_area_ha": 6.0, "items": [{"id": 1, "area_ha": 5.0}, {"id": 2, "area_ha": 1.0}, {"id": 3, "area_ha": None}]}
    b = {"total": 2, "total_area_ha": 7.0, "items": [{"id": 10000001, "area_ha": 6.0}, {"id": 10000002, "area_ha": 0.5}]}
    page = fed.merge_list([a, b], "area_desc", limit=2, offset=1)
    assert [i["id"] for i in page["items"]] == [1, 2] and page["total"] == 5 and page["total_area_ha"] == 13.0
    assert [i["id"] for i in fed.merge_list([a, b], "area_asc", 10, 0)["items"]] == [10000002, 2, 1, 10000001, 3]
    br = fed.merge_breakdown([{"level": "district", "rows": [{"id": 5, "name": "Patna", "count": 3, "area_ha": 1.0},
                                                              {"id": 10000026, "name": "Pune", "count": 1, "area_ha": 0.5}],
                               "unassigned": 2},
                              {"level": "district", "rows": [{"id": 10000026, "name": "Pune", "count": 9, "area_ha": 4.0}],
                               "unassigned": 1}])
    assert br["rows"] == [{"id": 10000026, "name": "Pune", "count": 10, "area_ha": 4.5},
                          {"id": 5, "name": "Patna", "count": 3, "area_ha": 1.0}] and br["unassigned"] == 3
    assert fed.merge_by_type([[{"type": "Tank", "count": 2, "area_ha": 1.0}], [{"type": "Tank", "count": 3, "area_ha": 2.0},
                                                                              {"type": "Lake", "count": 1, "area_ha": 9.0}]]) == \
        [{"type": "Tank", "count": 5, "area_ha": 3.0}, {"type": "Lake", "count": 1, "area_ha": 9.0}]
    assert fed.merge_extent([[83, 24, 88, 27], None, [72, 15, 82, 26]]) == [72, 15, 88, 27]


def test_tiles_from_two_databases_join_into_one(tmp_path):
    if not os.environ.get("TEST_DATABASE_URL"):
        pytest.skip("needs PostGIS to make tiles")
    import psycopg
    from mvt import decode
    sql = """SELECT ST_AsMVT(t, %s, 4096, 'geom') FROM (SELECT %s::bigint AS id, %s::text AS survey, %s::float8 AS area_ha,
               ST_AsMVTGeom(ST_Transform(ST_SetSRID(ST_MakePoint(%s, 25.5), 4326), 3857), ST_TileEnvelope(6, 47, 27)) AS geom) t"""
    with psycopg.connect(os.environ["TEST_DATABASE_URL"]) as c:
        c.execute("CREATE EXTENSION IF NOT EXISTS postgis")     # may run before test_integration has migrated it
        a = bytes(c.execute(sql, ("points", 1, "surveyed", 1.5, 85.0)).fetchone()[0])
        b = bytes(c.execute(sql, ("points", 2, "not_surveyed", 2.5, 85.5)).fetchone()[0])
        other = bytes(c.execute(sql, ("clusters", 3, "surveyed", 9.0, 86.0)).fetchone()[0])
    joined = decode(mvt.merge([a, b, other]))
    assert sorted((f["id"], f["survey"], f["area_ha"]) for f in joined["points"]) == [(1, "surveyed", 1.5), (2, "not_surveyed", 2.5)]
    assert [(f["id"], f["survey"]) for f in joined["clusters"]] == [(3, "surveyed")]
    assert {(f["x"], f["y"]) for f in joined["points"]} == {(f["x"], f["y"]) for t in (a, b) for f in decode(t)["points"]}
    assert mvt.merge([a, b""]) == a and mvt.merge([]) == b""
