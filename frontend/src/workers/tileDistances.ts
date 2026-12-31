// Road / river / canal distances in the browser (docs/BROWSER_PLANNING.md, JJ-14), measured on the
// OpenFreeMap vector tiles the map already shows (OpenMapTiles schema): no database, no download.
//
// For each water body: search the tile it lies in and the tiles around it, ring by ring, until the
// nearest line found is closer than anything an unsearched tile could hold, or nothing lies within
// maxDistanceM (then: null, not a big number). Distances are from the outline (0 when a line
// crosses or lies inside it), in metres, on the WGS84 ellipsoid's local scale.
import Pbf from 'pbf';
import { VectorTile } from '@mapbox/vector-tile';
import { metresPerDegree } from './clusterEngine';

export type Kind = 'road' | 'river' | 'canal';
export interface DistanceTarget { id: string; geom: GeoJSON.Geometry }
export interface DistanceOptions {
  kinds: Kind[];
  maxDistanceM?: number;
  tileJson?: string;
  fetchTile?: (z: number, x: number, y: number) => Promise<ArrayBuffer | null>;
  extraLines?: Partial<Record<Kind, GeoJSON.Feature[]>>;
  steps?: Partial<Record<Kind, { z: number; upToM: number | null }[]>>;   // zooms to search (tuning; default KINDS)
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

export const DEFAULT_TILEJSON = 'https://tiles.openfreemap.org/planet';
export const DEFAULT_MAX_M = 50_000;                 // the server's distance_search_max_m
const CONCURRENCY = 6;

// what counts, per kind (the map's omt-road layer for roads), and where to search. Measured on 300 Bihar
// water bodies against the server's PostGIS distances (tileDistances.test.ts, LIVE_TILES=1), |difference|
// median / 90th percentile: roads z14 0 / 1 m; rivers z12 1 / 3 m (z10 drops smaller rivers: 1,467 /
// 6,565 m); canals z12 3 / 12 m. Roads: z14 (the only zoom with minor / service / track) out to 10 km,
// then main roads at z11.
export const KINDS: Record<Kind, { layer: string; classes: Set<string>; steps: { z: number; upToM: number | null }[] }> = {
  road: { layer: 'transportation', classes: new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service', 'track']),
          steps: [{ z: 14, upToM: 10_000 }, { z: 11, upToM: null }] },
  river: { layer: 'waterway', classes: new Set(['river']), steps: [{ z: 12, upToM: null }] },
  canal: { layer: 'waterway', classes: new Set(['canal']), steps: [{ z: 12, upToM: null }] },
};

// ------------------------------------------------------------------ tiles
export function tileOf(lon: number, lat: number, z: number): [number, number] {
  const n = 2 ** z, r = lat * Math.PI / 180;
  return [Math.floor(((lon + 180) / 360) * n), Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n)];
}
const tileLon = (x: number, z: number) => (x / 2 ** z) * 360 - 180;
const tileLat = (y: number, z: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;

/** Line segments [lon1, lat1, lon2, lat2, ...] of the wanted classes in one tile. */
export function decodeTile(buf: ArrayBuffer, z: number, x: number, y: number, layer: string, classes: Set<string>): Float64Array {
  const vt = new VectorTile(new Pbf(new Uint8Array(buf)));
  const L = vt.layers[layer];
  if (!L) return new Float64Array(0);
  const out: number[] = [];
  for (let i = 0; i < L.length; i++) {
    const f = L.feature(i);
    if (f.type !== 2 || !classes.has(String(f.properties.class))) continue;        // lines of the wanted classes
    const ext = f.extent, n = 2 ** z;
    for (const line of f.loadGeometry()) {
      for (let k = 1; k < line.length; k++) {
        const a = line[k - 1], b = line[k];
        out.push(((x + a.x / ext) / n) * 360 - 180, mercLat((y + a.y / ext) / n),
                 ((x + b.x / ext) / n) * 360 - 180, mercLat((y + b.y / ext) / n));
      }
    }
  }
  return Float64Array.from(out);
}
const mercLat = (t: number) => (Math.atan(Math.sinh(Math.PI * (1 - 2 * t))) * 180) / Math.PI;

// ------------------------------------------------------------------ geometry (local metres around a target)
interface Local { ox: number; oy: number; kx: number; ky: number; pts: number[]; rings: number[][]; bbox: [number, number, number, number] }

function localOf(g: GeoJSON.Geometry): Local {
  const rings: number[][] = [];                  // each ring / point list as flat lon, lat
  const walk = (c: any, depth: number) => { if (depth === 0) rings.push(c.flat()); else for (const x of c) walk(x, depth - 1); };
  if (g.type === 'Point') rings.push([...(g.coordinates as number[])]);
  else if (g.type === 'MultiPoint' || g.type === 'LineString') rings.push((g.coordinates as number[][]).flat());
  else if (g.type === 'Polygon' || g.type === 'MultiLineString') walk(g.coordinates, 1);
  else if (g.type === 'MultiPolygon') walk(g.coordinates, 2);
  else throw new Error(`Unsupported geometry ${g.type}`);
  let lo = Infinity, la = Infinity, hi = -Infinity, ha = -Infinity;
  for (const r of rings) for (let i = 0; i < r.length; i += 2) { lo = Math.min(lo, r[i]); hi = Math.max(hi, r[i]); la = Math.min(la, r[i + 1]); ha = Math.max(ha, r[i + 1]); }
  const ox = (lo + hi) / 2, oy = (la + ha) / 2;
  const { kx, ky } = metresPerDegree(oy);
  const toM = (r: number[]) => r.map((v, i) => (i % 2 ? (v - oy) * ky : (v - ox) * kx));
  return { ox, oy, kx, ky, pts: [], rings: rings.map(toM), bbox: [(lo - ox) * kx, (la - oy) * ky, (hi - ox) * kx, (ha - oy) * ky] };
}

function segSeg(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): number {
  const o = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) => (qx - px) * (ry - py) - (qy - py) * (rx - px);
  const d1 = o(ax, ay, bx, by, cx, cy), d2 = o(ax, ay, bx, by, dx, dy), d3 = o(cx, cy, dx, dy, ax, ay), d4 = o(cx, cy, dx, dy, bx, by);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return 0;
  return Math.min(ptSeg(ax, ay, cx, cy, dx, dy), ptSeg(bx, by, cx, cy, dx, dy), ptSeg(cx, cy, ax, ay, bx, by), ptSeg(dx, dy, ax, ay, bx, by));
}
function ptSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax, vy = by - ay, l = vx * vx + vy * vy;
  const t = l ? Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / l)) : 0;
  return Math.hypot(ax + t * vx - px, ay + t * vy - py);
}
function inside(t: Local, x: number, y: number): boolean {       // point in polygon (even-odd over all rings)
  let c = false;
  for (const r of t.rings) for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    if ((r[i + 1] > y) !== (r[j + 1] > y) && x < ((r[j] - r[i]) * (y - r[i + 1])) / (r[j + 1] - r[i + 1]) + r[i]) c = !c;
  }
  return c;
}

/** Nearest distance (m) from a target to segments given as flat [lon1, lat1, lon2, lat2, ...]; Infinity if none. */
function nearest(t: Local, segs: Float64Array, polygon: boolean, best: number): number {
  const [bx0, by0, bx1, by1] = t.bbox;
  for (let s = 0; s < segs.length; s += 4) {
    const ax = (segs[s] - t.ox) * t.kx, ay = (segs[s + 1] - t.oy) * t.ky, bx = (segs[s + 2] - t.ox) * t.kx, by = (segs[s + 3] - t.oy) * t.ky;
    // cheap reject: the segment's box is farther than the best so far from the target's box
    const gx = Math.max(0, Math.min(ax, bx) - bx1, bx0 - Math.max(ax, bx)), gy = Math.max(0, Math.min(ay, by) - by1, by0 - Math.max(ay, by));
    if (gx * gx + gy * gy >= best * best) continue;
    if (polygon && (inside(t, ax, ay) || inside(t, bx, by))) return 0;
    for (const r of t.rings) {
      if (r.length === 2) { best = Math.min(best, ptSeg(r[0], r[1], ax, ay, bx, by)); continue; }
      for (let i = 2; i < r.length; i += 2) {
        const d = segSeg(r[i - 2], r[i - 1], r[i], r[i + 1], ax, ay, bx, by);
        if (d < best) { best = d; if (!d) return 0; }
      }
    }
  }
  return best;
}

const isPolygon = (g: GeoJSON.Geometry) => g.type === 'Polygon' || g.type === 'MultiPolygon';

/** Pure core (offline): distance from each target to the nearest of the given lon/lat polylines. */
export function nearestFromLines(targets: DistanceTarget[], lines: number[][][], maxDistanceM: number): (number | null)[] {
  const segs = linesToSegs(lines);
  return targets.map(t => {
    const d = nearest(localOf(t.geom), segs, isPolygon(t.geom), Infinity);
    return d <= maxDistanceM ? d : null;
  });
}
function linesToSegs(lines: number[][][]): Float64Array {
  const out: number[] = [];
  for (const l of lines) for (let k = 1; k < l.length; k++) out.push(l[k - 1][0], l[k - 1][1], l[k][0], l[k][1]);
  return Float64Array.from(out);
}
function featuresToLines(fs: GeoJSON.Feature[]): number[][][] {
  const out: number[][][] = [];
  for (const f of fs) {
    const g = f.geometry;
    if (!g) continue;
    if (g.type === 'LineString') out.push(g.coordinates);
    else if (g.type === 'MultiLineString') out.push(...g.coordinates);
    else if (g.type === 'Polygon') out.push(...g.coordinates);
    else if (g.type === 'MultiPolygon') for (const p of g.coordinates) out.push(...p);
  }
  return out;
}

// ------------------------------------------------------------------ the tile search
export async function nearestDistances(targets: DistanceTarget[], o: DistanceOptions): Promise<Record<Kind, (number | null)[]>> {
  const maxM = o.maxDistanceM ?? DEFAULT_MAX_M;
  const fetchTile = o.fetchTile ?? (await tileFetcher(o.tileJson ?? DEFAULT_TILEJSON, o.signal));
  const locals = targets.map(t => localOf(t.geom));
  const out = {} as Record<Kind, (number | null)[]>;
  let done = 0;
  const total = targets.length * o.kinds.length;

  for (const kind of o.kinds) {
    const spec = KINDS[kind];
    const cache = new Map<string, Promise<Float64Array>>();
    const tile = (z: number, x: number, y: number) => {
      const k = `${z}/${x}/${y}`;
      let p = cache.get(k);
      if (!p) {
        p = limit(() => fetchTile(z, x, y)).then(b => (b ? decodeTile(b, z, x, y, spec.layer, spec.classes) : new Float64Array(0)));
        cache.set(k, p);
      }
      return p;
    };
    const extra = o.extraLines?.[kind]?.length ? linesToSegs(featuresToLines(o.extraLines[kind]!)) : null;
    const res: (number | null)[] = new Array(targets.length).fill(null);

    // targets run in parallel; tiles are shared through the cache and the request limiter
    await Promise.all(locals.map(async (t, ti) => {
      const poly = isPolygon(targets[ti].geom);
      let best = extra ? nearest(t, extra, poly, Infinity) : Infinity;
      let reach = 0;                                 // metres searched completely so far
      for (const step of o.steps?.[kind] ?? spec.steps) {
        const upTo = Math.min(step.upToM ?? maxM, maxM);   // (steps: o.steps?.[kind] ?? spec.steps)
        const [tx, ty] = tileOf(t.ox, t.oy, step.z);
        for (let r = 0; ; r++) {
          if (o.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          const ring: Promise<Float64Array>[] = [];
          for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
            const y = ty + dy;
            if (y < 0 || y >= 2 ** step.z) continue;
            ring.push(tile(step.z, ((tx + dx) % 2 ** step.z + 2 ** step.z) % 2 ** step.z, y));
          }
          for (const segs of await Promise.all(ring)) best = nearest(t, segs, poly, best);
          if (best === 0) break;
          // everything within `reach` metres of the target lies inside the searched block of tiles
          const w = tileLon(tx - r, step.z), e = tileLon(tx + r + 1, step.z);
          const nLat = tileLat(ty - r, step.z), sLat = tileLat(ty + r + 1, step.z);
          const [bx0, by0, bx1, by1] = t.bbox;
          reach = Math.max(0, Math.min((w - t.ox) * -t.kx + bx0, (e - t.ox) * t.kx - bx1, (nLat - t.oy) * t.ky - by1, (t.oy - sLat) * t.ky + by0));
          if (best <= reach || reach >= upTo) break;
        }
        if (best <= reach || best <= upTo) break;       // found; a coarser zoom would only be less exact
      }
      res[ti] = best <= maxM ? Math.round(best * 10) / 10 : null;
      if (++done % 50 === 0 || done === total) o.onProgress?.(done, total);
    }));
    out[kind] = res;
  }
  return out;
}

// at most CONCURRENCY tile requests at a time
let active = 0;
const waiting: (() => void)[] = [];
async function limit<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= CONCURRENCY) await new Promise<void>(r => waiting.push(r));
  active++;
  try { return await fn(); } finally { active--; waiting.shift()?.(); }
}

async function tileFetcher(tileJson: string, signal?: AbortSignal) {
  const meta = await (await fetch(tileJson, { signal })).json();
  const tpl: string = meta.tiles[0];
  return async (z: number, x: number, y: number): Promise<ArrayBuffer | null> => {
    const r = await fetch(tpl.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y)), { signal });
    if (r.status === 404 || r.status === 204) return null;                  // empty tile
    if (!r.ok) throw new Error(`Map tile ${z}/${x}/${y}: HTTP ${r.status}`);
    return r.arrayBuffer();
  };
}
