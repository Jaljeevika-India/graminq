/// <reference lib="webworker" />
// Import worker: parses the file off the main thread (the page never freezes),
// inspects it, then streams batches of features to the API, which validates,
// repairs, reprojects and derives everything in PostGIS.
import { geomBounds, guessMapping, vertexCount } from './parsers';
import { kindOf, openSource, type Kind } from './sources';

declare const self: DedicatedWorkerGlobalScope;

export { kindOf, type Kind } from './sources';

let cancelled = false;
const cancelListeners = new Set<() => void>();
const post = (m: unknown) => self.postMessage(m);

function abortableSleep(ms: number): Promise<void> {
  if (cancelled) return Promise.reject(new Error('cancelled'));
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const onCancel = () => {
      clearTimeout(timer);
      cancelListeners.delete(onCancel);
      reject(new Error('cancelled'));
    };
    timer = setTimeout(() => {
      cancelListeners.delete(onCancel);
      resolve();
    }, ms);
    cancelListeners.add(onCancel);
  });
}

// ------------------------------------------------------------------ inspect
interface FieldStat { name: string; nonNull: number; numeric: boolean; values: Set<string>; unique: boolean; seen?: Set<string> }

async function inspect(file: File, kind: Kind, category: string, opts: { srid?: number; sheet?: number }) {
  let bytes = 0, lastPost = 0;
  const src = await openSource(file, kind, n => { bytes += n; }, opts);
  const types: Record<string, number> = {};
  const fields = new Map<string, FieldStat>();
  const bounds = [Infinity, Infinity, -Infinity, -Infinity];
  let n = 0, noGeom = 0, vertices = 0, multipart = 0, holes = 0;
  for await (const f of src.features) {
    if (cancelled) throw new Error('cancelled');
    n++;
    const t = f.g?.type ?? 'None';
    types[t] = (types[t] ?? 0) + 1;
    if (!f.g) noGeom++;
    else {
      geomBounds(f.g, bounds);
      vertices += vertexCount(f.g);
      if (t.startsWith('Multi') && (f.g as any).coordinates.length > 1) multipart++;
      if (t === 'Polygon') holes += (f.g as any).coordinates.length - 1;
      if (t === 'MultiPolygon') for (const p of (f.g as any).coordinates) holes += p.length - 1;
    }
    for (const [k, v] of Object.entries(f.p)) {
      let s = fields.get(k);
      if (!s) {
        // uniqueness is only tracked for ID-like fields (keeps memory bounded on 100k+ features)
        const idLike = /(^|_)(id|fid|gid|uid|code|key|no|objectid\w*)$|^id/i.test(k);
        s = { name: k, nonNull: 0, numeric: true, values: new Set(), unique: idLike, seen: idLike ? new Set() : undefined };
        fields.set(k, s);
      }
      if (v === null || v === undefined || v === '') continue;
      s.nonNull++;
      const str = String(v);
      if (s.numeric && !Number.isFinite(Number(str))) s.numeric = false;
      if (s.values.size < 12) s.values.add(str);
      if (s.seen) {
        if (s.seen.has(str)) { s.unique = false; s.seen = undefined; }
        else if (s.seen.size < 400_000) s.seen.add(str); else s.seen = undefined;
      }
    }
    if (n - lastPost >= 2000) { lastPost = n; post({ type: 'progress', phase: 'inspect', bytes, total: file.size, features: n }); }
  }
  const fl = [...fields.values()].map(s => ({
    name: s.name, nonNull: s.nonNull, numeric: s.numeric && s.nonNull > 0, unique: s.unique && s.nonNull > 0,
    sample: [...s.values].slice(0, 6), distinctApprox: s.seen ? s.seen.size : null,
  }));
  const dupId = (field?: string) => (field ? !fl.find(f => f.name === field)?.unique : false);
  const mapping = guessMapping(fl, n, category);
  const projected = Number.isFinite(bounds[0]) && (Math.abs(bounds[0]) > 180 || Math.abs(bounds[3]) > 90);
  return {
    file_name: file.name, file_size_bytes: file.size, kind, features: n, no_geometry: noGeom, geometry_types: types,
    multipart_features: multipart, polygon_holes: holes, vertices, bounds: Number.isFinite(bounds[0]) ? bounds : null,
    srid: src.srid, crs: src.crsLabel, projected_coordinates: projected,
    fields: fl, mapping, id_field_has_duplicates: dupId(mapping.id_field),
    area_fields: fl.filter(f => /area|hect|^ha$/i.test(f.name)).map(f => f.name),
    notes: src.notes,
  };
}

// ------------------------------------------------------------------ import
interface ImportOpts {
  apiBase: string; token: string; datasetId: number; jobId: number; srid: number; sheet?: number;
  batchFeatures?: number; batchBytes?: number; concurrency?: number;
}

async function postBatch(o: ImportOpts, features: { i: number; p: unknown; g: unknown }[]) {
  const body = JSON.stringify({ job_id: o.jobId, srid: o.srid, features });
  for (let attempt = 0; ; attempt++) {
    if (cancelled) throw new Error('cancelled');
    let res: Response;
    try {
      res = await fetch(`${o.apiBase}/datasets/${o.datasetId}/features`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${o.token}` }, body,
      });
    } catch (e) {
      if (cancelled || (e as Error).message === 'cancelled') throw new Error('cancelled');
      if (attempt < 3) {
        const waitS = Math.round(2 * (attempt + 1) ** 2);
        const reason = (e as Error).message || 'network error';
        post({ type: 'progress', phase: 'retry', attempt: attempt + 1, waitS, reason });
        await abortableSleep(waitS * 1000);
        continue;
      }
      throw new Error(`Network error while uploading: ${(e as Error).message}`);
    }
    if (res.ok) return res.json();
    if (res.status >= 500 && attempt < 3) {
      const waitS = Math.round(2 * (attempt + 1) ** 2);
      let reason = `${res.status}`;
      try { reason = (await res.json()).detail ?? reason; } catch { /* ignore */ }
      post({ type: 'progress', phase: 'retry', attempt: attempt + 1, waitS, reason });
      await abortableSleep(waitS * 1000);
      continue;
    }
    let msg = `${res.status}`;
    try { msg = (await res.json()).detail ?? msg; } catch { /* ignore */ }
    throw new Error(`Server rejected a batch: ${msg}`);
  }
}

async function runImport(file: File, kind: Kind, o: ImportOpts) {
  let bytes = 0;
  const src = await openSource(file, kind, n => { bytes += n; }, { srid: o.srid, sheet: o.sheet });
  const maxF = o.batchFeatures ?? 800, maxB = o.batchBytes ?? 2_500_000, conc = o.concurrency ?? 3;
  const totals = { received: 0, inserted: 0, valid: 0, repaired: 0, failed: 0, empty: 0, duplicates: 0, skipped: 0, batches: 0 };
  const inflight = new Set<Promise<void>>();
  let batch: { i: number; p: unknown; g: unknown }[] = [];
  let size = 0, idx = 0, firstError: any = null;

  const flush = async () => {
    if (!batch.length) return;
    const b = batch; batch = []; size = 0;
    const pr = postBatch(o, b).then(r => {
      for (const k of Object.keys(totals) as (keyof typeof totals)[]) if (typeof r[k] === 'number') totals[k] += r[k];
      totals.batches++;
      post({ type: 'progress', phase: 'import', bytes, total: file.size, features: idx, totals: { ...totals } });
    }).catch(e => { firstError ??= e; }).finally(() => inflight.delete(pr));
    inflight.add(pr);
    while (inflight.size >= conc) await Promise.race(inflight);
  };

  for await (const f of src.features) {
    if (cancelled || firstError) break;
    idx++;
    const item = { i: idx, p: f.p, g: f.g };
    const s = JSON.stringify(item).length;
    if (batch.length && (batch.length >= maxF || size + s > maxB)) await flush();
    batch.push(item); size += s;
  }
  if (!cancelled && !firstError) await flush();
  await Promise.all(inflight);
  if (firstError && !cancelled && firstError.message !== 'cancelled') throw firstError;
  return { ...totals, detected: idx, cancelled: cancelled || (firstError?.message === 'cancelled') };
}

self.onmessage = async (e: MessageEvent) => {
  const m = e.data;
  if (m.cmd === 'cancel') {
    cancelled = true;
    for (const cancel of cancelListeners) cancel();
    cancelListeners.clear();
    return;
  }
  cancelled = false;
  try {
    const kind = kindOf(m.file.name);
    if (!kind) throw new Error(m.file.name.toLowerCase().endsWith('.shp')
      ? 'Put the .shp together with its .dbf, .shx and .prj files into one ZIP and upload the ZIP.'
      : 'Unsupported file type. Use KML, KMZ, GeoJSON, zipped Shapefile, CSV or Excel.');
    if (m.cmd === 'inspect') post({ type: 'inspection', report: await inspect(m.file, kind, m.category, { srid: m.srid, sheet: m.sheet }) });
    if (m.cmd === 'import') post({ type: 'done', totals: await runImport(m.file, kind, m.opts) });
  } catch (err) {
    post({ type: 'error', message: (err as Error).message });
  }
};
