// Cluster planning in the browser (docs/BROWSER_PLANNING.md, JJ-13): the server's method
// (backend/app/services/clusters.py + cluster_engine.py) in plain TypeScript, so any state's file can be
// planned without the database. Pure: no DOM, no network; runs in a worker.
//
// 1. DBSCAN per group, PostGIS semantics: neighbours within radius_m (<=), a core point has at least
//    min_size neighbours counting itself, border points join a core's group, the rest stay unclustered.
// 2. Limits, step for step as cluster_engine.py (the same points give the same clusters there):
//    a group over max_size or wider than max_span_m is cut in two until every part obeys both: the
//    natural cut (2-means from the two points farthest apart) when it keeps the fewest clusters and
//    both sides >= min_size, else, for a size cut, across the long axis into shares of the clusters
//    it needs. A part left under min_size joins the nearest part of its group that stays within the
//    limits, or its water bodies are left over. Left-overs may join the nearest cluster with a member
//    within attach_m that has room.
// 3. Visit order: greedy nearest neighbour from the member nearest a road, then 2-opt; hull: convex
//    hull buffered by min(radius / 2, 250) m; clusters sorted by group, then by area.
// Every list of points is kept in id order (as the server's rows are), so every tie breaks the same way.

export interface PlanPoint {
  id: string;
  lon: number; lat: number;
  x?: number; y?: number;
  area_ha: number | null;
  group: string | null;
  road_m?: number | null;
  village?: string | null;
}
export interface ClusterParams {
  radius_m: number; min_size: number; max_size: number | null; max_span_m: number | null;
  attach_m?: number | null;
}
export interface PlanCluster {
  seq: number; name: string; group: string | null;
  member_ids: string[];
  wb_count: number; total_area_ha: number; avg_road_dist_m: number | null;
  span_m: number; route_m: number; villages: number;
  centroid: [number, number];
  hull: GeoJSON.Polygon;
}
/** unclustered_why: 'few' = too few neighbours, 'limit' = cut off by the size / width limits */
export interface PlanResult {
  clusters: PlanCluster[]; unclustered_ids: string[]; unclustered_why: ('few' | 'limit')[]; input_count: number;
}

const RAD = Math.PI / 180;
const KMEANS_ITER = 50;
const TWO_OPT_MAX = 150;
const TWO_OPT_PASSES = 25;
const SWEEP_ABOVE = 600;
const EPS = 1e-7;

/** WGS84 metres per degree of longitude (kx) and latitude (ky) at a latitude. */
export function metresPerDegree(lat: number): { kx: number; ky: number } {
  const p = lat * RAD;
  return {
    kx: 111412.84 * Math.cos(p) - 93.5 * Math.cos(3 * p) + 0.118 * Math.cos(5 * p),
    ky: 111132.954 - 559.822 * Math.cos(2 * p) + 1.175 * Math.cos(4 * p),
  };
}

interface Limits { min: number; max: number | null; span: number | null }
type XY = Float64Array;

export function planClusters(input: PlanPoint[], p: ClusterParams): PlanResult {
  if (!input.length) return { clusters: [], unclustered_ids: [], unclustered_why: [], input_count: 0 };
  if (!(p.radius_m > 0) || !(p.min_size >= 1)) throw new Error('radius_m must be > 0 and min_size >= 1');
  if (p.max_size != null && p.max_size < p.min_size) throw new Error('max_size must be at least min_size');
  if (p.attach_m != null && !(p.attach_m > 0)) throw new Error('attach_m must be > 0');
  // in id order, like the server's rows: indices below are ranks, and every tie-break matches
  const points = input.map((q, k) => [q, k] as const).sort((a, b) => cmpId(a[0].id, b[0].id) || a[1] - b[1]).map(x => x[0]);
  const n = points.length;

  // 1. metric plane: the given x/y (tests use the server's UTM), else equirectangular about the mean
  //    latitude with the WGS84 ellipsoid's metres per degree there (a sphere is ~0.35 % off north-south
  //    at 26° N, enough to flip pairs sitting right at the radius)
  const lat0 = points.reduce((s, q) => s + q.lat, 0) / n;
  const { kx, ky } = metresPerDegree(lat0);
  const given = points.every(q => q.x != null && q.y != null);
  const X = new Float64Array(n), Y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    X[i] = given ? points[i].x! : points[i].lon * kx;
    Y[i] = given ? points[i].y! : points[i].lat * ky;
  }
  const part = points.map(q => q.group ?? '\u0000');

  // 2. DBSCAN per group, then the limits
  const byGroup = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    let a = byGroup.get(part[i]); if (!a) byGroup.set(part[i], a = []);
    a.push(i);
  }
  const lim: Limits = { min: p.min_size, max: p.max_size, span: p.max_span_m };
  const few: number[] = [], cut: number[] = [];
  let members: number[][] = [];
  for (const idx of byGroup.values()) {
    const { groups, noise } = dbscan(idx, X, Y, p.radius_m, p.min_size);
    few.push(...noise);
    for (const g of groups) {
      const { kept, left } = settleSmall(splitToLimits(g.sort(asc), X, Y, lim), X, Y, lim);
      members.push(...kept); cut.push(...left);
    }
  }
  members = members.map(c => c.slice().sort(asc)).sort((a, b) => a[0] - b[0]);
  let left = [...few, ...cut].sort(asc);
  if (p.attach_m && members.length && left.length) {
    left = attach(members, left, X, Y, part, p.attach_m, lim);
    members = members.map(c => c.slice().sort(asc));
  }
  const fewSet = new Set(few);

  // 3. per cluster: order, stats, hull
  const buf = Math.min(p.radius_m / 2, 250);
  const raw = members.map(ids => {
    const { order, route } = visitOrder(ids, X, Y, points);
    let area = 0, roadSum = 0, roadN = 0, lon = 0, lat = 0;
    const villages = new Set<string>();
    for (const i of ids) {
      const q = points[i];
      if (q.area_ha != null) area += q.area_ha;
      if (q.road_m != null) { roadSum += q.road_m; roadN++; }
      if (q.village) villages.add(q.village);
      lon += q.lon; lat += q.lat;
    }
    return {
      group: points[ids[0]].group ?? null,
      member_ids: order.map(i => points[i].id),
      wb_count: ids.length, total_area_ha: area, avg_road_dist_m: roadN ? roadSum / roadN : null,
      span_m: span(ids, X, Y), route_m: route, villages: villages.size,
      centroid: [lon / ids.length, lat / ids.length] as [number, number],
      hull: bufferedHull(ids.map(i => [points[i].lon * kx, points[i].lat * ky]), buf, kx, ky),
    };
  });
  raw.sort((a, b) => cmpGroup(a.group, b.group) || b.total_area_ha - a.total_area_ha || cmpId(a.member_ids[0], b.member_ids[0]));
  const perGroup = new Map<string, number>();
  const clusters: PlanCluster[] = raw.map((c, k) => {
    const label = c.group ?? 'Cluster';
    const nth = (perGroup.get(label) ?? 0) + 1;
    perGroup.set(label, nth);
    return { seq: k + 1, name: `${label} C${String(nth).padStart(2, '0')}`, ...c };
  });
  return {
    clusters, unclustered_ids: left.map(i => points[i].id),
    unclustered_why: left.map(i => (fewSet.has(i) ? 'few' : 'limit')), input_count: n,
  };
}

const asc = (a: number, b: number) => a - b;
const dist = (X: XY, Y: XY, a: number, b: number) => { const dx = X[a] - X[b], dy = Y[a] - Y[b]; return Math.sqrt(dx * dx + dy * dy); };

// ------------------------------------------------------------------ DBSCAN (grid index, cell = eps)
function dbscan(idx: number[], X: XY, Y: XY, eps: number, minPts: number) {
  const cells = new Map<number, number[]>();
  const key = (cx: number, cy: number) => cx * 4194304 + cy;      // 2^22: exact for |cy| < 2^21 cells
  const cellOf = (i: number) => [Math.floor(X[i] / eps), Math.floor(Y[i] / eps)];
  for (const i of idx) {
    const [cx, cy] = cellOf(i);
    const k = key(cx, cy);
    let a = cells.get(k); if (!a) cells.set(k, a = []);
    a.push(i);
  }
  const e2 = eps * eps;
  const neighbours = (i: number, out: number[]) => {
    out.length = 0;
    const [cx, cy] = cellOf(i);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const a = cells.get(key(cx + dx, cy + dy));
      if (!a) continue;
      for (const j of a) { const ddx = X[j] - X[i], ddy = Y[j] - Y[i]; if (ddx * ddx + ddy * ddy <= e2) out.push(j); }
    }
    return out;
  };
  const core = new Set<number>();
  const tmp: number[] = [];
  for (const i of idx) if (neighbours(i, tmp).length >= minPts) core.add(i);
  const label = new Map<number, number>();
  const groups: number[][] = [];
  for (const i of idx) {                      // input order: deterministic
    if (!core.has(i) || label.has(i)) continue;
    const g: number[] = [];
    const gi = groups.length;
    const queue = [i];
    label.set(i, gi); g.push(i);
    while (queue.length) {
      const c = queue.pop()!;
      for (const j of neighbours(c, tmp).slice()) {
        if (label.has(j)) continue;
        label.set(j, gi); g.push(j);
        if (core.has(j)) queue.push(j);
      }
    }
    groups.push(g);
  }
  return { groups, noise: idx.filter(i => !label.has(i)) };
}

// ------------------------------------------------------------------ size / width limits
function ok(a: number[], X: XY, Y: XY, lim: Limits): boolean {
  return (lim.max == null || a.length <= lim.max) && (lim.span == null || span(a, X, Y) <= lim.span);
}

function bisect(g: number[], X: XY, Y: XY, lim: Limits): [number[], number[]] {
  const n = g.length;
  let first = g[0];
  for (const i of g) if (X[i] < X[first] || (X[i] === X[first] && Y[i] < Y[first])) first = i;   // south-west-most
  let second = first, far = 0;
  for (const i of g) {                                                                             // farthest from it
    const dx = X[i] - X[first], dy = Y[i] - Y[first], d = dx * dx + dy * dy;
    if (d > far) { far = d; second = i; }
  }
  let c0x = X[first], c0y = Y[first], c1x = X[second], c1y = Y[second];
  let side: Uint8Array | null = null;                                                              // 1: second side
  if (far > 0) {
    for (let it = 0; it < KMEANS_ITER; it++) {
      const nw = new Uint8Array(n);
      let nb = 0;
      for (let t = 0; t < n; t++) {
        const i = g[t], ax = X[i] - c0x, ay = Y[i] - c0y, bx = X[i] - c1x, by = Y[i] - c1y;
        if (ax * ax + ay * ay > bx * bx + by * by) { nw[t] = 1; nb++; }
      }
      if (nb === 0 || nb === n || (side && nw.every((v, t) => v === side![t]))) break;   // a side would be empty, or settled
      side = nw;
      let sx0 = 0, sy0 = 0, sx1 = 0, sy1 = 0;
      for (let t = 0; t < n; t++) {
        const i = g[t];
        if (side[t]) { sx1 += X[i]; sy1 += Y[i]; } else { sx0 += X[i]; sy0 += Y[i]; }
      }
      c0x = sx0 / (n - nb); c0y = sy0 / (n - nb); c1x = sx1 / nb; c1y = sy1 / nb;
    }
  }
  if (side) {
    const s = side;
    const a = g.filter((_, t) => !s[t]), b = g.filter((_, t) => s[t]);
    if (lim.max == null || n <= lim.max) return [a, b];                                           // a width cut: the natural one
    const k = Math.ceil(n / lim.max);
    if (a.length >= lim.min && b.length >= lim.min && Math.ceil(a.length / lim.max) + Math.ceil(b.length / lim.max) === k) return [a, b];
  }
  // a size cut across the long axis into shares of the k clusters it needs (all in one place: by id)
  const k = Math.ceil(n / lim.max!);
  const ax = c1x - c0x, ay = c1y - c0y;
  const proj = g.map(i => (X[i] - c0x) * ax + (Y[i] - c0y) * ay);
  const order = g.map((_, t) => t).sort((s, t) => proj[s] - proj[t] || s - t);
  const m = Math.floor((n * Math.floor(k / 2)) / k);
  const inA = new Uint8Array(n);
  for (let t = 0; t < m; t++) inA[order[t]] = 1;
  return [g.filter((_, t) => inA[t]), g.filter((_, t) => !inA[t])];
}

function splitToLimits(g: number[], X: XY, Y: XY, lim: Limits): number[][] {
  const out: number[][] = [];
  const stack = [g];
  while (stack.length) {                                  // depth first, first half first
    const a = stack.pop()!;
    if (a.length < 2 || ok(a, X, Y, lim)) { out.push(a); continue; }
    const [first, second] = bisect(a, X, Y, lim);
    stack.push(second, first);
  }
  return out;
}

function centre(a: number[], X: XY, Y: XY): [number, number] {
  let sx = 0, sy = 0;
  for (const i of a) { sx += X[i]; sy += Y[i]; }
  return [sx / a.length, sy / a.length];
}

function settleSmall(input: number[][], X: XY, Y: XY, lim: Limits) {
  const pieces = input.map(p => p.slice());
  for (let s = 0; s < pieces.length; s++) {
    if (!pieces[s].length || pieces[s].length >= lim.min) continue;
    const [cx, cy] = centre(pieces[s], X, Y);
    const cands: [number, number][] = [];
    pieces.forEach((t, j) => {
      if (j === s || !t.length) return;
      const [tx, ty] = centre(t, X, Y);
      cands.push([(tx - cx) * (tx - cx) + (ty - cy) * (ty - cy), j]);
    });
    cands.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    for (const [, j] of cands) {
      const u = pieces[j].concat(pieces[s]);
      if (ok(u, X, Y, lim)) { pieces[j] = u; pieces[s] = []; break; }
    }
  }
  return {
    kept: pieces.filter(p => p.length >= lim.min),
    left: pieces.filter(p => p.length > 0 && p.length < lim.min).flat(),
  };
}

/** Left-overs join the nearest cluster of their group with a member within `m` that has room;
 *  distances are to the clusters' own members, so nothing chains outwards. Returns the rest. */
function attach(clusters: number[][], left: number[], X: XY, Y: XY, part: string[], m: number, lim: Limits): number[] {
  const cells = new Map<string, Map<string, [number, number][]>>();
  clusters.forEach((c, ci) => {
    for (const i of c) {
      let g = cells.get(part[i]); if (!g) cells.set(part[i], g = new Map());
      const k = `${Math.floor(X[i] / m)},${Math.floor(Y[i] / m)}`;
      let a = g.get(k); if (!a) g.set(k, a = []);
      a.push([i, ci]);
    }
  });
  const m2 = m * m;
  const still: number[] = [];
  for (const q of left) {
    const g = cells.get(part[q]);
    const cx = Math.floor(X[q] / m), cy = Math.floor(Y[q] / m);
    const best = new Map<number, number>();
    if (g) for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      for (const [i, ci] of g.get(`${cx + dx},${cy + dy}`) ?? []) {
        const ex = X[i] - X[q], ey = Y[i] - Y[q], d = ex * ex + ey * ey;
        if (d <= m2 && d < (best.get(ci) ?? Infinity)) best.set(ci, d);
      }
    }
    const order = [...best.keys()].sort((a, b) => best.get(a)! - best.get(b)! || a - b);
    const ci = order.find(c => {
      const u = clusters[c].concat([q]);
      return (lim.max == null || u.length <= lim.max) && (lim.span == null || span(u, X, Y) <= lim.span);
    });
    if (ci === undefined) still.push(q); else clusters[ci] = clusters[ci].concat([q]);
  }
  return still;
}

/** Largest distance between two members (the hull's diameter), metres. */
function span(a: number[], X: XY, Y: XY): number {
  if (a.length < 2) return 0;
  const h = hull(a.map(i => [X[i], Y[i]]));
  let best = 0;
  for (let i = 0; i < h.length; i++) for (let j = i + 1; j < h.length; j++) {
    const dx = h[i][0] - h[j][0], dy = h[i][1] - h[j][1], d = Math.sqrt(dx * dx + dy * dy);
    if (d > best) best = d;
  }
  return best;
}

// ------------------------------------------------------------------ visit order (same as the server)
function visitOrder(ids: number[], X: XY, Y: XY, pts: PlanPoint[]) {
  const n = ids.length;
  let order: number[];
  if (n > SWEEP_ABOVE) {
    order = ids.slice().sort((a, b) => X[a] - X[b] || Y[a] - Y[b]);
  } else {
    let cur = ids[0], best = Infinity;
    for (const i of ids) { const r = pts[i].road_m ?? Infinity; if (r < best) { best = r; cur = i; } }
    const left = ids.filter(i => i !== cur);
    order = [cur];
    while (left.length) {
      let nk = 0, nd = Infinity;
      for (let k = 0; k < left.length; k++) {
        const j = left[k], dx = X[j] - X[cur], dy = Y[j] - Y[cur], d = dx * dx + dy * dy;
        if (d < nd) { nd = d; nk = k; }
      }
      cur = left.splice(nk, 1)[0];
      order.push(cur);
    }
    if (n >= 3 && n <= TWO_OPT_MAX) order = twoOpt(order, X, Y);
  }
  let route = 0;
  for (let k = 1; k < order.length; k++) route += dist(X, Y, order[k - 1], order[k]);
  return { order, route };
}

/** Shorten an open route whose first stop is fixed: reverse any stretch that makes it shorter. */
function twoOpt(order: number[], X: XY, Y: XY): number[] {
  const n = order.length;
  const D = new Float64Array(n * n);                     // by position in the greedy route
  for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) D[a * n + b] = dist(X, Y, order[a], order[b]);
  const route = order.map((_, k) => k);
  let improved = true, passes = 0;
  while (improved && passes < TWO_OPT_PASSES) {
    improved = false; passes++;
    for (let i = 1; i < n - 1; i++) for (let j = i + 1; j < n; j++) {
      const a = route[i - 1], b = route[i], c = route[j];
      let delta = D[a * n + c] - D[a * n + b];
      if (j + 1 < n) { const e = route[j + 1]; delta += D[b * n + e] - D[c * n + e]; }
      if (delta < -EPS) {
        for (let lo = i, hi = j; lo < hi; lo++, hi--) { const t = route[lo]; route[lo] = route[hi]; route[hi] = t; }
        improved = true;
      }
    }
  }
  return route.map(k => order[k]);
}

// ------------------------------------------------------------------ hull
function hull(pts: number[][]): number[][] {            // monotone chain, counter-clockwise, no repeat
  const s = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (s.length < 3) return s;
  const cross = (o: number[], a: number[], b: number[]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo: number[][] = [], up: number[][] = [];
  for (const p of s) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
  for (let i = s.length - 1; i >= 0; i--) { const p = s[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}

function bufferedHull(pts: number[][], buf: number, kx: number, ky: number): GeoJSON.Polygon {
  const ring: number[][] = [];
  for (const [x, y] of hull(pts)) for (let s = 0; s < 16; s++) {   // quad_segs = 4, like the server
    const a = (s / 16) * 2 * Math.PI;
    ring.push([x + buf * Math.cos(a), y + buf * Math.sin(a)]);
  }
  const h = hull(ring).map(([x, y]) => [+(x / kx).toFixed(6), +(y / ky).toFixed(6)]);
  return { type: 'Polygon', coordinates: [[...h, h[0]]] };
}

// ------------------------------------------------------------------ ordering helpers
function cmpId(a: string, b: string): number {
  const na = Number(a), nb = Number(b);
  if (a !== '' && b !== '' && Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}
function cmpGroup(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  return a.localeCompare(b);
}
