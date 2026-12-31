import { api, apiRaw } from './api';
import type { Filters } from './filters';
import { toQuery } from './filters';

/** A file the server sent inside JSON (?wrap=1): its name, type and bytes (base64). */
export interface WrappedFile { filename: string; content_type: string; base64: string; size?: number }

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Saves a file under its name, from the browser (nothing on the way sees a "file download"). */
export function saveBlob(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}

/**
 * Downloads a file of the API (e.g. /cluster-plans/8/export?format=village_sheet) as an ordinary JSON answer and
 * saves it here. Download managers and antivirus web shields intercept or reset answers marked as a file
 * download (seen as ERR_CONNECTION_RESET on an Excel file); a JSON answer reaches the page like every other call.
 */
export async function downloadWrapped(path: string, fallback: string) {
  const f = await api<WrappedFile>(`${path}${path.includes('?') ? '&' : '?'}wrap=1`);
  saveBlob(new Blob([base64ToBytes(f.base64)], { type: f.content_type }), f.filename || fallback);
}

const MIME: Record<string, string> = {
  csv: 'text/csv', geojson: 'application/geo+json', kml: 'application/vnd.google-earth.kml+xml',
};

/**
 * Downloads exactly the water bodies these filters select (Admin: a whole dataset). The server returns pages
 * (each < 4.5 MB for serverless hosting); they are joined here into one file.
 */
export async function exportFiltered(filters: Filters, format: 'csv' | 'geojson' | 'kml',
                                     onProgress?: (done: number, total: number) => void, name = 'jaljeevika_waterbodies') {
  const q = (extra: Record<string, string | number>) => toQuery(filters, { format, ...extra });
  const { count, page_size } = await (await apiRaw(`/export${q({ part: 'count' })}`)).json();
  const parts: string[] = [await (await apiRaw(`/export${q({ part: 'head' })}`)).text()];
  let after = 0, done = 0;
  for (;;) {
    const r = await apiRaw(`/export${q({ part: 'body', after_id: after, limit: page_size })}`);
    parts.push(await r.text());
    done = Math.min(count, done + page_size);
    onProgress?.(done, count);
    const next = r.headers.get('X-Export-Next');
    if (r.headers.get('X-Export-Done') === '1' || !next) break;
    after = Number(next);
  }
  parts.push(await (await apiRaw(`/export${q({ part: 'tail' })}`)).text());
  const blob = new Blob(parts, { type: MIME[format] });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${name}_${new Date().toISOString().slice(0, 10)}.${format}`;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  return count as number;
}
