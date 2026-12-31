// Streaming parsers for large GIS files. They never hold more than one chunk of
// text plus one feature in memory, so a 350 MB KML imports without freezing or
// exhausting the browser. (DOMParser is unavailable in Web Workers, so KML is
// parsed with small, anchored regular expressions per <Placemark>.)

export interface RawFeature { p: Record<string, unknown>; g: GeoJSON.Geometry | null }

const COORD_DP = 1e7; // 7 decimals ≈ 1 cm

// ------------------------------------------------------------------ XML
const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function decodeXml(s: string): string {
  const cdata = s.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  if (cdata) return cdata[1];
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENT[e] ?? m;
  }).trim();
}

export function parseCoords(s: string): number[][] {
  const out: number[][] = [];
  for (const t of s.trim().split(/\s+/)) {
    if (!t) continue;
    const [x, y] = t.split(',');
    const lon = Number(x), lat = Number(y);
    if (Number.isFinite(lon) && Number.isFinite(lat)) out.push([Math.round(lon * COORD_DP) / COORD_DP, Math.round(lat * COORD_DP) / COORD_DP]);
  }
  return out;
}

const RE_COORDS = /<coordinates>([\s\S]*?)<\/coordinates>/;
function polygonFrom(xml: string): number[][][] | null {
  const outer = xml.match(/<outerBoundaryIs>([\s\S]*?)<\/outerBoundaryIs>/);
  if (!outer) return null;
  const oc = outer[1].match(RE_COORDS);
  if (!oc) return null;
  const rings = [parseCoords(oc[1])];
  for (const m of xml.matchAll(/<innerBoundaryIs>([\s\S]*?)<\/innerBoundaryIs>/g)) {
    const ic = m[1].match(RE_COORDS);
    if (ic) rings.push(parseCoords(ic[1]));
  }
  return rings;
}

export function kmlGeometry(xml: string): GeoJSON.Geometry | null {
  const polys: number[][][][] = [];
  for (const m of xml.matchAll(/<Polygon\b[^>]*>([\s\S]*?)<\/Polygon>/g)) {
    const p = polygonFrom(m[1]);
    if (p) polys.push(p);
  }
  const lines: number[][][] = [];
  for (const m of xml.matchAll(/<LineString\b[^>]*>([\s\S]*?)<\/LineString>/g)) {
    const c = m[1].match(RE_COORDS);
    if (c) lines.push(parseCoords(c[1]));
  }
  const pts: number[][] = [];
  for (const m of xml.matchAll(/<Point\b[^>]*>([\s\S]*?)<\/Point>/g)) {
    const c = m[1].match(RE_COORDS);
    if (c) { const cc = parseCoords(c[1]); if (cc.length) pts.push(cc[0]); }
  }
  const parts: GeoJSON.Geometry[] = [];
  if (polys.length) parts.push(polys.length === 1 ? { type: 'Polygon', coordinates: polys[0] } : { type: 'MultiPolygon', coordinates: polys });
  if (lines.length) parts.push(lines.length === 1 ? { type: 'LineString', coordinates: lines[0] } : { type: 'MultiLineString', coordinates: lines });
  if (pts.length) parts.push(pts.length === 1 ? { type: 'Point', coordinates: pts[0] } : { type: 'MultiPoint', coordinates: pts });
  if (!parts.length) return null;
  return parts.length === 1 ? parts[0] : { type: 'GeometryCollection', geometries: parts };
}

export function parsePlacemark(xml: string): RawFeature {
  const p: Record<string, unknown> = {};
  // placemark <name> (before ExtendedData / geometry). Stored as "Name", like GDAL does.
  const head = xml.split(/<ExtendedData|<Polygon|<MultiGeometry|<Point|<LineString/)[0];
  const name = head.match(/<name>([\s\S]*?)<\/name>/);
  if (name) p.Name = decodeXml(name[1]);
  for (const m of xml.matchAll(/<SimpleData\s+name="([^"]+)"\s*>([\s\S]*?)<\/SimpleData>/g)) p[m[1]] = decodeXml(m[2]);
  for (const m of xml.matchAll(/<SimpleData\s+name="([^"]+)"\s*\/>/g)) p[m[1]] = '';
  for (const m of xml.matchAll(/<Data\s+name="([^"]+)"\s*>[\s\S]*?<value>([\s\S]*?)<\/value>[\s\S]*?<\/Data>/g)) p[m[1]] = decodeXml(m[2]);
  if (!Object.keys(p).some(k => k !== 'Name')) {
    const d = head.match(/<description>([\s\S]*?)<\/description>/);
    if (d) p.description = decodeXml(d[1]).slice(0, 2000);
  }
  return { p, g: kmlGeometry(xml) };
}

/** Feed text chunks; returns complete <Placemark> blocks. */
export class KmlScanner {
  private buf = '';
  push(chunk: string): string[] {
    this.buf += chunk;
    const out: string[] = [];
    let start = this.buf.indexOf('<Placemark');
    while (start >= 0) {
      const end = this.buf.indexOf('</Placemark>', start);
      if (end < 0) break;
      out.push(this.buf.slice(start, end + 12));
      start = this.buf.indexOf('<Placemark', end + 12);
    }
    // keep only the unfinished placemark (or a short tail that may contain the start of a tag)
    this.buf = start >= 0 ? this.buf.slice(start) : this.buf.slice(-20);
    return out;
  }
}

// ------------------------------------------------------------------ GeoJSON
/** Incremental scanner that yields each object inside the top-level "features" array. */
export class GeoJsonScanner {
  private buf = '';          // unconsumed text (starts at the current feature, if one is open)
  private pos = 0;           // next index in buf to scan
  private inFeatures = false;
  private done = false;
  private depth = 0;         // brace depth inside the features array
  private inStr = false;
  private esc = false;
  private open = false;      // a feature object is open and starts at buf[0]
  header = '';

  push(chunk: string): unknown[] {
    const out: unknown[] = [];
    if (this.done) return out;
    this.buf += chunk;
    if (!this.inFeatures) {
      const m = /"features"\s*:\s*\[/.exec(this.buf);
      if (!m) {
        if (this.buf.length > 5e6) throw new Error('No "features" array found in the GeoJSON');
        return out;
      }
      this.header = this.buf.slice(0, m.index);
      this.buf = this.buf.slice(m.index + m[0].length);
      this.pos = 0;
      this.inFeatures = true;
    }
    const b = this.buf;
    let start = this.open ? 0 : -1;
    let i = this.pos;
    for (; i < b.length; i++) {
      const c = b.charCodeAt(i);
      if (this.inStr) {
        if (this.esc) this.esc = false;
        else if (c === 92) this.esc = true;          // backslash
        else if (c === 34) this.inStr = false;       // "
        continue;
      }
      if (c === 34) { this.inStr = true; continue; }
      if (c === 123) { if (this.depth === 0) start = i; this.depth++; }            // {
      else if (c === 125) {                                                          // }
        this.depth--;
        if (this.depth === 0 && start >= 0) { out.push(JSON.parse(b.slice(start, i + 1))); start = -1; }
      } else if (c === 93 && this.depth === 0) { this.done = true; break; }       // ] closes "features"
    }
    if (start >= 0) { this.buf = b.slice(start); this.pos = i - start; this.open = true; }
    else { this.buf = ''; this.pos = 0; this.open = false; }
    return out;
  }
}

/** EPSG code from a GeoJSON "crs" member (legacy GeoJSON 2008); RFC 7946 files are EPSG:4326. */
export function geojsonSrid(header: string): number {
  const m = header.match(/"crs"[\s\S]*?"name"\s*:\s*"([^"]+)"/);
  if (!m) return 4326;
  const name = m[1];
  if (/CRS84|4326$/i.test(name)) return 4326;
  const code = name.match(/EPSG:{1,2}(\d+)/i) ?? name.match(/(\d{4,6})$/);
  return code ? Number(code[1]) : 4326;
}

// ------------------------------------------------------------------ CSV / tables
export function parseCsv(t: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [], cur = '', q = false;
  if (t.charCodeAt(0) === 0xfeff) t = t.slice(1);
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cur.trim()); cur = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && t[i + 1] === '\n') i++;
      row.push(cur.trim());
      if (row.some(x => x !== '')) out.push(row);
      row = []; cur = '';
    } else cur += c;
  }
  row.push(cur.trim());
  if (row.some(x => x !== '')) out.push(row);
  return out;
}

const LAT = ['latitude', 'lat', 'y', 'gps_lat', 'lat_dd'];
const LON = ['longitude', 'lon', 'long', 'lng', 'x', 'gps_lon', 'gps_long', 'lon_dd'];
const LOC = ['location', 'gps', 'coordinates', 'latlong', 'lat_long', 'lat/long'];

export function detectLatLon(head: string[]): { lat?: number; lon?: number; loc?: number } {
  const low = head.map(h => h.toLowerCase().trim());
  const lat = low.findIndex(h => LAT.includes(h));
  const lon = low.findIndex(h => LON.includes(h));
  if (lat >= 0 && lon >= 0) return { lat, lon };
  const loc = low.findIndex(h => LOC.includes(h));
  return loc >= 0 ? { loc } : {};
}

export function rowsToFeatures(rows: unknown[][], cols: { lat?: number; lon?: number; loc?: number }): RawFeature[] {
  const head = rows[0].map(h => String(h ?? '').trim() || 'column');
  const out: RawFeature[] = [];
  for (const r of rows.slice(1)) {
    const p: Record<string, unknown> = {};
    head.forEach((h, i) => { p[h] = r[i] instanceof Date ? (r[i] as Date).toISOString() : r[i] ?? null; });
    let lat = NaN, lon = NaN;
    if (cols.lat != null && cols.lon != null) { lat = Number(r[cols.lat]); lon = Number(r[cols.lon]); }
    else if (cols.loc != null) {
      const m = String(r[cols.loc] ?? '').match(/(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)/);
      if (m) { lat = Number(m[1]); lon = Number(m[2]); }
    }
    const ok = Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0);
    out.push({ p, g: ok ? { type: 'Point', coordinates: [lon, lat] } : null });
  }
  return out;
}

// ------------------------------------------------------------------ inspection helpers
export function geomBounds(g: GeoJSON.Geometry | null, b: number[]) {
  if (!g) return;
  const walk = (c: any) => {
    if (typeof c[0] === 'number') {
      if (c[0] < b[0]) b[0] = c[0]; if (c[1] < b[1]) b[1] = c[1];
      if (c[0] > b[2]) b[2] = c[0]; if (c[1] > b[3]) b[3] = c[1];
    } else c.forEach(walk);
  };
  if (g.type === 'GeometryCollection') g.geometries.forEach(x => geomBounds(x, b));
  else walk((g as any).coordinates);
}

export function vertexCount(g: GeoJSON.Geometry | null): number {
  if (!g) return 0;
  if (g.type === 'GeometryCollection') return g.geometries.reduce((s, x) => s + vertexCount(x), 0);
  let n = 0;
  const walk = (c: any) => { if (typeof c[0] === 'number') n++; else c.forEach(walk); };
  walk((g as any).coordinates);
  return n;
}

export function guessMapping(fields: { name: string; unique: boolean; nonNull: number; numeric: boolean }[], total: number, category: string) {
  const find = (names: string[], pred: (f: typeof fields[number]) => boolean = () => true) => {
    for (const n of names) {
      const f = fields.find(x => x.name.toLowerCase() === n && pred(x));
      if (f) return f.name;
    }
    return undefined;
  };
  const complete = (f: typeof fields[number]) => f.unique && f.nonNull === total;
  return {
    id_field: find(['id', 'objectid', 'objectid_1', 'fid', 'wb_id', 'waterbody_id', 'wbid', 'uid', 'osm_id', 'gid'], complete)
      ?? fields.find(complete)?.name,
    type_field: category === 'waterbody' ? find(['level_iii', 'waterbody_type', 'wb_type', 'type', 'pond type', 'name']) : undefined,
    area_field: find(['area_ha', 'area', 'ha', 'area (ha)', 'pond area', 'area_hectare'], f => f.numeric),
    name_field: find(['wetname', 'name', 'wb_name', 'village name', 'gp_name', 'village', 'block', 'district']),
    class_field: find(['highway', 'class', 'fclass', 'type', 'category']),
    code_field: find(['code', 'census_code', 'lgd_code', 'village_code', 'vcode', 'c']),
  };
}
