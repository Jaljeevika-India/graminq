// Live measurements of an outline being drawn (the saved values are worked out by the server on the ellipsoid).
import { ringArea } from '../workers/geomMath';

const R = 6371008.8;           // mean earth radius, m
const rad = Math.PI / 180;

/** Great-circle distance in metres. */
export function distM(a: number[], b: number[]): number {
  const dLat = (b[1] - a[1]) * rad, dLon = (b[0] - a[0]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Length of each side of a closed outline (corners in order; the last side returns to the first corner). */
export function sidesM(corners: number[][]): number[] {
  if (corners.length < 2) return [];
  const ring = corners.length > 2 ? [...corners, corners[0]] : corners;
  return ring.slice(1).map((p, i) => distM(ring[i], p));
}

/** Perimeter (m) and area (ha) of the outline through these corners. */
export function measure(corners: number[][]): { perimeterM: number; areaHa: number; sides: number[] } {
  const sides = sidesM(corners);
  const areaHa = corners.length >= 3 ? ringArea([...corners, corners[0]]) / 10_000 : 0;
  return { perimeterM: sides.reduce((s, x) => s + x, 0), areaHa, sides };
}
