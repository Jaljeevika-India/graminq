// A cluster's visit order for the field: Google Maps directions in parts, and GPX / KML files that
// phone map apps open offline (Organic Maps, OsmAnd, Google Earth, QGIS).

export interface Stop { lat: number; lon: number; name: string; desc?: string }

/** Stops per Google Maps link (origin + waypoints + destination). Maps URLs take at most 9 waypoints,
 *  and only 3 in mobile browsers, so phones get 5 stops per part and everything else 10. */
export const stopsPerLink = () =>
  (typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches ? 5 : 10);

/** The whole route as consecutive driving directions; each part starts where the last one ended. */
export function googleLegs(stops: Stop[], per = stopsPerLink()): { from: number; to: number; url: string }[] {
  if (stops.length < 2) return [];
  const legs = [];
  for (let s = 0; s < stops.length - 1; s += per - 1) {
    const part = stops.slice(s, s + per);
    const at = (x: Stop) => `${x.lat},${x.lon}`;
    const u = new URLSearchParams({ api: '1', origin: at(part[0]), destination: at(part[part.length - 1]), travelmode: 'driving' });
    if (part.length > 2) u.set('waypoints', part.slice(1, -1).map(at).join('|'));
    legs.push({ from: s + 1, to: s + part.length, url: `https://www.google.com/maps/dir/?${u}` });
  }
  return legs;
}

const esc = (s: string) => s.replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]!));

/** Same layout as the plan's GPX export (backend/app/routers/clusters.py route_gpx). */
export function toGpx(title: string, stops: Stop[]): string {
  const pt = (tag: string, s: Stop, inner = '') => `<${tag} lat="${s.lat}" lon="${s.lon}">${inner}</${tag}>`;
  return ['<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="Jaljeevika Water Body Cluster Planning" xmlns="http://www.topografix.com/GPX/1/1">',
    `<metadata><name>${esc(title)}</name></metadata>`,
    ...stops.map(s => pt('wpt', s, `<name>${esc(s.name)}</name>${s.desc ? `<desc>${esc(s.desc)}</desc>` : ''}`)),
    `<trk><name>${esc(title)}</name><trkseg>${stops.map(s => pt('trkpt', s)).join('')}</trkseg></trk>`,
    '</gpx>', ''].join('\n');
}

export function toKml(title: string, stops: Stop[]): string {
  const at = (s: Stop) => `${s.lon},${s.lat}`;
  return ['<?xml version="1.0" encoding="UTF-8"?>',
    '<kml xmlns="http://www.opengis.net/kml/2.2"><Document>',
    `<name>${esc(title)}</name>`,
    ...stops.map(s => `<Placemark><name>${esc(s.name)}</name>${s.desc ? `<description>${esc(s.desc)}</description>` : ''}<Point><coordinates>${at(s)}</coordinates></Point></Placemark>`),
    `<Placemark><name>${esc(title)} · route</name><LineString><tessellate>1</tessellate><coordinates>${stops.map(at).join(' ')}</coordinates></LineString></Placemark>`,
    '</Document></kml>', ''].join('\n');
}

export function saveText(text: string, fileName: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = fileName; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export const safeName = (s: string) => s.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_') || 'route';
