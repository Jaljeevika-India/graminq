"""The numbers behind the village charts of a cluster preview (services/clusters.py village_stats)."""
import pytest

from app.services import clusters as svc


def row(vil, blk, a, lon=80.0, lat=25.0):
    return {"vil": vil, "blk": blk, "a": a, "lon": lon, "lat": lat}


def test_a_village_adds_up_its_water_bodies_area_and_position():
    rows = [row(7, 70, 0.05, 80.0, 25.0), row(7, 70, 2.0, 80.2, 25.2), row(7, 71, 6.0, 80.4, 25.4), row(8, 70, 0.3, 81.0, 26.0)]
    vs, total = svc.village_stats(rows, [[0, 1, 2], [3]])
    assert total == 2
    a, b = vs                                           # the village with more water first
    assert (a["id"], a["ponds"]) == (7, 3) and a["area_ha"] == pytest.approx(8.05)
    assert a["block_id"] == 70                          # the block most of its water bodies are in
    assert (a["lon"], a["lat"]) == (pytest.approx(80.2), pytest.approx(25.2))
    assert (b["id"], b["ponds"]) == (8, 1)


def test_only_clustered_water_bodies_count():
    rows = [row(7, 70, 1.0), row(7, 70, 1.0), row(8, 70, 1.0)]
    vs, total = svc.village_stats(rows, [[0, 1]])      # the third water body is in no cluster
    assert total == 1 and vs[0]["ponds"] == 2


def test_water_bodies_without_a_village_make_one_row_per_block_and_a_missing_area_counts_as_none():
    rows = [row(None, 70, None), row(None, 70, 0.2), row(None, 71, 0.2), row(7, 70, 0.2)]
    vs, total = svc.village_stats(rows, [[0, 1, 2, 3]])
    assert total == 3
    loose = sorted((v["block_id"], v["ponds"], round(v["area_ha"], 2)) for v in vs if v["id"] is None)
    assert loose == [(70, 2, 0.2), (71, 1, 0.2)]       # the one without an area is counted, with no water area


def test_the_list_is_cut_to_the_villages_with_most_water_but_the_total_is_all_of_them(monkeypatch):
    monkeypatch.setattr(svc, "MAX_VILLAGES", 3)
    rows = [row(i, 70, float(i)) for i in range(1, 8)]
    vs, total = svc.village_stats(rows, [list(range(7))])
    assert total == 7 and [v["id"] for v in vs] == [7, 6, 5]
