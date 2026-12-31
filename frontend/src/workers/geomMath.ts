/// <reference types="geojson" />
// Geometry math helpers extracted from viewWorker.ts
// Spherical excess area calculation, Douglas-Peucker simplification, bounding box and representative points.

const R = 6378137;
const rad = Math.PI / 180;

/**
 * Calculate spherical excess area of a single ring in m².
 * Uses same method as turf.area.
 */
export function ringArea(ring: number[][]): number {
  let a = 0;
  for (let i = 0, n = ring.length; i < n - 1; i++) {
    const [x1, y1] = ring[i], [x2, y2] = ring[i + 1];
    a += (x2 - x1) * rad * (2 + Math.sin(y1 * rad) + Math.sin(y2 * rad));
  }
  return Math.abs((a * R * R) / 2);
}

/**
 * Calculate polygon area in m², subtracting holes (inner rings) from outer ring.
 */
export function polyArea(rings: number[][][]): number {
  if (!rings.length) return 0;
  return Math.max(0, ringArea(rings[0]) - rings.slice(1).reduce((s: number, r: number[][]) => s + ringArea(r), 0));
}

/**
 * Calculate area in hectares (ha) for Polygon or MultiPolygon.
 * Returns null for non-polygon, empty, or null/undefined geometries.
 */
export function areaHa(g: GeoJSON.Geometry | null | undefined): number | null {
  if (!g) return null;
  if (g.type === 'Polygon') {
    if (!g.coordinates || g.coordinates.length === 0 || !g.coordinates[0] || g.coordinates[0].length === 0) return null;
    return polyArea(g.coordinates) / 1e4;
  }
  if (g.type === 'MultiPolygon') {
    if (!g.coordinates || g.coordinates.length === 0) return null;
    return g.coordinates.reduce((s: number, p: number[][][]) => s + polyArea(p), 0) / 1e4;
  }
  return null;
}

/**
 * Douglas–Peucker simplification on one ring/line (tolerance in degrees).
 * Never reduces a ring with > 4 points to fewer than 4 points.
 */
export function simplifyLine(pts: number[][], tol: number): number[][] {
  if (pts.length <= 4) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  const t2 = tol * tol;
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const [ax, ay] = pts[a], [bx, by] = pts[b];
    const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
    let best = -1, bi = -1;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = pts[i];
      let t = len ? ((px - ax) * dx + (py - ay) * dy) / len : 0;
      t = Math.max(0, Math.min(1, t));
      const ex = ax + t * dx - px, ey = ay + t * dy - py, d = ex * ex + ey * ey;
      if (d > best) { best = d; bi = i; }
    }
    if (best > t2) { keep[bi] = 1; stack.push([a, bi], [bi, b]); }
  }
  const out = pts.filter((_, i) => keep[i]);
  return out.length >= 4 ? out : pts;
}

/**
 * Simplify a GeoJSON Geometry using Douglas–Peucker algorithm with tolerance in degrees.
 */
export function simplify(g: GeoJSON.Geometry, tol: number): GeoJSON.Geometry {
  switch (g.type) {
    case 'Polygon': return { type: 'Polygon', coordinates: g.coordinates.map((r: number[][]) => simplifyLine(r, tol)) };
    case 'MultiPolygon': return { type: 'MultiPolygon', coordinates: g.coordinates.map((p: number[][][]) => p.map((r: number[][]) => simplifyLine(r, tol))) };
    case 'LineString': return { type: 'LineString', coordinates: simplifyLine(g.coordinates, tol) };
    default: return g;
  }
}

/**
 * Compute 2D bounding box [minLon, minLat, maxLon, maxLat] for a GeoJSON Geometry.
 */
export function bboxOf(g: GeoJSON.Geometry): [number, number, number, number] {
  const b: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  const walk = (c: any) => {
    if (typeof c[0] === 'number') {
      if (c[0] < b[0]) b[0] = c[0];
      if (c[1] < b[1]) b[1] = c[1];
      if (c[0] > b[2]) b[2] = c[0];
      if (c[1] > b[3]) b[3] = c[1];
    } else {
      for (const x of c) walk(x);
    }
  };
  if (g.type === 'GeometryCollection') {
    g.geometries.forEach((x: GeoJSON.Geometry) => walk((x as any).coordinates));
  } else {
    walk((g as any).coordinates);
  }
  return b;
}

/**
 * Compute representative point [lon, lat] for map markers/labels.
 * Uses outer ring centroid of largest part for polygons, coordinates for points, or bbox center fallback.
 */
export function repPoint(g: GeoJSON.Geometry, b: [number, number, number, number]): [number, number] {
  if (g.type === 'Point') return g.coordinates as [number, number];
  // centroid of the outer ring of the largest part (good enough for a map marker)
  const rings = g.type === 'Polygon' ? [g.coordinates[0]] : g.type === 'MultiPolygon' ? g.coordinates.map((p: number[][][]) => p[0]) : null;
  if (rings) {
    const ring = rings.reduce((a: number[][], r: number[][]) => (ringArea(r) > ringArea(a) ? r : a), rings[0]);
    let x = 0, y = 0;
    for (let i = 0; i < ring.length - 1; i++) { x += ring[i][0]; y += ring[i][1]; }
    const n = Math.max(1, ring.length - 1);
    return [x / n, y / n];
  }
  return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
}
