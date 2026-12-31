import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { planClusters, type PlanPoint } from './clusterEngine';

// the server's own results on 1,513 real water bodies (tools/make_planning_fixtures.py)
const F = JSON.parse(readFileSync(resolve(__dirname, '__fixtures__/bihar_clusters_expected.json'), 'utf8'));
const pts = (withXY = true): PlanPoint[] => F.points.map((r: any) => ({
  id: String(r.id), lon: r.lon, lat: r.lat, ...(withXY ? { x: r.x, y: r.y } : {}),
  area_ha: r.area_ha, group: r.block, road_m: r.road_m, village: r.village,
}));
const key = (ids: (string | number)[]) => ids.map(String).sort().join(',');
const P300 = { radius_m: 300, min_size: 3, max_size: null, max_span_m: null };

function inRing(pt: [number, number], ring: number[][]) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

describe('cluster engine: parity with the server (PostGIS)', () => {
  it('finds exactly the server DBSCAN groups on the same coordinates', () => {
    const r = planClusters(pts(), P300);
    const ours = new Set(r.clusters.map(c => key(c.member_ids)));
    const theirs = new Set((F.dbscan_groups as number[][]).map(key));
    expect(F.ambiguous_ids).toEqual([]);
    expect(ours.size).toBe(theirs.size);                    // 159
    expect([...theirs].filter(g => !ours.has(g))).toEqual([]);
    expect(r.unclustered_ids.length).toBe(F.points.length - (F.dbscan_groups as number[][]).flat().length);
  });

  it('matches the server when it projects lon/lat itself (the browser case)', () => {
    // equirectangular with WGS84 metres per degree; with a sphere, 3 of 159 groups differed here
    const r = planClusters(pts(false), P300);
    const theirs = new Set((F.dbscan_groups as number[][]).map(key));
    expect(r.clusters.filter(c => theirs.has(key(c.member_ids))).length).toBe(theirs.size);
  });

  // same points, same rules, same code path: every cluster, its visit order, width and route equal the server's
  const sameAsServer = (r: ReturnType<typeof planClusters>, server: any) => {
    expect(r.clusters.length).toBe(server.cluster_count);
    expect(r.clusters.reduce((s, c) => s + c.wb_count, 0)).toBe(server.clustered);
    const byKey = new Map((server.clusters as any[]).map(c => [key(c.visit_order), c]));
    for (const c of r.clusters) {
      const s = byKey.get(key(c.member_ids));
      expect(s, `cluster ${c.name}`).toBeDefined();
      expect(c.member_ids).toEqual(s.visit_order.map(String));
      expect(c.route_m).toBeCloseTo(s.route_m, 0);
      expect(c.span_m).toBeCloseTo(s.span_m, 0);
    }
    const why = { few: 0, limit: 0 };
    for (const w of r.unclustered_why) why[w]++;
    expect(why).toEqual(server.unclustered);
  };

  it('splits to the size limit exactly like the server, keeping both limits', () => {
    const r = planClusters(pts(), { ...P300, max_size: 25 });
    expect(Math.max(...r.clusters.map(c => c.wb_count))).toBeLessThanOrEqual(25);
    expect(Math.min(...r.clusters.map(c => c.wb_count))).toBeGreaterThanOrEqual(3);
    sameAsServer(r, F.split);
  });

  it('applies every rule (size, width, small pieces, left-overs) exactly like the server', () => {
    const { max_size, max_span_m, attach_m } = F.ruled.params;
    const r = planClusters(pts(), { radius_m: 300, min_size: 3, max_size, max_span_m, attach_m });
    expect(r.clusters.every(c => c.wb_count >= 3 && c.wb_count <= max_size && c.span_m <= max_span_m)).toBe(true);
    expect(F.ruled.unclustered.limit).toBeGreaterThan(0);      // the fixture really exercises the small pieces
    sameAsServer(r, F.ruled);
  });

  it('honours max_span_m', () => {
    const r = planClusters(pts(), { radius_m: 1000, min_size: 3, max_size: null, max_span_m: 1500 });
    expect(r.clusters.every(c => c.span_m <= 1500)).toBe(true);
  });
});

describe('cluster engine: behaviour', () => {
  it('is deterministic', () => {
    const p = { ...P300, max_size: 10 };
    expect(planClusters(pts(), p)).toEqual(planClusters(pts(), p));
  });

  it('never joins water bodies of different groups', () => {
    const a: PlanPoint[] = [0, 1, 2, 3].map(i => ({ id: `a${i}`, lon: 85 + i * 1e-4, lat: 25, area_ha: 1, group: i < 2 ? 'Block A' : 'Block B' }));
    const r = planClusters(a, { radius_m: 300, min_size: 2, max_size: null, max_span_m: null });
    expect(r.clusters.map(c => [c.name, c.member_ids.length])).toEqual([['Block A C01', 2], ['Block B C01', 2]]);
  });

  it('handles empty input, duplicates and a single point', () => {
    expect(planClusters([], P300)).toEqual({ clusters: [], unclustered_ids: [], unclustered_why: [], input_count: 0 });
    const same: PlanPoint[] = Array.from({ length: 7 }, (_, i) => ({ id: String(i), lon: 85, lat: 25, area_ha: null, group: null }));
    const r = planClusters(same, { radius_m: 100, min_size: 2, max_size: 2, max_span_m: null });
    expect(r.clusters.map(c => c.wb_count)).toEqual([2, 2, 2]);             // never under the minimum:
    expect(r.unclustered_why).toEqual(['limit']);                          // the odd one is left over, and says why
    expect(r.clusters[0].name).toMatch(/^Cluster C0\d$/);
    expect(planClusters([same[0]], P300).unclustered_ids).toEqual(['0']);
  });

  it('gives every cluster a hull around all its members, visit order from the road', () => {
    const r = planClusters(pts(), { ...P300, max_size: 25 });
    const byId = new Map(pts().map(q => [q.id, q]));
    for (const c of r.clusters) {
      const ring = c.hull.coordinates[0];
      expect(ring[0]).toEqual(ring[ring.length - 1]);
      for (const id of c.member_ids) expect(inRing([byId.get(id)!.lon, byId.get(id)!.lat], ring)).toBe(true);
      const roads = c.member_ids.map(id => byId.get(id)!.road_m ?? Infinity);
      expect(roads[0]).toBe(Math.min(...roads));
    }
  });

  it('attaches left-overs to the nearest cluster with room, within its group, without chaining', () => {
    const at = (x: number, g = 'B') => ({ id: String(x), lon: 85 + x / 100_000, lat: 25, x, y: 0, area_ha: 1, group: g });
    const base = [0, 10, 20, 1000, 1010, 1020].map(x => at(x));
    const loose = [at(300), at(700), at(1400), at(3000), { ...at(30), id: '30b', group: 'Other' }];
    const P = { radius_m: 50, min_size: 3, max_size: 5, max_span_m: null };
    const r = planClusters([...base, ...loose], { ...P, attach_m: 500 });
    expect(r.clusters.map(c => [...c.member_ids].sort((a, b) => +a - +b))).toEqual(
      expect.arrayContaining([['0', '10', '20', '300'], ['700', '1000', '1010', '1020', '1400']]));
    expect(r.unclustered_ids).toEqual(['3000', '30b']);
    expect(planClusters([...base, ...loose], P).unclustered_ids.length).toBe(5);              // off by default
  });

  it('shortens the visit order with 2-opt, still starting nearest the road', () => {
    // greedy from the road: 0 -> 1 -> -2 -> 4.5 (10.5 m); 2-opt: 0 -> -2 -> 1 -> 4.5 (8.5 m)
    const line = [0, 1, -2, 4.5].map((x, k) => ({ id: String(k), lon: 85, lat: 25, x, y: 0, area_ha: 1, group: null, road_m: k ? 9 : 0 }));
    const r = planClusters(line, { radius_m: 10, min_size: 2, max_size: null, max_span_m: null });
    expect(r.clusters[0].member_ids).toEqual(['0', '2', '1', '3']);
    expect(r.clusters[0].route_m).toBeCloseTo(8.5, 9);
  });

  it('plans 200,000 water bodies in under 3 s', () => {
    let s = 42;
    const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
    const big: PlanPoint[] = [];
    for (let b = 0; b < 400; b++) {
      const cx = 72 + rnd() * 16, cy = 12 + rnd() * 16;
      for (let i = 0; i < 500; i++) big.push({ id: String(big.length), lon: cx + (rnd() - .5) * .08, lat: cy + (rnd() - .5) * .08,
                                                area_ha: rnd(), group: `B${b % 50}`, road_m: rnd() * 2000 });
    }
    const t = performance.now();
    const r = planClusters(big, { radius_m: 500, min_size: 3, max_size: 25, max_span_m: null });
    const ms = performance.now() - t;
    console.log(`200,000 points: ${r.clusters.length} clusters in ${Math.round(ms)} ms`);
    expect(ms).toBeLessThan(3000);
    expect(r.clusters.reduce((a, c) => a + c.wb_count, 0) + r.unclustered_ids.length).toBe(200_000);
  });
});
