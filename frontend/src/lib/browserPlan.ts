// Plan file for a plan made in the browser (docs/BROWSER_PLANNING.md, JJ-15).
// Same format the server exports (docs/CLUSTER_PLANNING.md), so the file opens in the app, in QGIS,
// and imports back with POST /cluster-plans/import, which adds only the plan's water bodies (JJ-16).

export const PLAN_FORMAT = 'jaljeevika-plan';
export const PLAN_VERSION = 1;
export const MAX_SAVE_WATERBODIES = 3000;          // server limit for a browser plan (plan_package.MAX_CREATE)
export const MAX_SAVE_BYTES = 4_000_000;           // under Vercel's 4.5 MB request limit

// the parts of clusterEngine's PlanCluster this file needs (structural, so it works with the engine's type)
export interface PlanClusterLike {
  seq: number; name: string; group: string | null; member_ids: string[];
  wb_count: number; total_area_ha: number; avg_road_dist_m: number | null;
  span_m: number; route_m: number; villages: number;
  centroid: [number, number]; hull: GeoJSON.Polygon;
}

export interface PlannedWaterbody {
  id: string;                                       // the file's id for it (source id)
  geom: GeoJSON.Geometry;
  name?: string | null; type?: string | null; area_ha: number | null;
  road_m?: number | null; river_m?: number | null; canal_m?: number | null;
  village?: string | null; block?: string | null; district?: string | null;
  attributes?: Record<string, unknown>;
}

export interface BrowserPlanInput {
  name: string;
  file: string;                                     // source file name: the planned water bodies' dataset
  params: Record<string, unknown>;                  // radius_m, min_size, max_size, max_span_m, within field …
  inputCount: number;
  clusters: PlanClusterLike[];
  waterbodies: Map<string, PlannedWaterbody>;
  context?: GeoJSON.Feature[];                      // roads / rivers / canals around the plan (view only)
  note?: string;
  exportedAt?: Date;
}

export interface PlanPackage extends GeoJSON.FeatureCollection {
  jaljeevika_plan: Record<string, any>;
}

/** Dataset name the server gives a browser plan's water bodies (plan_package.planned_dataset_name). */
export const plannedDatasetName = (file: string) => `${file || 'Browser plan'} · planned water bodies`;

const round = (v: number | null | undefined, dp = 0) =>
  v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** dp) / 10 ** dp;

export function buildPlanFile(inp: BrowserPlanInput): PlanPackage {
  const seqs = new Set<number>();
  const features: GeoJSON.Feature[] = [];
  for (const c of inp.clusters) {
    if (!Number.isInteger(c.seq) || seqs.has(c.seq)) throw new Error(`Cluster number ${c.seq} is missing or repeated`);
    seqs.add(c.seq);
    features.push({
      type: 'Feature', geometry: c.hull,
      properties: {
        layer: 'cluster', seq: c.seq, name: c.name, status: 'proposed', block: c.group, wb_count: c.wb_count,
        total_area_ha: round(c.total_area_ha, 3), span_m: round(c.span_m), route_m: round(c.route_m),
        avg_road_dist_m: round(c.avg_road_dist_m), villages: c.villages,
        centroid: { type: 'Point', coordinates: c.centroid },
      },
    });
  }
  const dataset = plannedDatasetName(inp.file);
  let nWb = 0;
  for (const c of inp.clusters) {
    c.member_ids.forEach((id, k) => {
      const w = inp.waterbodies.get(id);
      if (!w) throw new Error(`Water body ${id} of cluster ${c.name} is not in the file`);
      nWb++;
      features.push({
        type: 'Feature', geometry: w.geom,
        properties: {
          layer: 'waterbody', cluster_seq: c.seq, cluster: c.name, visit_order: k + 1,
          source_id: w.id, dataset, source_name: w.name ?? null, waterbody_type: w.type ?? null,
          area_ha: round(w.area_ha, 4), road_dist_m: round(w.road_m), river_dist_m: round(w.river_m),
          canal_dist_m: round(w.canal_m), village: w.village ?? null, block: w.block ?? c.group, district: w.district ?? null,
          attributes: w.attributes ?? {},
        },
      });
    });
  }
  for (const f of inp.context ?? []) features.push({ ...f, properties: { ...(f.properties ?? {}), layer: f.properties?.layer ?? 'road' } });
  const ctx: Record<string, number> = {};
  for (const f of inp.context ?? []) { const l = String(f.properties?.layer ?? 'road'); ctx[l] = (ctx[l] ?? 0) + 1; }
  return {
    type: 'FeatureCollection', features,
    jaljeevika_plan: {
      format: PLAN_FORMAT, version: PLAN_VERSION, exported_at: (inp.exportedAt ?? new Date()).toISOString(),
      plan: { name: inp.name, status: 'draft', note: inp.note ?? null, filters: {}, params: inp.params,
              input_count: inp.inputCount, source: { kind: 'browser', file: inp.file } },
      counts: { clusters: inp.clusters.length, waterbodies: nWb, ...ctx },
      attribution: 'Water bodies: ' + inp.file + '. Roads, rivers, canals: © OpenStreetMap contributors (ODbL), via OpenFreeMap.',
    },
  };
}

/** What "Save for the team" sends: clusters and water bodies only (context layers are view-only and
 *  would push the request over the limit), coordinates at 6 decimals (~0.1 m). */
export function forUpload(pkg: PlanPackage): { body: string; waterbodies: number } {
  const features = pkg.features.filter(f => ['cluster', 'waterbody'].includes(String(f.properties?.layer)))
    .map(f => ({ ...f, geometry: f.geometry ? roundGeom(f.geometry) : null }));
  const waterbodies = features.filter(f => f.properties?.layer === 'waterbody').length;
  if (waterbodies > MAX_SAVE_WATERBODIES)
    throw new Error(`This plan has ${waterbodies.toLocaleString()} water bodies; save plans of up to ${MAX_SAVE_WATERBODIES.toLocaleString()} (plan one block or district at a time). You can still download the plan file.`);
  const body = JSON.stringify({ package: { ...pkg, features } });
  if (body.length > MAX_SAVE_BYTES)
    throw new Error(`The plan is ${(body.length / 1e6).toFixed(1)} MB; the server takes up to ${(MAX_SAVE_BYTES / 1e6).toFixed(0)} MB. Plan a smaller area, or download the plan file instead.`);
  return { body, waterbodies };
}

function roundGeom(g: GeoJSON.Geometry): GeoJSON.Geometry {
  const r = (c: any): any => (typeof c[0] === 'number' ? [Math.round(c[0] * 1e6) / 1e6, Math.round(c[1] * 1e6) / 1e6] : c.map(r));
  return g.type === 'GeometryCollection' ? { ...g, geometries: g.geometries.map(roundGeom) } : { ...g, coordinates: r((g as any).coordinates) } as GeoJSON.Geometry;
}
