// File sources shared by the import worker and the Quick view worker:
// streams KML / KMZ / GeoJSON, reads zipped Shapefiles, CSV and Excel into RawFeatures.
import { unzipSync, strFromU8 } from 'fflate';
import { GeoJsonScanner, KmlScanner, detectLatLon, geojsonSrid, parseCsv, parsePlacemark, rowsToFeatures, type RawFeature } from './parsers';

export type Kind = 'kml' | 'kmz' | 'geojson' | 'shp' | 'csv' | 'xlsx';

export function kindOf(name: string): Kind | null {
  const n = name.toLowerCase();
  if (n.endsWith('.kml')) return 'kml';
  if (n.endsWith('.kmz')) return 'kmz';
  if (n.endsWith('.geojson') || n.endsWith('.json')) return 'geojson';
  if (n.endsWith('.zip')) return 'shp';
  if (n.endsWith('.csv') || n.endsWith('.txt')) return 'csv';
  if (n.endsWith('.xlsx') || n.endsWith('.xls')) return 'xlsx';
  return null;
}

// ------------------------------------------------------------------ feature sources
export async function* streamText(blob: Blob, onBytes: (n: number) => void): AsyncGenerator<string> {
  const reader = blob.stream().getReader();
  const dec = new TextDecoder('utf-8');
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    onBytes(value.byteLength);
    yield dec.decode(value, { stream: true });
  }
  const tail = dec.decode();
  if (tail) yield tail;
}

export interface Source { srid: number; crsLabel: string; features: AsyncGenerator<RawFeature>; notes: string[] }

export async function openSource(file: File, kind: Kind, onBytes: (n: number) => void, opts: { srid?: number; sheet?: number }): Promise<Source> {
  const notes: string[] = [];
  if (kind === 'kml' || kind === 'kmz') {
    let blob: Blob = file;
    if (kind === 'kmz') {
      const files = unzipSync(new Uint8Array(await file.arrayBuffer()), { filter: f => f.name.toLowerCase().endsWith('.kml') });
      const name = Object.keys(files)[0];
      if (!name) throw new Error('This KMZ does not contain a .kml file.');
      notes.push(`KMZ: reading ${name}`);
      blob = new Blob([files[name]]);
    }
    const scanner = new KmlScanner();
    async function* gen() {
      for await (const chunk of streamText(blob, onBytes)) for (const pm of scanner.push(chunk)) yield parsePlacemark(pm);
    }
    return { srid: 4326, crsLabel: 'EPSG:4326 (KML is always WGS84)', features: gen(), notes };
  }
  if (kind === 'geojson') {
    const scanner = new GeoJsonScanner();
    const it = streamText(file, onBytes);
    let srid = 4326;
    const first: RawFeature[] = [];
    // read until the header (and CRS) is known
    for (;;) {
      const r = await it.next();
      if (r.done) break;
      for (const f of scanner.push(r.value) as any[]) first.push({ p: f.properties ?? {}, g: f.geometry ?? null });
      if (scanner.header) { srid = geojsonSrid(scanner.header); break; }
    }
    if (opts.srid) srid = opts.srid;
    async function* gen() {
      for (const f of first) yield f;
      for await (const chunk of it) for (const f of scanner.push(chunk) as any[]) yield { p: f.properties ?? {}, g: f.geometry ?? null };
    }
    return { srid, crsLabel: `EPSG:${srid}${srid === 4326 && !scanner.header.includes('"crs"') ? ' (GeoJSON default)' : ''}`, features: gen(), notes };
  }
  if (kind === 'shp') {
    const buf = await file.arrayBuffer();
    onBytes(buf.byteLength);
    const files = unzipSync(new Uint8Array(buf));
    const prjName = Object.keys(files).find(n => n.toLowerCase().endsWith('.prj'));
    const prj = prjName ? strFromU8(files[prjName]) : null;
    const { default: shp } = await import('shpjs');
    // shpjs reprojects to WGS84 using the .prj (proj4) when one is present
    let fc: any = await shp(buf);
    if (Array.isArray(fc)) { notes.push(`${fc.length} shapefiles in the ZIP; all are imported`); fc = { features: fc.flatMap((x: any) => x.features) }; }
    if (!prj) notes.push('No .prj file: coordinates assumed to be EPSG:4326');
    const crsLabel = prj ? `${(prj.match(/^\w+\["([^"]+)"/) ?? [])[1] ?? 'from .prj'} → reprojected to EPSG:4326` : 'EPSG:4326 (assumed)';
    async function* gen() { for (const f of fc.features) yield { p: f.properties ?? {}, g: f.geometry ?? null } as RawFeature; }
    return { srid: 4326, crsLabel, features: gen(), notes };
  }
  // tables
  let rows: unknown[][];
  if (kind === 'csv') {
    const t = await file.text();
    onBytes(file.size);
    rows = parseCsv(t);
  } else {
    const { default: readXlsx } = await import('read-excel-file/web-worker');
    onBytes(file.size);
    rows = (await readXlsx(file, { sheet: opts.sheet ?? 1 })) as unknown[][];
  }
  if (rows.length < 2) throw new Error('The table has no data rows.');
  const cols = detectLatLon(rows[0].map(String));
  if (cols.lat == null && cols.loc == null) throw new Error('Could not find latitude/longitude columns (or a "Location" column like "25.61, 85.14").');
  notes.push(cols.loc != null ? `Coordinates read from the "${rows[0][cols.loc]}" column` : `Coordinates from "${rows[0][cols.lat!]}" / "${rows[0][cols.lon!]}"`);
  const feats = rowsToFeatures(rows, cols);
  async function* gen() { for (const f of feats) yield f; }
  return { srid: 4326, crsLabel: 'EPSG:4326 (GPS latitude/longitude)', features: gen(), notes };
}

