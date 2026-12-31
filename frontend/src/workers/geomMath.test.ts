import { describe, it, expect } from 'vitest';
import { ringArea, polyArea, areaHa, simplify, simplifyLine, bboxOf, repPoint } from './geomMath';

// Ray-casting point-in-polygon algorithm for verification
function pointInPolygon(pt: [number, number], ring: number[][]): boolean {
  const [x, y] = pt;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersect = (yi > y !== yj > y) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

describe('geomMath unit tests', () => {
  const R = 6378137;
  const rad = Math.PI / 180;
  const lat = 25.0;
  const lon = 82.0;
  // 1 km in degrees at 25°N
  const dLat = 1000 / (R * rad);
  const dLon = 1000 / (R * Math.cos(lat * rad) * rad);

  it('(a) area is within 0.5% of a known value (1 km x 1 km near 25N gives ~100 ha)', () => {
    const squareGeom: GeoJSON.Geometry = {
      type: 'Polygon',
      coordinates: [[
        [lon, lat],
        [lon + dLon, lat],
        [lon + dLon, lat + dLat],
        [lon, lat + dLat],
        [lon, lat],
      ]],
    };
    const area = areaHa(squareGeom);
    expect(area).not.toBeNull();
    // 1 km² = 100 hectares; must be within 0.5% (i.e. between 99.5 and 100.5 ha)
    const relDiff = Math.abs(area! - 100) / 100;
    expect(relDiff).toBeLessThan(0.005);
  });

  it('(b) holes are subtracted', () => {
    const outerRing = [
      [lon, lat],
      [lon + 2 * dLon, lat],
      [lon + 2 * dLon, lat + 2 * dLat],
      [lon, lat + 2 * dLat],
      [lon, lat],
    ];
    const holeRing = [
      [lon + 0.5 * dLon, lat + 0.5 * dLat],
      [lon + 1.5 * dLon, lat + 0.5 * dLat],
      [lon + 1.5 * dLon, lat + 1.5 * dLat],
      [lon + 0.5 * dLon, lat + 1.5 * dLat],
      [lon + 0.5 * dLon, lat + 0.5 * dLat],
    ];

    const polyWithHole: GeoJSON.Geometry = {
      type: 'Polygon',
      coordinates: [outerRing, holeRing],
    };
    const outerArea = areaHa({ type: 'Polygon', coordinates: [outerRing] })!;
    const holeArea = areaHa({ type: 'Polygon', coordinates: [holeRing] })!;
    const combinedArea = areaHa(polyWithHole)!;

    expect(combinedArea).toBeCloseTo(outerArea - holeArea, 5);
    expect(combinedArea).toBeLessThan(outerArea);
  });

  it("(c) a MultiPolygon's area is the sum of its parts", () => {
    const poly1 = [
      [lon, lat],
      [lon + dLon, lat],
      [lon + dLon, lat + dLat],
      [lon, lat + dLat],
      [lon, lat],
    ];
    const poly2 = [
      [lon + 2 * dLon, lat + 2 * dLat],
      [lon + 3 * dLon, lat + 2 * dLat],
      [lon + 3 * dLon, lat + 3 * dLat],
      [lon + 2 * dLon, lat + 3 * dLat],
      [lon + 2 * dLon, lat + 2 * dLat],
    ];

    const multiPoly: GeoJSON.Geometry = {
      type: 'MultiPolygon',
      coordinates: [[poly1], [poly2]],
    };

    const area1 = areaHa({ type: 'Polygon', coordinates: [poly1] })!;
    const area2 = areaHa({ type: 'Polygon', coordinates: [poly2] })!;
    const multiArea = areaHa(multiPoly)!;

    expect(multiArea).toBeCloseTo(area1 + area2, 5);
  });

  it('(d) simplifying at about 1 m never leaves a ring with fewer than 4 points and never changes area by more than 0.5%', () => {
    const tol = 1 / 111320; // ~1 m in degrees
    // Construct a polygon ring with many intermediate vertices with slight sub-meter deviations
    const ring: number[][] = [];
    const steps = 20;
    // Bottom edge
    for (let i = 0; i < steps; i++) {
      const frac = i / steps;
      ring.push([lon + frac * dLon, lat + (i % 2 === 0 ? 0.000001 : 0)]);
    }
    // Right edge
    for (let i = 0; i < steps; i++) {
      const frac = i / steps;
      ring.push([lon + dLon + (i % 2 === 0 ? 0.000001 : 0), lat + frac * dLat]);
    }
    // Top edge
    for (let i = 0; i < steps; i++) {
      const frac = i / steps;
      ring.push([lon + (1 - frac) * dLon, lat + dLat + (i % 2 === 0 ? 0.000001 : 0)]);
    }
    // Left edge
    for (let i = 0; i < steps; i++) {
      const frac = i / steps;
      ring.push([lon + (i % 2 === 0 ? 0.000001 : 0), lat + (1 - frac) * dLat]);
    }
    ring.push(ring[0]); // close ring

    const originalGeom: GeoJSON.Geometry = { type: 'Polygon', coordinates: [ring] };
    const simplified = simplify(originalGeom, tol) as GeoJSON.Polygon;

    expect(simplified.coordinates[0].length).toBeGreaterThanOrEqual(4);
    const origArea = areaHa(originalGeom)!;
    const simpArea = areaHa(simplified)!;
    const areaDiffFrac = Math.abs(simpArea - origArea) / origArea;
    expect(areaDiffFrac).toBeLessThanOrEqual(0.005);

    // Also test a 4-point ring is never reduced below 4 points
    const minRing = [
      [lon, lat],
      [lon + dLon, lat],
      [lon + dLon, lat + dLat],
      [lon, lat],
    ];
    const simplifiedMin = simplifyLine(minRing, tol);
    expect(simplifiedMin.length).toBeGreaterThanOrEqual(4);
  });

  it('(e) empty or null geometry returns null, not 0', () => {
    expect(areaHa(null)).toBeNull();
    expect(areaHa(undefined)).toBeNull();
    expect(areaHa({ type: 'Polygon', coordinates: [] })).toBeNull();
    expect(areaHa({ type: 'Polygon', coordinates: [[]] })).toBeNull();
    expect(areaHa({ type: 'MultiPolygon', coordinates: [] })).toBeNull();
  });

  it('(f) points and lines have no area', () => {
    expect(areaHa({ type: 'Point', coordinates: [lon, lat] })).toBeNull();
    expect(areaHa({ type: 'LineString', coordinates: [[lon, lat], [lon + dLon, lat + dLat]] })).toBeNull();
    expect(areaHa({ type: 'MultiPoint', coordinates: [[lon, lat], [lon + dLon, lat]] })).toBeNull();
    expect(areaHa({ type: 'MultiLineString', coordinates: [[[lon, lat], [lon + dLon, lat]]] })).toBeNull();
  });

  it('(g) bboxOf and repPoint of a concave polygon give a point inside it', () => {
    // Non-convex / concave polygon (interior angle at [5, 8] is 270° > 180°)
    const concaveRing = [
      [0, 0],
      [10, 0],
      [10, 10],
      [6, 10],
      [5, 8],
      [4, 10],
      [0, 10],
      [0, 0],
    ];

    const concaveGeom: GeoJSON.Geometry = {
      type: 'Polygon',
      coordinates: [concaveRing],
    };

    const bbox = bboxOf(concaveGeom);
    expect(bbox).toEqual([0, 0, 10, 10]);

    const rep = repPoint(concaveGeom, bbox);
    expect(pointInPolygon(rep, concaveRing)).toBe(true);
  });
});
