"""Unit tests for the Dashboard's location criteria and the pieces around them (no database needed)."""
import pytest

from app import criteria as cr
from app.criteria import Criterion, parse_criterion, parse_location
from app.federation import merge_locations
from app.filters import UnitSet, WaterbodyFilter, describe
from app.services import analytics
from app.services.clusters import ClusterParams
from app.units import ACRES_PER_HA


def param_bag():
    values = []

    def p(v):
        values.append(v)
        return f"%(p{len(values)})s"
    return p, values


# ---------------------------------------------------------------------------
# parsing
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("text,op,a,b", [
    ("gte:50", "gte", 50, None), ("lte:5", "lte", 5, None), ("gt:49", "gt", 49, None), ("lt:3", "lt", 3, None),
    ("eq:12", "eq", 12, None), ("btw:10:50", "btw", 10, 50), (" GTE : 7 ", "gte", 7, None),
])
def test_count_criteria_parse(text, op, a, b):
    c = parse_criterion(text, "count")
    assert (c.op, c.a, c.b) == (op, a, b)


def test_area_criteria_units_and_default():
    assert parse_criterion("gte:50", "area").unit == "ac"                 # acres unless said otherwise
    assert parse_criterion("gte:50:ac", "area").unit == "ac"
    assert parse_criterion("btw:100:500:ha", "area").unit == "ha"
    assert parse_criterion("lt:2.5:km2", "area").a == 2.5
    assert parse_criterion("", "area") is None and parse_criterion(None, "count") is None


@pytest.mark.parametrize("text,kind,message", [
    ("min:5", "count", "unknown condition"),
    ("gte", "count", "needs one number"),
    ("gte:1:2", "count", "needs one number"),
    ("btw:5", "count", "needs two numbers"),
    ("gte:abc", "count", "not a number"),
    ("gte:nan", "count", "not a number"),
    ("gte:inf", "area", "not a number"),
    ("gte:-1", "count", "cannot be negative"),
    ("gte:2.5", "count", "whole number"),
    ("btw:50:10", "count", "larger than the maximum"),
    ("btw:500:100:ac", "area", "larger than the maximum"),
    ("lt:0", "count", "nothing is less than 0"),
    ("gte:5:acre", "area", "unknown unit"),
    ("gte:1e30", "area", "too large"),
])
def test_bad_criteria_say_what_is_wrong(text, kind, message):
    with pytest.raises(ValueError, match=message):
        parse_criterion(text, kind)


def test_location_needs_a_known_level_and_a_threshold():
    assert parse_location("village", None, None) is None                  # the level alone only picks what the table lists
    lc = parse_location(None, "gte:50", "gte:50:ac")
    assert lc.level == "village" and lc.count.a == 50 and lc.area.unit == "ac"
    with pytest.raises(ValueError, match="Aggregation level"):
        parse_location("country", "gte:1", None)


def test_words_describe_what_qualifies():
    assert parse_location("village", "gte:50", "gte:50:ac").words() == "villages with at least 50 water bodies and at least 50 acres"
    assert parse_location("district", None, "btw:1000:5000:ac").words() == "districts with between 1,000 and 5,000 acres"
    assert parse_location("block", "lt:10", None).words() == "blocks with fewer than 10 water bodies"
    assert parse_location("state", None, "gt:2.5:km2").words() == "states with more than 2.5 km²"


def test_round_trip_through_the_url_form():
    for text, kind in (("gte:50", "count"), ("btw:10:50", "count"), ("btw:100:500:ha", "area"), ("lt:2.5:km2", "area"), ("gte:7:ac", "area")):
        assert cr.to_param(parse_criterion(text, kind), kind) == text


# ---------------------------------------------------------------------------
# SQL (parameterised, areas converted to hectares so the column's index can be used)
# ---------------------------------------------------------------------------
def test_count_sql_is_parameterised():
    p, v = param_bag()
    assert cr.count_sql(Criterion(op="gte", a=50), "h.n", p) == "h.n >= %(p1)s" and v == [50]
    p, v = param_bag()
    assert cr.count_sql(Criterion(op="btw", a=10, b=50), "h.n", p) == "(h.n >= %(p1)s AND h.n <= %(p2)s)" and v == [10, 50]


@pytest.mark.parametrize("unit,per_ha", [("ac", ACRES_PER_HA), ("ha", 1.0), ("km2", 0.01)])
def test_area_thresholds_are_converted_to_hectares(unit, per_ha):
    p, v = param_bag()
    sql = cr.area_sql(Criterion(op="gte", a=100, unit=unit), "h.area_ha", p)
    assert sql == "h.area_ha >= %(p1)s"
    assert v == [pytest.approx(100 / per_ha)]


def test_the_brief_conversions():
    assert ACRES_PER_HA == pytest.approx(2.47105, abs=1e-5)               # 1 hectare is about 2.47105 acres
    assert cr.AREA_UNITS["km2"] * 100 == pytest.approx(1.0)               # 1 km² = 100 ha ...
    assert ACRES_PER_HA * 100 == pytest.approx(247.105, abs=1e-3)         # ... = about 247.105 acres


def test_exact_area_compares_two_decimals_as_shown():
    p, v = param_bag()
    sql = cr.area_sql(Criterion(op="eq", a=50, unit="ac"), "h.area_ha", p)
    assert "round((h.area_ha * " in sql and "::numeric, 2) = round(%(p1)s::numeric, 2)" in sql and v == [50]


def test_both_criteria_must_hold():
    lc = parse_location("village", "gte:50", "gte:50:ac")
    p, v = param_bag()
    sql = cr.criteria_sql(lc, "h.n", "h.area_ha", p)
    assert sql == "h.n >= %(p1)s AND h.area_ha >= %(p2)s"
    assert v[0] == 50 and v[1] == pytest.approx(50 / ACRES_PER_HA)


# ---------------------------------------------------------------------------
# the criteria are part of the shared filter
# ---------------------------------------------------------------------------
def test_filter_reads_the_criteria_from_the_url_keys():
    f = WaterbodyFilter.from_params({"state": "1", "loc_level": "block", "loc_count": "gte:500"})
    assert f.loc.level == "block" and f.loc.count.a == 500 and f.loc.area is None
    assert not f.is_unfiltered()
    assert "in blocks with at least 500 water bodies" in list(describe(f))
    assert WaterbodyFilter.from_params({"loc_level": "village"}).loc is None
    with pytest.raises(ValueError, match="cannot be negative"):
        WaterbodyFilter.from_params({"loc_count": "gte:-4"})


# ---------------------------------------------------------------------------
# which units "inside the chosen places" means, and when only a count of the ponds can say
# ---------------------------------------------------------------------------
def scope(level, **chosen):
    p, v = param_bag()
    return analytics._unit_scope(WaterbodyFilter(**chosen), level, p), v


def test_scope_without_places_is_everything():
    assert scope("village") == ("TRUE", [])


def test_scope_of_a_higher_place_uses_the_units_own_ancestors():
    sql, v = scope("village", district=[7, 8])
    assert sql == "u.district_id = ANY(%(p1)s::int[])" and v == [[7, 8]]
    sql, _ = scope("block", state=[1], district=[7])
    assert sql == "u.state_id = ANY(%(p1)s::int[]) AND u.district_id = ANY(%(p2)s::int[])"


def test_scope_at_the_level_chosen_is_the_units_themselves():
    assert scope("district", district=[7])[0] == "u.id = ANY(%(p1)s::int[])"
    assert scope("village", block=[3], village=[9])[0] == "u.block_id = ANY(%(p1)s::int[]) AND u.id = ANY(%(p2)s::int[])"


def test_scope_needs_a_count_when_a_place_is_deeper_than_the_level():
    assert scope("district", block=[3])[0] is None            # districts that hold the chosen blocks: only a count says how many
    assert scope("state", district=[3])[0] is None
    assert scope("village", panchayat=[5])[0] is None         # a panchayat is tied to villages by position
    assert scope("panchayat", village=[9])[0] is None
    assert scope("block", panchayat=[5])[0] is None


def test_scope_of_panchayats_follows_their_block_district_and_state():
    assert scope("panchayat") == ("TRUE", [])
    sql, v = scope("panchayat", state=[1], district=[7], block=[3, 4])
    assert sql == "u.state_id = ANY(%(p1)s::int[]) AND u.district_id = ANY(%(p2)s::int[]) AND u.block_id = ANY(%(p3)s::int[])" and v == [[1], [7], [3, 4]]
    assert scope("panchayat", block=[3], panchayat=[5])[0] == "u.block_id = ANY(%(p1)s::int[]) AND u.id = ANY(%(p2)s::int[])"


def test_attribute_filters_rule_out_the_summary():
    assert not analytics.has_attribute_filters(WaterbodyFilter(state=[1], district=[2]))
    assert not analytics.has_attribute_filters(WaterbodyFilter.from_params({"loc_count": "gte:5"}))
    assert analytics.has_attribute_filters(WaterbodyFilter(survey=["surveyed"]))
    assert analytics.has_attribute_filters(WaterbodyFilter(area_min=0.5))
    assert analytics.has_attribute_filters(WaterbodyFilter(unit_set=UnitSet(level="village", ids=[1])))


# ---------------------------------------------------------------------------
# several databases: locations are joined and ordered the way each database orders its own
# ---------------------------------------------------------------------------
def loc(i, name, n, ha, **kw):
    return {"id": i, "name": name, "water_bodies": n, "area_ha": ha, "avg_area_ha": ha / n, "state": kw.get("state", "S"),
            "district": "D", "block": "B", "villages": None}


def answer(rows, **kw):
    return {"level": "village", "rows": rows, "total": len(rows), "limit": 50, "offset": 0,
            "totals": {"locations": len(rows), "water_bodies": sum(r["water_bodies"] for r in rows),
                       "area_ha": sum(r["area_ha"] for r in rows), "area_acres": 0, "villages": len(rows)},
            "scope": {"locations": 10, "water_bodies": 100, "area_ha": 50.0, "area_acres": 0},
            "level_available": True, "strategy": kw.get("strategy", "summary"), "ms": kw.get("ms", 5)}


def test_merge_orders_rows_of_all_databases_and_adds_the_totals():
    a = answer([loc(1, "A", 60, 10.0), loc(2, "B", 50, 30.0)], ms=7)
    b = answer([loc(10_000_001, "C", 80, 5.0), loc(10_000_002, "D", 50, 4.0)], strategy="live", ms=20)
    out = merge_locations([a, b], "count", "desc", 3, 0)
    assert [r["name"] for r in out["rows"]] == ["C", "A", "B"]                       # 80, 60, then 50 (B before D by name)
    assert out["total"] == 4 and out["totals"]["water_bodies"] == 240
    assert out["totals"]["area_ha"] == pytest.approx(49.0) and out["totals"]["villages"] == 4
    assert out["scope"]["water_bodies"] == 200 and out["strategy"] == "mixed" and out["ms"] == 20
    second = merge_locations([a, b], "count", "desc", 3, 3)
    assert [r["name"] for r in second["rows"]] == ["D"] and second["offset"] == 3


def test_merge_sorts_ascending_and_by_area():
    a = answer([loc(1, "A", 60, 10.0)])
    b = answer([loc(2, "B", 50, 30.0)])
    assert [r["name"] for r in merge_locations([a, b], "area", "asc", 10, 0)["rows"]] == ["A", "B"]
    assert [r["name"] for r in merge_locations([a, b], "area", "desc", 10, 0)["rows"]] == ["B", "A"]
    assert [r["name"] for r in merge_locations([a, b], "name", "asc", 10, 0)["rows"]] == ["A", "B"]


# ---------------------------------------------------------------------------
# cluster rules added for the Dashboard
# ---------------------------------------------------------------------------
def test_min_area_rule_is_optional_and_validated():
    assert ClusterParams().min_area_ha is None
    assert ClusterParams(min_area_ha=2.5).min_area_ha == 2.5
    with pytest.raises(ValueError):
        ClusterParams(min_area_ha=-1)


def test_the_timing_report_can_be_read_while_requests_are_recorded():
    """A deque cannot be iterated while another thread appends to it: the report takes a snapshot under a lock."""
    import threading
    stop = threading.Event()

    def writer():
        while not stop.is_set():
            analytics.record("probe", 1.0, "summary")
    threads = [threading.Thread(target=writer) for _ in range(4)]
    for t in threads:
        t.start()
    try:
        for _ in range(400):
            analytics.timing_report()                       # must never raise "deque mutated during iteration"
    finally:
        stop.set()
        for t in threads:
            t.join()
    assert analytics.timing_report()["by_kind"]["probe"]["n"] >= 1
