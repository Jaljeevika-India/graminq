"""Cluster planning shows acres; areas are stored in hectares (app/units.py)."""
from app.filters import WaterbodyFilter, describe
from app.units import ACRES_PER_HA, acres, fmt_acres


def test_one_hectare_is_2_471_acres():
    assert abs(ACRES_PER_HA - 10_000 / 4046.8564224) < 1e-12          # the international acre
    assert acres(1) == ACRES_PER_HA and acres(None) is None
    assert abs(acres(0.404686) - 1) < 1e-5
    from decimal import Decimal
    assert abs(acres(Decimal('2.5')) - 2.5 * ACRES_PER_HA) < 1e-9 and fmt_acres(Decimal('5')) == '12.4 acres'   # values from the database


def test_acres_are_written_like_hectares():
    assert fmt_acres(1 / ACRES_PER_HA) == "1 acre"
    assert fmt_acres(1) == "2.47 acres"
    assert fmt_acres(5) == "12.4 acres"
    assert fmt_acres(500) == "1,236 acres"
    assert fmt_acres(0.02) == "0.049 acres"
    assert fmt_acres(None) == "—"


def test_filter_summary_in_acres_for_cluster_planning():
    flt = WaterbodyFilter.from_params({"area_min": "1.0117", "area_max": "4"})
    assert list(describe(flt, unit="acres"))[:2] == ["area ≥ 2.5 acres", "area ≤ 9.88 acres"]
    assert list(describe(flt))[:2] == ["area ≥ 1.0117 ha", "area ≤ 4.0 ha"]          # other uses keep hectares
