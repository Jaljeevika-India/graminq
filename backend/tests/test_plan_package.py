import pytest
from app.services import plan_package
from app.services.plan_package import validate, FORMAT, VERSION


def _minimal_valid_pkg():
    return {
        "type": "FeatureCollection",
        "jaljeevika_plan": {
            "format": FORMAT,
            "version": VERSION,
            "exported_at": "2026-09-24T12:00:00Z",
            "plan": {"name": "Test Plan"},
        },
        "features": [
            {
                "type": "Feature",
                "properties": {
                    "layer": "cluster",
                    "seq": 1,
                    "name": "Cluster 1",
                },
                "geometry": {
                    "type": "Polygon",
                    "coordinates": [[[75.0, 19.0], [75.1, 19.0], [75.1, 19.1], [75.0, 19.1], [75.0, 19.0]]],
                },
            }
        ],
    }


def test_validate_minimal_valid_plan_passes():
    pkg = _minimal_valid_pkg()
    h = validate(pkg)
    assert h["format"] == FORMAT
    assert h["version"] == VERSION


def test_validate_not_a_dict():
    for bad in (None, "not a dict", [1, 2, 3], 42):
        with pytest.raises(ValueError, match="Not a plan file: expected a GeoJSON FeatureCollection"):
            validate(bad)


def test_validate_not_feature_collection():
    pkg = _minimal_valid_pkg()
    pkg["type"] = "GeometryCollection"
    with pytest.raises(ValueError, match="Not a plan file: expected a GeoJSON FeatureCollection"):
        validate(pkg)

    del pkg["type"]
    with pytest.raises(ValueError, match="Not a plan file: expected a GeoJSON FeatureCollection"):
        validate(pkg)


def test_validate_missing_header():
    pkg = _minimal_valid_pkg()
    del pkg["jaljeevika_plan"]
    with pytest.raises(ValueError, match="Not a Jaljeevika plan file"):
        validate(pkg)

    pkg["jaljeevika_plan"] = "not a dict"
    with pytest.raises(ValueError, match="Not a Jaljeevika plan file"):
        validate(pkg)

    pkg["jaljeevika_plan"] = {"format": "other-format", "version": 1}
    with pytest.raises(ValueError, match="Not a Jaljeevika plan file"):
        validate(pkg)


@pytest.mark.parametrize(
    "bad_version",
    [None, "abc", [1], {"v": 1}, True, False, 0, -1],
)
def test_validate_version_errors(bad_version):
    pkg = _minimal_valid_pkg()
    pkg["jaljeevika_plan"]["version"] = bad_version
    with pytest.raises(ValueError, match="Plan file version must be an integer"):
        validate(pkg)


def test_validate_version_newer_than_supported():
    pkg = _minimal_valid_pkg()
    pkg["jaljeevika_plan"]["version"] = VERSION + 1
    with pytest.raises(ValueError, match=r"newer than this app supports"):
        validate(pkg)


def test_validate_exported_at():
    pkg = _minimal_valid_pkg()
    # Absent is allowed
    del pkg["jaljeevika_plan"]["exported_at"]
    assert validate(pkg)["format"] == FORMAT

    # Non-string is rejected
    pkg["jaljeevika_plan"]["exported_at"] = 12345
    with pytest.raises(ValueError, match="Header 'exported_at' must be a string or absent"):
        validate(pkg)


def test_validate_features_not_a_list():
    for bad in (None, "features", 123, {"feature": 1}):
        pkg = _minimal_valid_pkg()
        pkg["features"] = bad
        with pytest.raises(ValueError, match="'features' must be a list"):
            validate(pkg)


def test_validate_feature_not_dict():
    pkg = _minimal_valid_pkg()
    pkg["features"].append("not a dict feature")
    with pytest.raises(ValueError, match="Feature at index 1 must be an object"):
        validate(pkg)


def test_validate_feature_properties_null_or_not_dict():
    pkg = _minimal_valid_pkg()
    pkg["features"][0]["properties"] = None
    with pytest.raises(ValueError, match="Feature at index 0 properties must be an object"):
        validate(pkg)

    pkg["features"][0]["properties"] = "bad properties"
    with pytest.raises(ValueError, match="Feature at index 0 properties must be an object"):
        validate(pkg)


def test_validate_no_clusters():
    # Empty features
    pkg = _minimal_valid_pkg()
    pkg["features"] = []
    with pytest.raises(ValueError, match="The plan file has no clusters"):
        validate(pkg)

    # Features exist, but no cluster layer
    pkg["features"] = [
        {"type": "Feature", "properties": {"layer": "context"}, "geometry": None}
    ]
    with pytest.raises(ValueError, match="The plan file has no clusters"):
        validate(pkg)


@pytest.mark.parametrize(
    "bad_seq",
    [None, "abc", [1], {"s": 1}, True, False],
)
def test_validate_cluster_seq_invalid(bad_seq):
    pkg = _minimal_valid_pkg()
    pkg["features"][0]["properties"]["seq"] = bad_seq
    with pytest.raises(ValueError, match="Cluster feature is missing an integer 'seq'"):
        validate(pkg)


def test_validate_cluster_duplicate_seq():
    pkg = _minimal_valid_pkg()
    cluster2 = {
        "type": "Feature",
        "properties": {"layer": "cluster", "seq": 1, "name": "Cluster 1 Duplicate"},
        "geometry": {"type": "Point", "coordinates": [75.0, 19.0]},
    }
    pkg["features"].append(cluster2)
    with pytest.raises(ValueError, match="Duplicate cluster seq: 1"):
        validate(pkg)


def test_validate_cluster_null_geometry_and_no_centroid():
    pkg = _minimal_valid_pkg()
    pkg["features"][0]["geometry"] = None
    pkg["features"][0]["properties"].pop("centroid", None)
    with pytest.raises(ValueError, match="Cluster 1 has no geometry and no centroid"):
        validate(pkg)

    # If centroid is provided, null geometry is allowed
    pkg["features"][0]["properties"]["centroid"] = {"type": "Point", "coordinates": [75.0, 19.0]}
    assert validate(pkg)["format"] == FORMAT


def test_validate_waterbody_cluster_seq_integrity():
    pkg = _minimal_valid_pkg()
    wb = {
        "type": "Feature",
        "properties": {
            "layer": "waterbody",
            "cluster_seq": 1,
            "waterbody_id": 101,
            "source_id": "WB-01",
        },
        "geometry": {"type": "Point", "coordinates": [75.05, 19.05]},
    }
    pkg["features"].append(wb)
    assert validate(pkg)["format"] == FORMAT

    # Waterbody references unmapped cluster_seq
    wb["properties"]["cluster_seq"] = 99
    with pytest.raises(ValueError, match="Waterbody references unknown cluster_seq: 99"):
        validate(pkg)

    # Waterbody has invalid cluster_seq
    wb["properties"]["cluster_seq"] = "not_int"
    with pytest.raises(ValueError, match="Waterbody feature is missing an integer 'cluster_seq'"):
        validate(pkg)


def test_validate_unknown_layer_forward_compatibility():
    pkg = _minimal_valid_pkg()
    pkg["features"].append({
        "type": "Feature",
        "properties": {"layer": "future_unknown_layer", "some_data": 42},
        "geometry": None,
    })
    # Unknown layer is accepted and ignored, validation passes cleanly
    h = validate(pkg)
    assert h["format"] == FORMAT
