import { existsSync, openAsBlob, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GeoJsonScanner, KmlScanner, decodeXml, detectLatLon, geojsonSrid, guessMapping, parseCsv, parsePlacemark, rowsToFeatures,
} from './parsers';

const SAMPLE = resolve(__dirname, '../../../sample_data/nwic_bihar_sample_300.kml');

/** Feed text in awkward chunk sizes to prove chunk boundaries never lose features. */
function chunks(s: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out;
}

describe('KML', () => {
  const kml = readFileSync(SAMPLE, 'utf8');

  it('finds every placemark regardless of chunk size', () => {
    for (const size of [7, 997, 65536, 1_000_000]) {
      const sc = new KmlScanner();
      let n = 0;
      for (const c of chunks(kml, size)) n += sc.push(c).length;
      expect(n).toBe(300);
    }
  });

  it('parses the NWIC placemark: name, SimpleData and MultiGeometry polygon', () => {
    const sc = new KmlScanner();
    const pm = sc.push(kml)[0];
    const f = parsePlacemark(pm);
    expect(f.p.Name).toBe('Tank/Pond');
    expect(f.p.id).toBe('35983');
    expect(f.p.area_ha).toBe('1.16941610762254');
    expect(f.p.src_agency).toBe('SAC N');
    expect(f.g?.type).toBe('Polygon');
    const ring = (f.g as GeoJSON.Polygon).coordinates[0];
    expect(ring.length).toBeGreaterThan(10);
    expect(ring[0][0]).toBeCloseTo(87.0724347, 6);
    expect(ring[0][1]).toBeCloseTo(24.9815768, 6);
  });

  it('handles holes, multipolygons, points and entities', () => {
    const xml = `<Placemark><name>A &amp; B</name><MultiGeometry>
      <Polygon><outerBoundaryIs><LinearRing><coordinates>0,0 1,0 1,1 0,1 0,0</coordinates></LinearRing></outerBoundaryIs>
      <innerBoundaryIs><LinearRing><coordinates>.2,.2 .4,.2 .4,.4 .2,.2</coordinates></LinearRing></innerBoundaryIs></Polygon>
      <Polygon><outerBoundaryIs><LinearRing><coordinates>5,5,0 6,5,0 6,6,0 5,5,0</coordinates></LinearRing></outerBoundaryIs></Polygon>
      </MultiGeometry><ExtendedData><Data name="x"><value>1</value></Data></ExtendedData></Placemark>`;
    const f = parsePlacemark(xml);
    expect(f.p.Name).toBe('A & B');
    expect(f.p.x).toBe('1');
    expect(f.g?.type).toBe('MultiPolygon');
    const mp = f.g as GeoJSON.MultiPolygon;
    expect(mp.coordinates.length).toBe(2);
    expect(mp.coordinates[0].length).toBe(2); // outer + hole
    const pt = parsePlacemark('<Placemark><Point><coordinates>85.1,25.6,0</coordinates></Point></Placemark>');
    expect(pt.g).toEqual({ type: 'Point', coordinates: [85.1, 25.6] });
    expect(decodeXml('<![CDATA[x < y]]>')).toBe('x < y');
  });

  // The full 349 MB Bihar file: run with  JJ_FULL_KML=C:/path/wb_br.kml npm test
  const full = process.env.JJ_FULL_KML;
  it.runIf(!!full && existsSync(full!))('streams the full Bihar KML (152,363 features)', async () => {
    const blob = await openAsBlob(full!);
    const reader = blob.stream().getReader();
    const dec = new TextDecoder();
    const sc = new KmlScanner();
    let n = 0, noGeom = 0;
    const ids = new Set<string>();
    const t0 = Date.now();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const pm of sc.push(dec.decode(value, { stream: true }))) {
        const f = parsePlacemark(pm);
        n++;
        if (!f.g) noGeom++;
        ids.add(String(f.p.id));
      }
    }
    console.log(`full KML: ${n} features, ${ids.size} unique ids, ${noGeom} without geometry, ${((Date.now() - t0) / 1000).toFixed(1)}s for ${(statSync(full!).size / 1e6).toFixed(0)} MB`);
    expect(n).toBe(152363);
    expect(ids.size).toBe(152363);
    expect(noGeom).toBe(0);
  }, 600_000);
});

describe('GeoJSON', () => {
  const fc = JSON.stringify({
    type: 'FeatureCollection', name: 'x', crs: { type: 'name', properties: { name: 'urn:ogc:def:crs:EPSG::7755' } },
    features: [
      { type: 'Feature', properties: { id: 1, note: 'brace } in "string" \\ ok' }, geometry: { type: 'Point', coordinates: [1, 2] } },
      { type: 'Feature', properties: { id: 2, nested: { a: [1, { b: 2 }] } }, geometry: null },
      { type: 'Feature', properties: { id: 3 }, geometry: { type: 'Point', coordinates: [3, 4] } },
    ],
    bbox: { not: 'a feature' },
  });

  it('streams features across any chunk boundary and stops at the end of the array', () => {
    for (const size of [1, 3, 17, 64, 10_000]) {
      const sc = new GeoJsonScanner();
      const out: any[] = [];
      for (const c of chunks(fc, size)) out.push(...sc.push(c));
      expect(out.map(f => f.properties.id)).toEqual([1, 2, 3]);
      expect(out[0].properties.note).toBe('brace } in "string" \\ ok');
      expect(geojsonSrid(sc.header)).toBe(7755);
    }
  });

  it('defaults to EPSG:4326', () => {
    expect(geojsonSrid('{"type":"FeatureCollection",')).toBe(4326);
    expect(geojsonSrid('"crs":{"type":"name","properties":{"name":"urn:ogc:def:crs:OGC:1.3:CRS84"}}')).toBe(4326);
  });
});

describe('CSV / coordinates', () => {
  it('reads lat/lon columns', () => {
    const rows = parseCsv('waterbody_id,latitude,longitude,name\nWB001,18.5204,73.8567,"Pond, big"\nWB002,18.5221,73.8592,x\n');
    const cols = detectLatLon(rows[0]);
    const f = rowsToFeatures(rows, cols);
    expect(f.length).toBe(2);
    expect(f[0].g).toEqual({ type: 'Point', coordinates: [73.8567, 18.5204] });
    expect(f[0].p.name).toBe('Pond, big');
  });

  it('reads a combined "Location" column (Jaljeevika survey form) and rejects bad rows', () => {
    const rows = [['Village Name', 'Location', 'Pond Area'], ['Gurupalli', '19.555631, 80.196747', 50], ['X', 'n/a', 1]];
    const f = rowsToFeatures(rows, detectLatLon(rows[0] as string[]));
    expect(f[0].g).toEqual({ type: 'Point', coordinates: [80.196747, 19.555631] });
    expect(f[1].g).toBeNull();
  });

  it('guesses the NWIC field mapping', () => {
    const fields = ['Name', 'id', 'objectid_1', 'wetname', 'area_ha', 'lat', 'long'].map(name => ({
      name, unique: ['id', 'objectid_1'].includes(name), nonNull: 10, numeric: !['Name', 'wetname'].includes(name) }));
    const m = guessMapping(fields, 10, 'waterbody');
    expect(m.id_field).toBe('id');
    expect(m.area_field).toBe('area_ha');
    expect(m.type_field).toBe('Name');
    expect(m.name_field).toBe('wetname');
  });
});
