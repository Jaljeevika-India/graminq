"""Unit tests for the filter engine (no database needed)."""
import json

import pytest

from app.filters import WaterbodyFilter, area_class_of, build_where, describe


def test_parse_query_params():
    f = WaterbodyFilter.from_params({
        "block": "42", "area_min": "3", "road_max": "500", "survey": "not_surveyed",
        "area_class": "1-3,3-5", "type": "Tank/Pond|Waterlogged", "near": "river:500,settlement:1000",
    })
    assert f.block == [42] and f.area_min == 3 and f.road_max == 500
    assert f.survey == ["not_surveyed"]
    assert f.area_classes == ["1-3", "3-5"]
    assert f.types == ["Tank/Pond", "Waterlogged"]
    assert [(n.category, n.within_m) for n in f.near] == [("river", 500), ("settlement", 1000)]
    assert f.region() == ("block", [42])


def test_example_query_from_brief():
    """'Water bodies in Block X larger than 3 ha within 500 m of a road' -> one WHERE clause."""
    f = WaterbodyFilter.from_params({"block": "7", "area_min": "3", "road_max": "500"})
    wh = build_where(f)
    assert "w.calc_block_id = ANY(%(f1)s::int[])" in wh.sql
    assert "w.analysis_area_ha >= %(f2)s" in wh.sql
    assert "w.road_dist_m <= %(f3)s" in wh.sql
    assert wh.params == {"f1": [7], "f2": 3.0, "f3": 500.0}
    # inactive / deleted datasets are always excluded
    assert "is_active AND status <> 'deleted'" in wh.sql


def test_several_districts_blocks_villages():
    # multi-select: ?district=12,15 matches either; duplicates and order do not matter; old single ids still work
    f = WaterbodyFilter.from_params({"district": "15,12,15", "village": "901"})
    assert f.district == [12, 15] and f.village == [901]
    assert f.region() == ("village", [901])
    wh = build_where(f)
    assert "w.calc_district_id = ANY(%(f1)s::int[])" in wh.sql and "w.calc_village_id = ANY(%(f2)s::int[])" in wh.sql
    assert wh.params["f1"] == [12, 15]
    with pytest.raises(ValueError, match="ids separated by commas"):
        WaterbodyFilter.from_params({"block": "7,x"})
    assert WaterbodyFilter.from_params({"block": ""}).block is None


def test_without_region_and_prefix():
    f = WaterbodyFilter.from_params({"district": "3", "block": "7", "area_min": "1"})
    wh = build_where(f.without_region(), prefix="g")
    assert "calc_block_id" not in wh.sql and "calc_district_id" not in wh.sql
    assert list(wh.params) == ["g1"]


def test_area_classes_are_half_open():
    wh = build_where(WaterbodyFilter(area_classes=["1-3", "gt5"]))
    assert "(w.analysis_area_ha >= 1.0 AND w.analysis_area_ha < 3.0)" in wh.sql
    assert "(w.analysis_area_ha >= 5.0)" in wh.sql
    assert area_class_of(0.05) == "lt0.1"
    assert area_class_of(1.0) == "1-3"
    assert area_class_of(3.0) == "3-5"
    assert area_class_of(250) == "gt5"


def test_polygon_and_near_filters_are_parameterised():
    poly = {"type": "Polygon", "coordinates": [[[85, 25], [86, 25], [86, 26], [85, 25]]]}
    f = WaterbodyFilter.from_params({"polygon": json.dumps(poly), "near": "river:250,settlement:1000"})
    wh = build_where(f)
    assert "ST_GeomFromGeoJSON" in wh.sql
    assert "w.river_dist_m <=" in wh.sql          # river / canal / road: precomputed, indexed distance
    assert "ST_DWithin" in wh.sql                 # other layers: live proximity search
    assert json.loads(next(v for v in wh.params.values() if isinstance(v, str) and v.startswith("{"))) == poly


@pytest.mark.parametrize("params", [
    {"survey": "bogus"}, {"area_class": "9-99"}, {"near": "river"}, {"near": "volcano:10"},
    {"area_min": "abc"}, {"polygon": '{"type":"Point","coordinates":[1,2]}'},
])
def test_invalid_filters_raise(params):
    with pytest.raises(ValueError):
        build_where(WaterbodyFilter.from_params(params))


def test_sql_injection_is_not_possible_through_values():
    f = WaterbodyFilter.from_params({"q": "1; DROP TABLE waterbody; --", "type": "x'); DELETE FROM dataset; --"})
    wh = build_where(f)
    assert "DROP" not in wh.sql and "DELETE" not in wh.sql
    assert any("DROP" in str(v) for v in wh.params.values())


def test_field_worker_assignment_filter():
    wh = build_where(WaterbodyFilter(assigned_to=5))
    assert "field_assignment" in wh.sql and 5 in wh.params.values()


def test_describe():
    f = WaterbodyFilter.from_params({"area_min": "3", "road_max": "500", "survey": "not_surveyed"})
    assert list(describe(f)) == ["area ≥ 3.0 ha", "road distance ≤ 500 m", "survey: not_surveyed"]
