// Projected coordinates (metres) -> longitude / latitude in the browser, for Quick view: the
// coordinate systems Indian water-body files come in (NWIC / SAC use EPSG:7755). Definitions are
// PostGIS's own (spatial_ref_sys.proj4text), so a file seen in Quick view lands where an upload of
// the same file is stored; reproject.test.ts checks points against PostGIS ST_Transform.
import proj4 from 'proj4';
import { simplify } from './geomMath';

const LCC_KALIANPUR = '+a=6377299.151 +b=6356098.145120132 +towgs84=295,736,257,0,0,0,0 +units=m +no_defs';
const kalianpur = (lat: number, lon: number) =>
  `+proj=lcc +lat_1=${lat} +lat_0=${lat} +lon_0=${lon} +k_0=0.99878641 +x_0=2743195.5 +y_0=914398.5 ${LCC_KALIANPUR}`;
const utm = (zone: number) => `+proj=utm +zone=${zone} +datum=WGS84 +units=m +no_defs`;

export const PROJECTED: Record<number, { name: string; def: string }> = {
  7755: { name: 'WGS 84 / India NSF LCC', def: '+proj=lcc +lat_1=12.472955 +lat_2=35.17280444444444 +lat_0=24 +lon_0=80 +x_0=4000000 +y_0=4000000 +datum=WGS84 +units=m +no_defs' },
  3857: { name: 'Web Mercator', def: '+proj=merc +a=6378137 +b=6378137 +lat_ts=0 +lon_0=0 +x_0=0 +y_0=0 +k=1 +units=m +nadgrids=@null +wktext +no_defs' },
  24378: { name: 'Kalianpur 1975 / India zone I', def: kalianpur(32.5, 68) },
  24379: { name: 'Kalianpur 1975 / India zone IIa', def: kalianpur(26, 74) },
  24380: { name: 'Kalianpur 1975 / India zone IIb', def: kalianpur(26, 90) },
  24381: { name: 'Kalianpur 1975 / India zone IIIa', def: kalianpur(19, 80) },
  24383: { name: 'Kalianpur 1975 / India zone IVa', def: kalianpur(12, 80) },
  ...Object.fromEntries([42, 43, 44, 45, 46, 47].map(z => [32600 + z, { name: `WGS 84 / UTM zone ${z}N`, def: utm(z) }])),
};

export type ToLonLat = (x: number, y: number) => [number, number];

/** A converter from the CRS to lon/lat, or null when Quick view does not know the CRS. */
export function toLonLat(srid: number): ToLonLat | null {
  if (srid === 4326) return (x, y) => [x, y];
  const d = PROJECTED[srid];
  if (!d) return null;
  const c = proj4(d.def, 'WGS84');
  return (x, y) => c.forward([x, y]) as [number, number];
}

/** Converts every position of a geometry in place (positions are [x, y, ...] arrays). */
export function reprojectInPlace(g: GeoJSON.Geometry, f: ToLonLat): GeoJSON.Geometry {
  const walk = (c: any) => {
    if (typeof c[0] === 'number') { const [lon, lat] = f(c[0], c[1]); c[0] = lon; c[1] = lat; return; }
    for (const x of c) walk(x);
  };
  if (g.type === 'GeometryCollection') g.geometries.forEach(x => reprojectInPlace(x, f));
  else walk(g.coordinates);
  return g;
}

/** The first position of a geometry, or null. */
export function firstPosition(g: GeoJSON.Geometry | null): [number, number] | null {
  if (!g) return null;
  let c: any = g.type === 'GeometryCollection' ? g.geometries[0] && (g.geometries[0] as any).coordinates : (g as any).coordinates;
  while (Array.isArray(c) && Array.isArray(c[0])) c = c[0];
  return Array.isArray(c) && typeof c[0] === 'number' ? [c[0], c[1]] : null;
}

const inIndia = ([lon, lat]: [number, number]) => lon >= 66 && lon <= 100 && lat >= 5 && lat <= 39;
export const isLonLat = ([x, y]: [number, number]) => Math.abs(x) <= 180 && Math.abs(y) <= 90;

/** A file that does not name its CRS but has coordinates in metres: the CRS they fit, or null.
 *  Only systems where a position in India cannot be mistaken for another (NWIC / SAC's EPSG:7755,
 *  Web Mercator); UTM and the Kalianpur zones overlap each other, so those are never guessed. */
export function guessCrs(p: [number, number]): number | null {
  for (const srid of [7755, 3857]) {
    const f = toLonLat(srid)!;
    const q = f(p[0], p[1]);
    if (Number.isFinite(q[0]) && Number.isFinite(q[1]) && inIndia(q)) return srid;
  }
  return null;
}

export const crsName = (srid: number) => (srid === 4326 ? 'latitude/longitude' : `EPSG:${srid} (${PROJECTED[srid]?.name ?? 'unknown'})`);
export const SUPPORTED_TEXT = 'latitude/longitude, EPSG:7755 (India NSF LCC), UTM zones 42N–47N, the Kalianpur 1975 India zones and Web Mercator';

const DEG_1M = 1 / 111320;

/** Turns one file's geometries into lon/lat, simplified to about 1 m (Quick view keeps less in memory).
 *  The first position decides what the numbers really are: metres in a file that names no system
 *  are read as the system they fit (guessCrs), or refused; degrees in a file that names a projected
 *  system are read as degrees. What was done is in `notes`. */
export class LonLatReader {
  srid: number;
  notes: string[] = [];
  private conv: ToLonLat;
  private checked = false;

  constructor(private file: string, srid: number) {
    const conv = toLonLat(srid);
    if (!conv) throw new Error(`${file}: coordinates are in EPSG:${srid}, which Quick view cannot convert (it reads ${SUPPORTED_TEXT}). `
      + 'Upload the file on Data Upload instead: the server converts any coordinate system.');
    this.srid = srid;
    this.conv = conv;
  }

  /** The geometry in lon/lat (the input may be changed), or null when it has no position. */
  read(g: GeoJSON.Geometry): GeoJSON.Geometry | null {
    if (!this.checked) {
      const p = firstPosition(g);
      if (!p) return null;
      this.checked = true;
      this.decide(p);
    }
    // simplify first, in the file's units (1 m either way), then convert the fewer points left
    return this.srid === 4326 ? simplify(g, DEG_1M) : reprojectInPlace(simplify(g, 1), this.conv);
  }

  private decide(p: [number, number]) {
    const f = this.file;
    if (this.srid === 4326 && !isLonLat(p)) {
      const guess = guessCrs(p);
      if (guess == null) throw new Error(`${f}: the coordinates are in metres (the first is ${Math.round(p[0])}, ${Math.round(p[1])}) but the file does not `
        + 'say which coordinate system. Upload it on Data Upload and choose the system there, or export it again with its CRS.');
      this.use(guess);
      this.notes.push(`${f}: the file does not name its coordinate system; its coordinates fit ${crsName(guess)} and were read as that.`);
    } else if (this.srid !== 4326 && isLonLat(p)) {
      this.notes.push(`${f}: the file says ${crsName(this.srid)}, but its coordinates are latitude/longitude, so they were read as that.`);
      this.use(4326);
    } else if (this.srid !== 4326) {
      this.notes.push(`${f}: coordinates converted from ${crsName(this.srid)} to latitude/longitude.`);
    }
  }

  private use(srid: number) { this.srid = srid; this.conv = toLonLat(srid)!; }
}
