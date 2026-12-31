import { describe, expect, it } from 'vitest';
import { inTurns, mergePreviews, partQuery, sumSummaries, type Part } from './planParts';

const part = (d: number, b: number | null = null): Part =>
  ({ state_id: 1, state: 'Bihar', district_id: d, district: `D${d}`, block_id: b, block: b ? `B${b}` : null, count: 10 });

function preview(n: number, loose: number[] = []) {
  const clusters = Array.from({ length: n }, (_, i) => ({ seq: i + 1, name: `C${i + 1}`, wb_count: 3 }));
  const features = clusters.flatMap(c => [
    { type: 'Feature', geometry: null, properties: { kind: 'hull', seq: c.seq, id: c.seq } },
    { type: 'Feature', geometry: null, properties: { kind: 'label', seq: c.seq, id: c.seq } }]);
  features.push({ type: 'Feature', geometry: null, properties: { kind: 'loose', wb: 99 } as any });
  return { input_count: n * 3 + loose.length, clustered: n * 3, unclustered: loose.length, cluster_count: n,
    clustered_area_ha: n, unclustered_few: loose.length, unclustered_limit: 0, route_m: 100 * n, criteria: ['area ≥ 1 ha'],
    clusters, unclustered_items: loose.map(a => ({ area_ha: a })), geojson: { type: 'FeatureCollection', features } };
}

describe('a large selection planned part by part', () => {
  it('asks for one district (and block) of the selection, keeping its other filters', () => {
    expect(partQuery('?state=1&area_min=1&district=5,6', part(6))).toBe('?state=1&area_min=1&district=6');
    expect(partQuery('?state=1', part(6, 61))).toBe('?state=1&district=6&block=61');
    expect(partQuery('?state=1,10000001&area_min=5', part(7))).toBe('?state=1&area_min=5&district=7');   // its own state
    expect(partQuery('', part(7))).toBe('?state=1&district=7');
  });

  it('numbers the clusters of the parts on, so every cluster and its outline keep one number', () => {
    const m = mergePreviews([preview(2, [0.5]), preview(3, [4, 0.1]), preview(0)]);
    expect(m.clusters.map(c => c.seq)).toEqual([1, 2, 3, 4, 5]);
    const hulls = m.geojson.features.filter(f => f.properties?.kind === 'hull');
    expect(hulls.map(f => [f.properties?.seq, f.properties?.id])).toEqual([[1, 1], [2, 2], [3, 3], [4, 4], [5, 5]]);
    expect(m.geojson.features.filter(f => f.properties?.kind === 'loose')).toHaveLength(3);
    expect([m.cluster_count, m.clustered, m.unclustered, m.input_count, m.route_m]).toEqual([5, 15, 3, 18, 500]);
    expect(m.unclustered_items.map(x => x.area_ha)).toEqual([4, 0.5, 0.1]);      // the largest first
    expect(mergePreviews([preview(1)])).toEqual(preview(1));
  });

  it('runs a few parts at a time and keeps their order', async () => {
    let running = 0, most = 0;
    const out = await inTurns([5, 1, 3, 2, 4], 2, async x => {
      running += 1; most = Math.max(most, running);
      await new Promise(r => setTimeout(r, x));
      running -= 1;
      return x * 10;
    });
    expect(out).toEqual([50, 10, 30, 20, 40]);
    expect(most).toBe(2);
    expect(await inTurns([], 3, async x => x)).toEqual([]);
  });

  it('adds up the compared settings of the parts', () => {
    const s = sumSummaries([{ input_count: 10, cluster_count: 2, clustered: 8, unclustered: 2, route_m: 50, largest: 5, smallest: 3 } as any,
                            { input_count: 4, cluster_count: 0, clustered: 0, unclustered: 4, route_m: 0, largest: 0, smallest: 0 } as any]);
    expect(s).toMatchObject({ input_count: 14, cluster_count: 2, clustered: 8, unclustered: 6, route_m: 50, largest: 5, smallest: 3 });
  });
});
