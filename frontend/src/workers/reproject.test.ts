import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LonLatReader, PROJECTED, firstPosition, guessCrs, isLonLat, reprojectInPlace, toLonLat } from './reproject';

// PostGIS ST_Transform of points across India into each system (tools/make_crs_fixture.py)
const F = JSON.parse(readFileSync(resolve(__dirname, '__fixtures__/crs_points_expected.json'), 'utf8'));
const metres = (a: [number, number], b: [number, number]) => {
  const k = Math.PI / 180, x = (a[0] - b[0]) * Math.cos(((a[1] + b[1]) / 2) * k) * 111_320, y = (a[1] - b[1]) * 110_574;
  return Math.hypot(x, y);
};

describe('coordinate conversion for Quick view', () => {
  it('knows every system in the fixture, and puts each point where PostGIS does', () => {
    expect(Object.keys(F.systems).map(Number).sort()).toEqual(Object.keys(PROJECTED).map(Number).sort());
    const worst: Record<string, number> = {};
    for (const [srid, pts] of Object.entries(F.systems) as [string, number[][]][]) {
      const f = toLonLat(Number(srid))!;
      for (const [lon, lat, x, y] of pts) {
        const d = metres(f(x, y), [lon, lat]);
        worst[srid] = Math.max(worst[srid] ?? 0, d);
      }
    }
    // WGS 84 systems agree to the millimetre; the Kalianpur 1975 zones within a metre (datum shift)
    for (const [srid, d] of Object.entries(worst)) expect(d, `EPSG:${srid}`).toBeLessThan(srid.startsWith('243') ? 1 : 0.01);
  });

  it('converts the first corner of a real SAC water body (Tiru Reservoir, Maharashtra) next to its own lat/long', () => {
    const p = toLonLat(7755)!(3694190.1815, 3411285.649);
    expect(metres(p, [77.0437125512, 18.5586219291])).toBeLessThan(2500);   // a corner of a 401 ha reservoir, not its centre
    expect(p[0]).toBeCloseTo(77.0585, 3);
    expect(p[1]).toBeCloseTo(18.5560, 3);
  });

  it('refuses systems it does not know instead of guessing', () => {
    expect(toLonLat(24382)).toBeNull();                 // Kalianpur 1880, in Indian yards, no datum shift
    expect(toLonLat(2154)).toBeNull();
    expect(toLonLat(4326)!(77, 18)).toEqual([77, 18]);
  });

  it('guesses only systems a point in India cannot be confused in', () => {
    const [lon, lat, x, y] = F.systems['7755'][10];
    expect(guessCrs([x, y])).toBe(7755);
    const m = F.systems['3857'][10];
    expect(guessCrs([m[2], m[3]])).toBe(3857);
    for (const z of ['32643', '32645']) {                 // UTM: ambiguous between zones, never guessed
      const u = F.systems[z][0];
      expect(guessCrs([u[2], u[3]])).toBeNull();
    }
    const k = F.systems['24381'][0];
    expect(guessCrs([k[2], k[3]])).toBeNull();
    expect(isLonLat([lon, lat])).toBe(true);
    expect(isLonLat([x, y])).toBe(false);
  });

  it('converts every position of every geometry type in place', () => {
    const f = toLonLat(7755)!;
    const [, , x, y] = F.systems['7755'][3];
    const ring = () => [[x, y], [x + 100, y], [x + 100, y + 100], [x, y]];
    const mp: GeoJSON.MultiPolygon = { type: 'MultiPolygon', coordinates: [[ring(), ring()], [ring()]] };
    reprojectInPlace(mp, f);
    for (const poly of mp.coordinates) for (const r of poly) for (const q of r) expect(isLonLat(q as [number, number])).toBe(true);
    expect(mp.coordinates[0][0][1][0]).toBeGreaterThan(mp.coordinates[0][0][0][0]);      // east stays east
    const gc: GeoJSON.GeometryCollection = { type: 'GeometryCollection', geometries: [
      { type: 'Point', coordinates: [x, y, 12.5] }, { type: 'LineString', coordinates: ring() }] };
    reprojectInPlace(gc, f);
    const pt = (gc.geometries[0] as GeoJSON.Point).coordinates;
    expect(isLonLat(pt as [number, number]) && pt[2] === 12.5).toBe(true);              // a height is kept
    expect(firstPosition(gc)).toEqual(pt.slice(0, 2));
    expect(firstPosition({ type: 'Polygon', coordinates: [] })).toBeNull();
    expect(firstPosition(null)).toBeNull();
  });
});

describe('reading a file into lon/lat (what Quick view does per file)', () => {
  const [lon, lat, x, y] = F.systems['7755'][17];
  const sq = (cx: number, cy: number, d: number): GeoJSON.Polygon =>
    ({ type: 'Polygon', coordinates: [[[cx, cy], [cx + d, cy], [cx + d, cy + d], [cx, cy + d], [cx, cy]]] });

  it('converts a file that names EPSG:7755, and says so', () => {
    const r = new LonLatReader('wb_sac_mh.GeoJSON', 7755);
    const g = r.read(sq(x, y, 200)) as GeoJSON.Polygon;
    expect(metres(g.coordinates[0][0] as [number, number], [lon, lat])).toBeLessThan(0.01);
    expect(r.notes).toEqual(['wb_sac_mh.GeoJSON: coordinates converted from EPSG:7755 (WGS 84 / India NSF LCC) to latitude/longitude.']);
    r.read(sq(x + 1000, y, 200));
    expect(r.notes).toHaveLength(1);                                        // decided once per file
  });

  it('reads metres in a file that names no system as EPSG:7755 when that is where they fit', () => {
    const r = new LonLatReader('no_crs.geojson', 4326);
    const g = r.read(sq(x, y, 200)) as GeoJSON.Polygon;
    expect(r.srid).toBe(7755);
    expect(metres(g.coordinates[0][0] as [number, number], [lon, lat])).toBeLessThan(0.01);
    expect(r.notes[0]).toMatch(/does not name its coordinate system.*EPSG:7755/);
  });

  it('refuses metres it cannot place instead of drawing them in the wrong place', () => {
    const u = F.systems['32644'][0];
    const r = new LonLatReader('utm_no_crs.geojson', 4326);
    expect(() => r.read(sq(u[2], u[3], 200))).toThrow(/in metres .* does not say which coordinate system/);
    expect(() => new LonLatReader('odd.geojson', 2154)).toThrow(/EPSG:2154, which Quick view cannot convert.*Upload the file/);
  });

  it('reads degrees as degrees even when the file claims a projected system', () => {
    const r = new LonLatReader('mislabelled.geojson', 7755);
    const g = r.read(sq(77.1, 18.5, 0.001)) as GeoJSON.Polygon;
    expect(g.coordinates[0][0]).toEqual([77.1, 18.5]);
    expect(r.srid).toBe(4326);
    expect(r.notes[0]).toMatch(/says EPSG:7755 .* coordinates are latitude\/longitude/);
  });

  it('simplifies to about a metre in either unit, and skips geometries with no position', () => {
    // a square outline with a vertex every tenth of a side, each 1 cm off the straight edge
    const dense = (cx: number, cy: number, side: number, off: number): GeoJSON.Polygon => {
      const c = [[0, 0], [1, 0], [1, 1], [0, 1]], ring: number[][] = [];
      for (let e = 0; e < 4; e++) for (let k = 0; k < 10; k++) {
        const [ax, ay] = c[e], [bx, by] = c[(e + 1) % 4], t = k / 10, w = k ? off : 0;
        ring.push([cx + (ax + (bx - ax) * t) * side + w, cy + (ay + (by - ay) * t) * side + w]);
      }
      ring.push(ring[0].slice());
      return { type: 'Polygon', coordinates: [ring] };
    };
    const inMetres = new LonLatReader('m', 7755).read(dense(x, y, 500, 0.01)) as GeoJSON.Polygon;
    const inDegrees = new LonLatReader('d', 4326).read(dense(77, 18, 0.005, 1e-7)) as GeoJSON.Polygon;
    expect(inMetres.coordinates[0]).toHaveLength(5);                        // the 4 corners, closed
    expect(inDegrees.coordinates[0]).toHaveLength(5);
    const bent = new LonLatReader('m', 7755).read(dense(x, y, 500, 3)) as GeoJSON.Polygon;   // 3 m off: kept
    expect(bent.coordinates[0].length).toBeGreaterThan(5);
    expect(new LonLatReader('e', 7755).read({ type: 'MultiPolygon', coordinates: [] })).toBeNull();
  });
});
