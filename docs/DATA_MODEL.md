# Data model

Schema: `backend/migrations/001_core.sql`. GIS functions: `backend/migrations/002_functions.sql`.

## Source vs derived vs programme data

| Kind | Columns (table `waterbody`) | Written by | Ever overwritten? |
|---|---|---|---|
| **Source** | `source_id`, `source_name`, `source_type`, `source_area_ha`, `source_lat/lon`, `source`, `source_agency`, `source_date`, `original_crs`, `original_attributes` (every attribute as imported), `geom` | import only | **Never** |
| Geometry QA | `geom_was_invalid`, `geom_invalid_reason`, `geom_repair_method`, `source_id_duplicate` | import | no |
| **Derived** | `calc_area_ha`, `calc_perimeter_m`, `analysis_area_ha` (= calc, or source for point records), `rep_point`, `calc_state/district/block/panchayat/village_id`, `admin_assign_method`, `cross_*`, `cross_boundary_flag`, `road_dist_m`, `nearest_road_id`, `derived_at` | `jj_derive_waterbodies()` | recomputed on demand |
| **Jaljeevika** | `survey_status`, `intervention_status`, `last_survey_id` | surveys / analysts | yes, by programme activity |

`geom` is stored in EPSG:4326. If the source geometry was invalid, `geom` holds the
`make_valid` result. The repair method and GEOS reason are recorded, and the import log names
the feature. The original file stays the archival copy of the unrepaired geometry.

**Compact rows (state packs, `013_multistate.sql`).** A water body loaded from a state pack
stores its original attributes in two parts: a shared *profile* (`attr_profile` table: the
low-variety attributes such as type, turbidity or vegetation, plus rules that rebuild attributes
equal to the row's own columns, such as the source ID, area or lat / long) and what is unique to
the row (`original_attributes`). `jj_wb_attributes()` rebuilds every attribute exactly, to the
character; every row is checked when the pack is built, and a row that would not come back
exactly keeps the full form (`attr_profile` NULL). `source`, `source_agency`, `source_date` and
`original_crs` are left empty when they equal the dataset's; readers fall back to the dataset.
In a pack, outlines are simplified within `pack_simplify_m` (1 m); the database the state was
prepared in keeps the full outlines, and areas, perimeters, admin assignment, boundary splits and
distances are computed there and travel in the pack unchanged.

## Tables

* `dataset`: one row per imported file. Every source is its own layer (NWIC water bodies,
  boundaries, roads, Jaljeevika data …) and is never merged into an anonymous layer. Holds
  source metadata, original CRS, field schema, field mapping, status and active flag. Deleting a
  dataset removes its features but **keeps this row and its import log** (`status = deleted`).
* `import_job`, `import_log`: counts (detected, valid, repaired, failed, empty, duplicates) and
  per-feature messages.
* `admin_unit`: state / district / block / panchayat / village polygons with parent and
  ancestor IDs, label point, bbox and area.
* `waterbody`: see above.
* `waterbody_admin_split`: area allocation for water bodies that straddle a boundary.
* `layer_feature`: roads, rivers, canals, railways, settlements, schools …, with `geom`
  (4326) and `geom_m` (distance CRS) for metric proximity queries.
* `survey`, `survey_photo`: full survey history per water body. Photos are resized in the
  browser and stored in the database; they can be switched to object storage (`storage = 'url'`).
* `field_assignment`: water bodies assigned to field workers.
* `intervention`: planned, in-progress and completed work.
* `saved_query`: named candidate-finder filter sets.
* `cluster_plan`, `plan_cluster`, `plan_cluster_member`: cluster planning (derived). A plan
  stores its filters and grouping rules. Each cluster stores stats, a centroid, an outline, a
  status, an assigned worker and a due date. Members carry their visit order. See
  [CLUSTER_PLANNING.md](CLUSTER_PLANNING.md).
* `app_setting`: CRS choices and thresholds (auditable, changeable without code).

## CRS rules

| Purpose | CRS | Why |
|---|---|---|
| Storage, web, GPS, export | EPSG:4326 | universal |
| **Area** | **EPSG:6933** (equal area) | < 0.02 % error in Bihar |
| Distance (road / river / canal, "near" filters) | measured in `distance_srid` (EPSG:32645, UTM 45N), divided by that projection's scale at the water body (`jj_dist_scale`) | metres on the ground in every state, < 0.05 % (uncorrected, Maharashtra would be 2.7 % long) |
| Perimeter | on the ellipsoid (`geography`) | exact |
| Cluster planning | UTM zone of the planned area (Bihar: 45N) | < 0.1 % within a zone |
| Tiles | EPSG:3857 | web maps |

EPSG:7755 (WGS 84 / India NSF LCC) is accepted as input, and the NWIC GeoJSON is delivered in
it. It is **not used for area**: it is conformal and under-reports area by ≈ 3.8 % over Bihar
(measured on 3,000 NWIC polygons against geodesic area). No area or distance is ever computed in
degrees.

## Counting and allocation rules

* **Counting**: a water body is counted once per admin level, in the unit that contains its
  representative point, `ST_PointOnSurface(geom)`. That point is guaranteed to lie inside the
  polygon, unlike the centroid of a crescent-shaped ox-bow lake. If the point falls in a gap
  between boundaries (e.g. a river channel), the nearest unit within 2 km is used and
  `admin_assign_method = 'nearest'`. Otherwise it is `none` (shown as "Unassigned").
* **Area**: the area inside a region is the full area of the water bodies that lie wholly in one
  unit, plus the intersected share of every water body that straddles the region's boundary.
  Example from the brief: a 10 ha pond with 7 ha in District A and 3 ha in District B is
  counted **once** (where its representative point is), and its area is allocated **7 ha to A
  and 3 ha to B** (`waterbody_admin_split`). `cross_boundary_flag` is set, and the original ID is
  kept.
* Slivers under 1 m² (boundary noise) are ignored when splitting (`split_min_area_ha`).

## Field survey design

`survey` stores: water body, GPS point and accuracy, date, surveyor, current water availability
(and months per year), condition, encroachment, desilting required, recharge and irrigation
potential, intervention required and types, remarks, photos (`survey_photo`), and `extra`
(JSON for programme-specific fields such as fish, makhana or singhara production, matching the
existing Jaljeevika survey form). Every submission is a new row, so history is preserved. The
latest submission updates `waterbody.survey_status` and `intervention_status`.
