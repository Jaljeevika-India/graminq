import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Pbf from 'pbf';
import { describe, expect, it } from 'vitest';
import { decodeTile, nearestDistances, nearestFromLines, tileOf, type DistanceTarget } from './tileDistances';
import { metresPerDegree } from './clusterEngine';

// ---- a real Mapbox Vector Tile, encoded here (spec 2.1), so the decoder is tested offline
type Line = { cls: string; pts: [number, number][] };        // lon/lat
function encodeTile(z: number, x: number, y: number, layers: Record<string, Line[]>): ArrayBuffer {
  const ext = 4096, n = 2 ** z;
  const px = (lon: number) => Math.round((((lon + 180) / 360) * n - x) * ext);
  const py = (lat: number) => { const r = lat * Math.PI / 180; return Math.round((((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n - y) * ext); };
  const zz = (v: number) => (v << 1) ^ (v >> 31);
  const pbf = new Pbf();
  for (const [name, lines] of Object.entries(layers)) {
    const values = [...new Set(lines.map(l => l.cls))];
    pbf.writeMessage(3, (_: any, p: any) => {
      p.writeVarintField(15, 2);
      p.writeStringField(1, name);
      for (const l of lines) p.writeMessage(2, (_2: any, q: any) => {
        q.writePackedVarint(2, [0, values.indexOf(l.cls)]);
        q.writeVarintField(3, 2);                                  // LINESTRING
        const g: number[] = [];
        let cx = 0, cy = 0;
        l.pts.forEach(([lon, lat], k) => {
          if (k === 0) g.push((1 & 7) | (1 << 3));
          if (k === 1) g.push((2 & 7) | ((l.pts.length - 1) << 3));
          const X = px(lon), Y = py(lat);
          g.push(zz(X - cx), zz(Y - cy)); cx = X; cy = Y;
        });
        q.writePackedVarint(4, g);
      }, null);
      p.writeStringField(3, 'class');
      for (const v of values) p.writeMessage(4, (_3: any, q: any) => q.writeStringField(1, v), null);
      p.writeVarintField(5, ext);
    }, null);
  }
  const u8: Uint8Array = pbf.finish();
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
}

const sq = (lon: number, lat: number, d: number): GeoJSON.Polygon =>
  ({ type: 'Polygon', coordinates: [[[lon, lat], [lon + d, lat], [lon + d, lat + d], [lon, lat + d], [lon, lat]]] });
const LAT = 25.5, { kx, ky } = metresPerDegree(LAT);

describe('nearestFromLines (pure)', () => {
  const road = [[[85.0, LAT], [85.1, LAT]]];
  it('measures metres on the ellipsoid scale', () => {
    const [d] = nearestFromLines([{ id: 'p', geom: { type: 'Point', coordinates: [85.05, LAT + 1000 / ky] } }], road, 50_000);
    expect(d).toBeCloseTo(1000, 0);
  });
  it('is 0 when a line crosses the outline, and measured from the edge otherwise', () => {
    const crossed = { id: 'c', geom: sq(85.05, LAT - 0.001, 0.002) };
    const near = { id: 'n', geom: sq(85.05, LAT + 500 / ky, 0.002) };        // south edge 500 m north of the road
    const [a, b] = nearestFromLines([crossed, near], road, 50_000);
    expect(a).toBe(0);
    expect(b).toBeCloseTo(500, 0);
  });
  it('returns null beyond the limit, never a large number', () => {
    expect(nearestFromLines([{ id: 'f', geom: { type: 'Point', coordinates: [85.05, LAT + 0.6] } }], road, 50_000)).toEqual([null]);
  });
});

describe('tiles', () => {
  const z = 14, [tx, ty] = tileOf(85.05, LAT, z);
  it('decodes only the wanted classes, at the right place', () => {
    const buf = encodeTile(z, tx, ty, { transportation: [
      { cls: 'minor', pts: [[85.0501, LAT + 0.0001], [85.0509, LAT + 0.0001]] },
      { cls: 'path', pts: [[85.0501, LAT + 0.0002], [85.0509, LAT + 0.0002]] }] });
    const segs = decodeTile(buf, z, tx, ty, 'transportation', new Set(['minor']));
    expect(segs.length).toBe(4);                                            // one segment, the path is not a road
    expect(segs[0]).toBeCloseTo(85.0501, 4);
    expect(segs[1]).toBeCloseTo(LAT + 0.0001, 4);
  });

  it('widens the search ring by ring and stops at the limit', async () => {
    const roadLat = LAT + 3 * 0.0194;                                       // two tiles north (a z14 tile is ~0.0194° tall here)
    const [, ry] = tileOf(85.05, roadLat, z);
    const fetched: string[] = [];
    const fetchTile = async (zz: number, x: number, y: number) => {
      fetched.push(`${zz}/${x}/${y}`);
      return zz === 14 && y === ry ? encodeTile(zz, x, y, { transportation: [{ cls: 'tertiary', pts: [[85.0, roadLat], [85.1, roadLat]] }] }) : null;
    };
    const targets: DistanceTarget[] = [{ id: 'a', geom: { type: 'Point', coordinates: [85.05, LAT] } }];
    const r = await nearestDistances(targets, { kinds: ['road'], fetchTile });
    expect(r.road[0]).toBeCloseTo((roadLat - LAT) * ky, -1);                // ~6.5 km, within 10 m
    expect(new Set(fetched).size).toBe(fetched.length);                     // every tile fetched once
    const none = await nearestDistances(targets, { kinds: ['river'], fetchTile: async () => null });
    expect(none.river).toEqual([null]);
  });
});

// Live accuracy against the server (300 Bihar water bodies, PostGIS distances): LIVE_TILES=1 npm test
describe.skipIf(!process.env.LIVE_TILES)('accuracy against the server, live OpenFreeMap tiles', () => {
  it('reports median and 90th percentile differences per kind', async () => {
    const F = JSON.parse(readFileSync(resolve(__dirname, '__fixtures__/bihar_distances_expected.json'), 'utf8'));
    const targets: DistanceTarget[] = F.items.map((w: any) => ({ id: String(w.id), geom: w.geom }));
    const t0 = performance.now();
    const rz = process.env.RIVER_Z ? [{ z: Number(process.env.RIVER_Z), upToM: null }] : undefined;
    const r = await nearestDistances(targets, { kinds: ['road', 'river', 'canal'], steps: rz && { river: rz } });
    const q = (a: number[], p: number) => a.sort((x, y) => x - y)[Math.floor(p * (a.length - 1))];
    for (const [kind, col] of [['road', 'road_m'], ['river', 'river_m'], ['canal', 'canal_m']] as const) {
      const diffs: number[] = [];
      let nulls = 0;
      F.items.forEach((w: any, i: number) => {
        const ours = r[kind][i];
        if (ours == null || w[col] == null) { if ((ours == null) !== (w[col] == null)) nulls++; return; }
        diffs.push(Math.abs(ours - w[col]));
      });
      console.log(`${kind}: n=${diffs.length} median |diff| ${q(diffs, .5).toFixed(0)} m, p90 ${q(diffs, .9).toFixed(0)} m, null mismatch ${nulls}`);
    }
    console.log(`300 water bodies, 3 kinds: ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  }, 300_000);
});
