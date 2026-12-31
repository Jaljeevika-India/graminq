# Browser-first planning (plan from a file, nationwide, free tier)

**Decision (24 Sep 2026).** Large files never go into the database. A planner opens a state's
water-body KML in the browser, the browser computes clusters and road / river / canal distances,
and the result is a plan. Only what the team works on is stored: the plan, its water bodies
(hundreds, not a state's 180,000) and the field surveys. That fits the free database (500 MB)
for all of India. When a plan is archived its water bodies are removed; surveys are kept.

```
KML / GeoJSON / zipped Shapefile ──► viewWorker (Quick view, existing) ──► points + outlines
                                                   │
          OpenFreeMap vector tiles (roads, rivers, canals — all India, free)
                                                   │
                           tileDistances.ts (JJ-14) ──► road / river / canal metres
                           clusterEngine.ts (JJ-13) ──► clusters, visit order, hulls
                                                   │
                     Quick view "Plan clusters" (JJ-15) ──► plan file (.jjplan.geojson, download)
                                                   └──► "Save for the team" ─► POST /cluster-plans/import (JJ-16)
```

Nothing that exists is removed: the database path (Bihar, state packs, uploads) keeps working.

## JJ-13 — `frontend/src/workers/clusterEngine.ts`

Pure TypeScript, no DOM, no network; runs inside a worker. Same method as the server
(`backend/app/services/clusters.py`), so a plan made in the browser matches one made on the server.

```ts
export interface PlanPoint {
  id: string;                    // stable within the file (source id, else feature index)
  lon: number; lat: number;      // representative point
  x?: number; y?: number;        // metric coordinates when already known (tests); else projected
  area_ha: number | null;
  group: string | null;          // "within" partition (e.g. the file's block name); null = one group
  road_m?: number | null;        // nearest road, for the visit-order start; null = unknown
  village?: string | null;
}
export interface ClusterParams { radius_m: number; min_size: number; max_size: number | null; max_span_m: number | null }
export interface PlanCluster {
  seq: number; name: string; group: string | null;
  member_ids: string[];          // in visit order
  wb_count: number; total_area_ha: number; avg_road_dist_m: number | null;
  span_m: number; route_m: number; villages: number;
  centroid: [number, number];    // lon, lat
  hull: GeoJSON.Polygon;         // lon/lat
}
export function planClusters(points: PlanPoint[], p: ClusterParams):
  { clusters: PlanCluster[]; unclustered_ids: string[]; input_count: number };
```

Rules:
1. **Metric plane**: use `x`/`y` when given; otherwise project lon/lat equirectangularly about the
   input's mean latitude (metres; < 0.1 % error within 300 km). Never mix the two in one run.
2. **Grouping** = DBSCAN per `group`, PostGIS semantics: neighbours within `radius_m` (≤), a core
   point has at least `min_size` neighbours *counting itself*; border points join a core's group;
   points in no group are `unclustered_ids`.
3. **Limits, small parts, left-overs**: step for step as `backend/app/services/cluster_engine.py`
   (see CLUSTER_PLANNING.md, *Method*): every cluster obeys `min_size`, `max_size` and
   `max_span_m`; parts left too small are merged or reported (`unclustered_why: 'limit'`);
   `attach_m` optionally adds left-overs to a cluster with room. Points are processed in id
   order, so every tie breaks as on the server. Deterministic (no unseeded `Math.random`).
4. **Visit order**: greedy nearest neighbour starting at the smallest `road_m` (null = infinite),
   then 2-opt with the first stop fixed (3 to 150 members); more than 600 members: sort by (x, y).
   `route_m` = sum of the legs.
5. **Hull**: convex hull of the members buffered by `min(radius_m / 2, 250)` m (circle points
   around the hull vertices, hull again), converted to lon/lat.
6. **Order and names**: sort by group name, then largest total area first; `seq` 1…n;
   name `"<group> C01"` numbered per group (`"Cluster C01"` when group is null).
7. **Speed**: 200,000 points in under 3 s.

Fixture: `frontend/src/workers/__fixtures__/bihar_clusters_expected.json` — 1,513 real water bodies
(Benipatti block) with UTM 45N x/y, the server's DBSCAN groups at 300 m / min 3 (must match exactly;
`ambiguous_ids` may differ), its split result at max 25, and a run with every rule on (max 12,
700 m wide, left-overs within 400 m). For both, every cluster, visit order, width, route and the
left-over reasons must equal the server's.

## JJ-14 — `frontend/src/workers/tileDistances.ts`

Distances from water bodies to the nearest road / river / canal, measured on the OpenFreeMap vector
tiles the map already shows (OpenMapTiles schema). No database, no download by the user.

```ts
export type Kind = 'road' | 'river' | 'canal';
export interface DistanceTarget { id: string; geom: GeoJSON.Geometry }   // Point | Polygon | MultiPolygon
export interface DistanceOptions {
  kinds: Kind[];
  maxDistanceM?: number;                        // default 50,000 (same as the server's distance_search_max_m)
  tileJson?: string;                            // default https://tiles.openfreemap.org/planet
  fetchTile?: (z: number, x: number, y: number) => Promise<ArrayBuffer | null>;   // tests / caching
  extraLines?: Partial<Record<Kind, GeoJSON.Feature[]>>;   // the user's own road / river file, if given
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}
export function nearestDistances(targets: DistanceTarget[], o: DistanceOptions): Promise<Record<Kind, (number | null)[]>>;
export function nearestFromLines(targets: DistanceTarget[], lines: number[][][], maxDistanceM: number): (number | null)[];
```

Rules:
1. **Classes**: road = `transportation` class motorway, trunk, primary, secondary, tertiary, minor,
   service, track (exactly the map's `omt-road` layer); river = `waterway` class river; canal =
   `waterway` class canal.
2. **Distance** = from the outline (0 when a line crosses or lies inside it), metres; nothing within
   `maxDistanceM` → `null` (not a large number).
3. **Tiles**: start with the target's tile and its neighbours; widen the ring only for targets still
   without an answer, up to `maxDistanceM`. Zoom per kind is a measured choice (start: road 14,
   canal 12, river 10). At most 6 requests at once; each tile fetched once per run.
4. **Pure core**: `nearestFromLines` is offline and unit-tested; tile fetching and decoding are thin.
5. **Report accuracy** against `__fixtures__/bihar_distances_expected.json` (300 Bihar water bodies,
   server distances): median and 90th-percentile absolute difference per kind. OSM changes over
   time, so this is a report for review, not a pass/fail on every value.

## JJ-17 — free data sources guide (`docs/DATA_SOURCES.md`, `components/DataSources.tsx`)

Plain words for the Upload page's "Free data sources" box and a longer doc:
* Roads, rivers and canals already come from the free map: nothing to download.
* Optional files, for official or more detailed data (the browser reads KML, GeoJSON, zipped Shapefile):
  HOT Export Tool (export.hotosm.org — draw an area, roads and waterways as KML / GeoJSON / Shapefile,
  free OSM login), BBBike extracts (extract.bbbike.org — custom area), Geofabrik India regions
  (download.geofabrik.de/asia/india.html — large shapefiles, for `tools/` rather than the browser).
* Admin boundaries (needed for the "within block" rule): name candidates such as DataMeet and
  geoBoundaries **only with a licence you verified**; otherwise write "check the licence".
* Water bodies: the state KML the team already has (e.g. NWIC).
* Every link must be one you opened. OSM data: "© OpenStreetMap contributors (ODbL)".

## JJ-15 — Quick view: "Plan clusters" (Agent-1)

After a file is open: choose the area (current filter), the "within" field (any attribute, e.g. a
block column; or none), radius / min / max / max span → distances (JJ-14) → clusters (JJ-13) → map
with hulls and labels, cluster list → **Download plan file** or **Save for the team**.

The plan file is the existing format (`docs/CLUSTER_PLANNING.md`), with
`jaljeevika_plan.plan.source = {"kind": "browser", "file": "<name>"}` and, on each waterbody
feature: `cluster_seq`, `visit_order`, `source_id`, `source_name`, `waterbody_type`, `area_ha`,
`road_dist_m`, `river_dist_m`, `canal_dist_m`, `village`, `block`, `district`, and `attributes`
(the file's own fields); geometry = outline.

## JJ-16 — saving a browser plan (Agent-1)

`POST /cluster-plans/import` accepts a browser plan (`plan.source.kind = "browser"`), at most 3,000
new water bodies per save (Vercel's 4.5 MB request limit: send clusters and water bodies only, no
context layers). Matching, in order: app id + source id; source id + dataset name; **same source id at
the same place** (the duplicate rule uploads use) — so ponds already in the database are reused.
The rest are added to one dataset per source file, `"<file> · planned water bodies"` (a later plan
from the same file reuses them), derived like any upload (admin units, distances). Where the database
has no road / river / canal network for the area, the planner's distance from the file is kept.
**Archiving or deleting** a plan removes those planned water bodies that no open plan needs and that
have no survey, intervention, status change or field assignment. Uploaded datasets are never touched.
Tested: `test_browser_plan_stores_only_its_ponds_and_frees_them_on_archive`.
