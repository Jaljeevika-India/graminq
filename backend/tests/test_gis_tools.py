"""GIS tooling tests (no database): TopoJSON decoding, geometry repair, area CRS."""
from pathlib import Path

import geopandas as gpd
import pytest
import shapely
from shapely.geometry import MultiPolygon, Polygon

from import_dataset import inspect, read_any, repair
from load_admin_boundaries import clean, decode_arcs, to_shape

ROOT = Path(__file__).resolve().parents[2]


def test_topojson_decode_delta_and_reversed_arcs():
    topo = {
        "transform": {"scale": [1, 1], "translate": [0, 0]},
        "arcs": [[[0, 0], [10, 0], [0, 10]], [[10, 10], [-10, 0], [0, -10]]],
    }
    arcs = decode_arcs(topo)
    assert arcs[0] == [(0, 0), (10, 0), (10, 10)]
    g = to_shape(arcs, {"type": "Polygon", "arcs": [[0, 1]]})
    assert g.geom_type == "MultiPolygon" and g.area == 100
    # reversed arc (~0 == -1)
    g2 = to_shape(arcs, {"type": "Polygon", "arcs": [[~1, ~0]]})
    assert g2.area == 100


def test_repair_bowtie_with_make_valid():
    bowtie = Polygon([(0, 0), (2, 2), (2, 0), (0, 2), (0, 0)])
    assert not bowtie.is_valid
    fixed, was_invalid, reason, method = repair(bowtie, want_polygon=True)
    assert was_invalid and method == "make_valid" and "Self-intersection" in reason
    assert fixed.is_valid and fixed.geom_type == "MultiPolygon"
    assert fixed.area == pytest.approx(2.0)
    g, rep = clean(MultiPolygon([bowtie]))
    assert rep and g.is_valid


def test_valid_geometry_untouched():
    sq = Polygon([(0, 0), (1, 0), (1, 1), (0, 1)])
    fixed, was_invalid, _, method = repair(sq, want_polygon=True)
    assert not was_invalid and method is None and fixed.equals(MultiPolygon([sq]))


def test_equal_area_crs_vs_7755_bias():
    """1 ha square near Patna: EPSG:6933 is exact; EPSG:7755 under-reports (~3.8%)."""
    # build ~100m x 100m square in UTM45N, measure in the other CRSs
    sq = gpd.GeoSeries([shapely.box(300000, 2800000, 300100, 2800100)], crs=32645).to_crs(4326)
    from pyproj import Geod
    true = abs(Geod(ellps="WGS84").geometry_area_perimeter(sq.iloc[0])[0])
    a6933 = sq.to_crs(6933).area.iloc[0]
    a7755 = sq.to_crs(7755).area.iloc[0]
    assert abs(a6933 - true) / true < 0.001
    assert (true - a7755) / true > 0.03


def test_inspect_sample_kml():
    sample = ROOT / "sample_data" / "nwic_bihar_sample_300.kml"
    from import_dataset import Log
    gdf, crs = read_any(sample, Log())
    rep = inspect(gdf, sample, crs, Log())
    assert rep["features"] == 300
    assert rep["crs"] == "EPSG:4326"
    assert set(rep["geometry_types"]) <= {"MultiPolygon", "Polygon"}
    assert rep["duplicate_ids"] == 0
    assert "area_ha" in rep["area_fields"]


def test_csv_points(tmp_path):
    p = tmp_path / "pts.csv"
    p.write_text("waterbody_id,latitude,longitude,name\nWB001,18.5204,73.8567,a\nWB002,18.5221,73.8592,b\nWB003,,,c\n")
    from import_dataset import Log
    log = Log()
    gdf, crs = read_any(p, log)
    assert len(gdf) == 3 and gdf.geometry.iloc[0].x == pytest.approx(73.8567)
    assert gdf.geometry.iloc[2] is None
    assert any(l[0] == "error" for l in log.rows)


def test_type_field_list_takes_the_first_value_present():
    """--type-field l4type,level_iii: the detailed SAC type where the file has one (9 % of Madhya Pradesh's water
    bodies, almost none of Telangana's), the general one otherwise."""
    from import_dataset import _first
    assert _first({"l4type": "Check Dam", "level_iii": "Tank/Pond"}, "l4type,level_iii") == "Check Dam"
    assert _first({"l4type": "", "level_iii": "Tank/Pond"}, "l4type,level_iii") == "Tank/Pond"
    assert _first({"l4type": "  ", "level_iii": "Tank/Pond"}, "l4type, level_iii") == "Tank/Pond"
    assert _first({"l4type": None}, "l4type,level_iii") is None
    assert _first({"Name": "Tank/Pond"}, "Name") == "Tank/Pond" and _first({"x": 1}, None) is None


def test_add_state_merges_villages_without_slivers():
    """Districts and blocks are the villages merged; gaps narrower than 2 x CLOSE_M between villages close, a real
    hole in the state (wider) is filled only in the state outline."""
    from add_state import CLOSE_M, _close, _no_holes, utm_srid
    assert utm_srid(73.9, 18.5) == 32643 and utm_srid(78.5, 17.4) == 32644 and utm_srid(77.4, 23.2) == 32643
    a, b = Polygon([(0, 0), (1000, 0), (1000, 1000), (0, 1000)]), Polygon([(1030, 0), (2000, 0), (2000, 1000), (1030, 1000)])
    merged = _close(shapely.union_all([a, b]), CLOSE_M)
    assert merged.geom_type == "Polygon" and merged.area == pytest.approx(2000 * 1000, rel=1e-3)   # 30 m gap closed
    ring = Polygon([(0, 0), (5000, 0), (5000, 5000), (0, 5000)], [[(2000, 2000), (3000, 2000), (3000, 3000), (2000, 3000)]])
    assert _no_holes(ring).area == 5000 * 5000
