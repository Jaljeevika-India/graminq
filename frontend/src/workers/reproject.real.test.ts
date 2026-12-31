// Real SAC / NWIC files through Quick view's own reading path (openSource + LonLatReader + the
// representative point), checked against the lat / long each feature carries in the file.
// The files are large and not in the repository, so this runs only when asked:
//   REAL_SAC_FILES="C:/Users/me/Downloads/wb_sac_mh.GeoJSON;C:/.../wb_sac_br.GeoJSON" npx vitest run reproject.real
import { openAsBlob, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { describe, expect, it } from 'vitest';
import { areaHa, bboxOf, repPoint } from './geomMath';
import { LonLatReader } from './reproject';
import { openSource } from './sources';

const FILES = (process.env.REAL_SAC_FILES ?? '').split(';').map(s => s.trim()).filter(Boolean);
// optional: what the server stored for an upload of the same file, { source_id: [area_ha, lon, lat] }
// (equal-area EPSG:6933 area, ST_PointOnSurface point), to compare Quick view with the upload path
const SERVER: Record<string, [number, number, number]> | null =
  process.env.REAL_SERVER_POINTS ? JSON.parse(readFileSync(process.env.REAL_SERVER_POINTS, 'utf8')) : null;
const metres = (a: number[], b: number[]) => {
  const k = Math.PI / 180;
  return Math.hypot((a[0] - b[0]) * Math.cos(((a[1] + b[1]) / 2) * k) * 111_320, (a[1] - b[1]) * 110_574);
};

describe.skipIf(!FILES.length)('real SAC water-body files in Quick view', () => {
  for (const path of FILES) {
    it(basename(path), async () => {
      const t0 = performance.now();
      const file = new File([await openAsBlob(path)], basename(path));
      const src = await openSource(file, 'geojson', () => undefined, {});
      const reader = new LonLatReader(file.name, src.srid);
      let n = 0, skipped = 0, withLatLon = 0, inside = 0, outsideIndia = 0;
      const dist: number[] = [], areaRatio: number[] = [], serverRatio: number[] = [];
      let serverInside = 0;
      const worst: { d: number; id: unknown }[] = [];
      for await (const raw of src.features) {
        n++;
        const g = raw.g && reader.read(raw.g);
        if (!g) { skipped++; continue; }
        const b = bboxOf(g);
        const p = repPoint(g, b);
        if (!(p[0] >= 66 && p[0] <= 100 && p[1] >= 5 && p[1] <= 39)) outsideIndia++;
        const lat = Number(raw.p.lat), lon = Number(raw.p.long ?? raw.p.lon);
        if (Number.isFinite(lat) && Number.isFinite(lon) && lat !== 0) {
          withLatLon++;
          // the file's own point must fall within the converted outline's box (+ 50 m)
          const pad = 50 / 111_320;
          if (lon >= b[0] - pad && lon <= b[2] + pad && lat >= b[1] - pad && lat <= b[3] + pad) inside++;
          const d = metres(p, [lon, lat]);
          dist.push(d);
          if (worst.length < 3 || d > worst[worst.length - 1].d) { worst.push({ d, id: raw.p.id }); worst.sort((a, c) => c.d - a.d); worst.length = Math.min(3, worst.length); }
        }
        const fileHa = Number(raw.p.area_ha), ours = areaHa(g);
        if (fileHa > 0 && ours) areaRatio.push(ours / fileHa);
        const sv = SERVER?.[String(raw.p.id)];
        if (sv && ours) {
          serverRatio.push(ours / sv[0]);
          // the server's point is on the surface: it must lie in our outline's box too (+ 50 m)
          const pad = 50 / 111_320;
          if (sv[1] >= b[0] - pad && sv[1] <= b[2] + pad && sv[2] >= b[1] - pad && sv[2] <= b[3] + pad) serverInside++;
        }
      }
      const q = (a: number[], f: number) => { const s = a.slice().sort((x, y) => x - y); return s[Math.floor((s.length - 1) * f)]; };
      const s = (performance.now() - t0) / 1000;
      console.log(`${file.name}: ${n.toLocaleString()} features in ${s.toFixed(0)} s, ${skipped} skipped; notes: ${reader.notes.join(' ')}\n`
        + `  file's lat/long inside the converted outline box: ${inside.toLocaleString()} of ${withLatLon.toLocaleString()}\n`
        + `  map point to the file's lat/long: median ${q(dist, 0.5).toFixed(1)} m, 99% within ${q(dist, 0.99).toFixed(0)} m; farthest ${worst.map(w => `${w.d.toFixed(0)} m (id ${w.id})`).join(', ')}\n`
        + `  our area / the file's area_ha: median ${q(areaRatio, 0.5).toFixed(4)}, 1%–99% ${q(areaRatio, 0.01).toFixed(4)}–${q(areaRatio, 0.99).toFixed(4)}`
        + (serverRatio.length ? `\n  compared with the server's upload of this file (${serverRatio.length.toLocaleString()} matched): area ratio median `
          + `${q(serverRatio, 0.5).toFixed(4)}, 1%–99% ${q(serverRatio, 0.01).toFixed(4)}–${q(serverRatio, 0.99).toFixed(4)}; server point inside our box: `
          + `${serverInside.toLocaleString()}` : ''));
      expect(src.srid).toBe(7755);
      expect(outsideIndia).toBe(0);
      expect(inside / withLatLon).toBeGreaterThan(0.999);
      if (serverRatio.length) {
        expect(serverInside / serverRatio.length).toBeGreaterThan(0.999);
        expect(Math.abs(q(serverRatio, 0.5) - 1)).toBeLessThan(0.01);      // sphere vs the server's equal-area: within 1 %
      }
    }, 1_800_000);
  }
});
