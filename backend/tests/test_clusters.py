"""Unit tests for cluster planning (no database needed)."""
import pytest
from pydantic import ValidationError

from app.filters import WaterbodyFilter, build_where, describe
from app.services import cluster_engine as eng
from app.services.clusters import ClusterParams, _mode, to_geojson, unclustered_geojson


def test_cluster_filters_are_parameterised():
    f = WaterbodyFilter.from_params({"cluster": "7", "cluster_plan": "3"})
    wh = build_where(f)
    assert "plan_cluster_member WHERE cluster_id = %(f" in wh.sql
    assert "c.plan_id = %(f" in wh.sql
    assert 7 in wh.params.values() and 3 in wh.params.values()
    assert list(describe(f)) == ["in cluster 7", "in cluster plan 3"]
    assert not f.is_unfiltered()


def test_params_defaults_and_validation():
    p = ClusterParams()
    assert (p.radius_m, p.min_size, p.max_size, p.within) == (1000, 3, 25, "block")
    with pytest.raises(ValidationError):
        ClusterParams(min_size=10, max_size=5)
    with pytest.raises(ValidationError):
        ClusterParams(within="country")
    with pytest.raises(ValidationError):
        ClusterParams(radius_m=10)
    assert ClusterParams().attach_m is None
    with pytest.raises(ValidationError):
        ClusterParams(attach_m=20)


def test_visit_order_starts_near_road_and_walks_nearest_neighbour():
    # four points on a line; the one at x=300 is on the road
    xs, ys = [0.0, 100.0, 300.0, 200.0], [0.0, 0.0, 0.0, 0.0]
    roads = [500.0, 400.0, 5.0, 300.0]
    order, route = eng.visit_order([0, 1, 2, 3], xs, ys, roads)
    assert order == [2, 3, 1, 0]
    assert route == pytest.approx(300.0)
    assert eng.visit_order([], [], [], []) == ([], 0.0)
    # no road distance at all: start from the first member
    assert eng.visit_order([0, 1, 2, 3], xs, ys, [None] * 4)[0][0] == 0


def test_two_opt_shortens_the_greedy_route():
    # from the road (x=0): out to x=1, back to x=-1.5, out to x=3 is 8 m; visiting -1.5 first is 6 m
    xs, ys = [0.0, 1.0, -1.5, 3.0], [0.0] * 4
    assert eng.two_opt([0, 1, 2, 3], xs, ys) == [0, 2, 1, 3]
    # greedy from the road: 0 -> 1 (1 m) -> -2 (3 m) -> 4.5 (6.5 m) = 10.5 m; 2-opt: 0 -> -2 -> 1 -> 4.5 = 8.5 m
    xs, ys = [0.0, 1.0, -2.0, 4.5], [0.0] * 4
    order, route = eng.visit_order([0, 1, 2, 3], xs, ys, [0.0, 9.0, 9.0, 9.0])
    assert order == [0, 2, 1, 3] and route == pytest.approx(8.5)


def _blobs(seed=7, blobs=6, per=40, spread=600.0):
    import random
    r = random.Random(seed)
    X, Y = [], []
    for _ in range(blobs):
        cx, cy = r.uniform(0, 20_000), r.uniform(0, 20_000)
        for _ in range(per):
            X.append(cx + r.gauss(0, spread)); Y.append(cy + r.gauss(0, spread))
    return X, Y


@pytest.mark.parametrize("n_max", [5, 12, 25, 26])
def test_size_cuts_keep_both_limits_and_lose_no_one(n_max):
    X, Y = _blobs()
    g = list(range(len(X)))
    lim = eng.Limits(3, n_max, None)
    pieces = eng.split_to_limits(g, X, Y, lim)
    assert sorted(i for p in pieces for i in p) == g
    assert all(len(p) <= n_max for p in pieces)
    assert all(len(p) >= 3 for p in pieces)          # max >= 2 * min - 1: a size cut never goes under
    # no more clusters than needed per natural cut: at most one extra per 2 of the minimum
    assert len(pieces) <= 2 * -(-len(g) // n_max)


def test_width_cuts_keep_the_width_and_settle_small_pieces():
    X, Y = _blobs(blobs=3, per=30, spread=900.0)
    g = list(range(len(X)))
    lim = eng.Limits(3, None, 1500.0)
    pieces = eng.split_to_limits(g, X, Y, lim)
    assert all(eng.span(p, X, Y) <= 1500.0 for p in pieces)
    kept, left = eng.settle_small(pieces, X, Y, lim)
    assert all(len(p) >= 3 and eng.span(p, X, Y) <= 1500.0 for p in kept)
    assert sorted([i for p in kept for i in p] + left) == g


def test_a_small_piece_joins_a_neighbour_with_room():
    X, Y = [0.0, 10.0, 20.0, 400.0], [0.0] * 4
    lim = eng.Limits(3, 10, None)
    kept, left = eng.settle_small([[0, 1, 2], [3]], X, Y, lim)
    assert kept == [[0, 1, 2, 3]] and left == []
    kept, left = eng.settle_small([[0, 1, 2], [3]], X, Y, eng.Limits(3, 3, None))   # no room
    assert kept == [[0, 1, 2]] and left == [3]
    kept, left = eng.settle_small([[0, 1, 2], [3]], X, Y, eng.Limits(3, None, 100.0))   # too wide together
    assert kept == [[0, 1, 2]] and left == [3]


def test_identical_points_split_by_id_and_leave_the_odd_one():
    X, Y = [5.0] * 7, [5.0] * 7
    lim = eng.Limits(2, 2, None)
    kept, left = eng.settle_small(eng.split_to_limits(list(range(7)), X, Y, lim), X, Y, lim)
    assert sorted(map(len, kept)) == [2, 2, 2] and len(left) == 1


def test_attach_adds_left_overs_to_the_nearest_cluster_with_room():
    #     cluster A: 0..2 at x=0..20      cluster B: 3..5 at x=1000..1020
    X = [0.0, 10.0, 20.0, 1000.0, 1010.0, 1020.0, 300.0, 700.0, 1400.0, 3000.0, 30.0]
    Y = [0.0] * 11
    part = [1] * 10 + [2]                                  # 10 is in another block
    lim = eng.Limits(3, 5, None)
    clusters = [[0, 1, 2], [3, 4, 5]]
    still = eng.attach(clusters, [6, 7, 8, 9, 10], X, Y, part, 500.0, lim)
    assert clusters == [[0, 1, 2, 6], [3, 4, 5, 7, 8]]
    assert still == [9, 10]                               # too far; other block
    # full cluster: the next nearest within reach takes it, else it stays out
    clusters = [[0, 1, 2], [3, 4, 5]]
    assert eng.attach(clusters, [6], X, Y, part, 800.0, eng.Limits(3, 3, None)) == [6]
    # measured to members, not to points attached before (no chaining)
    X2, Y2 = [0.0, 10.0, 20.0, 400.0, 800.0], [0.0] * 5
    clusters = [[0, 1, 2]]
    assert eng.attach(clusters, [3, 4], X2, Y2, [1] * 5, 450.0, eng.Limits(3, None, None)) == [4]


def test_mode_prefers_the_most_common_then_the_smallest():
    assert _mode([3, 1, 3, 1, None, None, None]) == 1
    assert _mode([None]) is None and _mode([]) is None
    assert _mode([7, 7, 2]) == 7


def test_geojson_has_hull_and_label_per_cluster():
    c = {"seq": 1, "name": "X C01", "wb_count": 3, "total_area_ha": 4.2,
         "hull": {"type": "Polygon", "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 0]]]},
         "centroid": {"type": "Point", "coordinates": [0.5, 0.5]}}
    fc = to_geojson([c])
    assert [f["properties"]["kind"] for f in fc["features"]] == ["hull", "label"]
    assert fc["features"][0]["properties"]["id"] == 1 and fc["features"][0]["properties"]["status"] == "proposed"
    loose = unclustered_geojson([{"id": 9, "lon": 85.1234567, "lat": 26.1, "why": "few"}])
    assert loose[0]["properties"] == {"kind": "loose", "wb": 9, "why": "few"}
    assert loose[0]["geometry"]["coordinates"] == [85.123457, 26.1]
