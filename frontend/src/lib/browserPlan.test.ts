import { describe, expect, it } from 'vitest';
import { MAX_SAVE_WATERBODIES, buildPlanFile, forUpload, plannedDatasetName, type PlanClusterLike, type PlannedWaterbody } from './browserPlan';

const sq = (x: number, y: number, d = 0.0004): GeoJSON.Polygon =>
  ({ type: 'Polygon', coordinates: [[[x, y], [x + d, y], [x + d, y + d], [x, y + d], [x, y]]] });

function sample(n = 3) {
  const wbs = new Map<string, PlannedWaterbody>();
  for (let i = 1; i <= n; i++) wbs.set(`W${i}`, { id: `W${i}`, geom: sq(85 + i / 1000, 25.5), area_ha: 0.2, road_m: 40.4 * i, attributes: { wetcode: i } });
  const cluster: PlanClusterLike = {
    seq: 1, name: 'Benipatti C01', group: 'Benipatti', member_ids: [...wbs.keys()].reverse(), wb_count: n,
    total_area_ha: 0.2 * n, avg_road_dist_m: 80.8, span_m: 812.3, route_m: 1000.6, villages: 2,
    centroid: [85.002, 25.5002], hull: sq(84.99, 25.49, 0.03),
  };
  return { wbs, cluster };
}

describe('browser plan file', () => {
  it('has the header and fields the server import expects', () => {
    const { wbs, cluster } = sample();
    const pkg = buildPlanFile({ name: 'Madhubani draft', file: 'wb_bihar.kml', params: { radius_m: 1000 }, inputCount: 3,
                                clusters: [cluster], waterbodies: wbs, exportedAt: new Date('2026-09-24T10:00:00Z') });
    const h = pkg.jaljeevika_plan;
    expect(h.format).toBe('jaljeevika-plan');
    expect(h.version).toBe(1);
    expect(typeof h.exported_at).toBe('string');
    expect(h.plan.source).toEqual({ kind: 'browser', file: 'wb_bihar.kml' });
    const cl = pkg.features.filter(f => f.properties?.layer === 'cluster');
    const wb = pkg.features.filter(f => f.properties?.layer === 'waterbody');
    expect(cl).toHaveLength(1);
    expect(cl[0].properties).toMatchObject({ seq: 1, name: 'Benipatti C01', span_m: 812, route_m: 1001 });
    // visit order follows member_ids; every water body points at an existing cluster
    expect(wb.map(f => [f.properties!.source_id, f.properties!.visit_order])).toEqual([['W3', 1], ['W2', 2], ['W1', 3]]);
    expect(wb.every(f => f.properties!.cluster_seq === 1 && f.properties!.dataset === plannedDatasetName('wb_bihar.kml'))).toBe(true);
    expect(wb[0].properties).toMatchObject({ road_dist_m: 121, area_ha: 0.2, attributes: { wetcode: 3 }, block: 'Benipatti' });
  });

  it('refuses clusters the server would reject', () => {
    const { wbs, cluster } = sample();
    const base = { name: 'x', file: 'f.kml', params: {}, inputCount: 3, waterbodies: wbs };
    expect(() => buildPlanFile({ ...base, clusters: [cluster, { ...cluster }] })).toThrow(/repeated/);
    expect(() => buildPlanFile({ ...base, clusters: [{ ...cluster, member_ids: ['W1', 'nope'] }] })).toThrow(/not in the file/);
  });

  it('uploads clusters and water bodies only, rounded, within the limits', () => {
    const { wbs, cluster } = sample();
    const road: GeoJSON.Feature = { type: 'Feature', properties: { layer: 'road', class: 'primary' },
                                    geometry: { type: 'LineString', coordinates: [[85.123456789, 25.5], [85.2, 25.6]] } };
    const pkg = buildPlanFile({ name: 'x', file: 'f.kml', params: {}, inputCount: 3, clusters: [cluster], waterbodies: wbs, context: [road] });
    expect(pkg.jaljeevika_plan.counts).toMatchObject({ clusters: 1, waterbodies: 3, road: 1 });
    const { body, waterbodies } = forUpload(pkg);
    const sent = JSON.parse(body).package;
    expect(waterbodies).toBe(3);
    expect(sent.features.some((f: any) => f.properties.layer === 'road')).toBe(false);
    const c0 = sent.features.find((f: any) => f.properties.layer === 'waterbody').geometry.coordinates[0][0];
    expect(c0.every((v: number) => Math.round(v * 1e6) === v * 1e6)).toBe(true);
  });

  it('says why a plan is too big to save instead of failing on the server', () => {
    const { wbs, cluster } = sample(MAX_SAVE_WATERBODIES + 1);
    const pkg = buildPlanFile({ name: 'x', file: 'f.kml', params: {}, inputCount: wbs.size,
                                clusters: [{ ...cluster, member_ids: [...wbs.keys()] }], waterbodies: wbs });
    expect(() => forUpload(pkg)).toThrow(/up to 3,000/);
  });
});
