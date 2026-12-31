/// <reference lib="webworker" />
// Quick view worker: reads KML / KMZ / GeoJSON / Shapefile / CSV / Excel files entirely in the
// browser (nothing is uploaded) and answers questions about them: filtered points for the map,
// statistics, outlines inside the visible area, and exports. The full outlines stay in this
// worker, so the page itself only holds one point per water body.
import { type RawFeature } from './parsers';
import { kindOf, openSource } from './sources';
import { planClusters, type ClusterParams, type PlanResult } from './clusterEngine';
import { nearestDistances, type Kind } from './tileDistances';
import { buildPlanFile, forUpload, type PlannedWaterbody } from '../lib/browserPlan';
import { LonLatReader } from './reproject';

declare const self: DedicatedWorkerGlobalScope;
const post = (m: unknown, transfer: Transferable[] = []) => self.postMessage(m, transfer);

interface Item {
  file: number; id: string; type: string; name: string; area: number | null; lon: number; lat: number;
  bbox: [number, number, number, number]; g: GeoJSON.Geometry; p: Record<string, unknown>;
}
let items: Item[] = [];
let files: string[] = [];
let current: number[] = [];          // indices matching the current filter

export interface ViewFilter { area_min?: number; area_max?: number; types?: string[]; q?: string }
export interface ViewStats {
  count: number; total: number; area_ha: number; area_unknown: number; types: [string, number][];
  classes: Record<string, number>; largest: { i: number; id: string; type: string; name: string; area: number | null; file: string; lon: number; lat: number }[];
  bbox: [number, number, number, number] | null;
}

// ------------------------------------------------------------------ geometry helpers
export { ringArea, polyArea, areaHa, simplifyLine, simplify, bboxOf, repPoint } from './geomMath';
import { areaHa, bboxOf, repPoint } from './geomMath';
const pick = (p: Record<string, unknown>, keys: string[]) => {
  for (const k of keys) { const v = p[k]; if (v != null && String(v).trim() !== '') return String(v).trim(); }
  return '';
};
const ID_KEYS = ['id', 'id2', 'ID', 'objectid', 'OBJECTID', 'objectid_1', 'fid', 'FID', 'wb_id', 'uid', 'code'];
const TYPE_KEYS = ['waterbody_type', 'type', 'Type', 'TYPE', 'wb_type', 'source_type', 'Name', 'l4type', 'category', 'class'];
const NAME_KEYS = ['wetname', 'name', 'NAME', 'wb_name', 'village', 'Village'];

// ------------------------------------------------------------------ commands
async function load(list: File[]) {
  items = []; files = list.map(f => f.name);
  const total = list.reduce((s, f) => s + f.size, 0);
  let bytes = 0, lastPost = 0, skipped = 0;
  const notes: string[] = [];
  for (let fi = 0; fi < list.length; fi++) {
    const f = list[fi];
    const kind = kindOf(f.name);
    if (!kind) throw new Error(`${f.name}: unsupported file type (use KML, KMZ, GeoJSON, zipped Shapefile, CSV or Excel)`);
    const src = await openSource(f, kind, n => { bytes += n; }, {});
    notes.push(...src.notes.map(x => `${f.name}: ${x}`));
    // coordinates in metres (NWIC / SAC files are EPSG:7755) become lon/lat here
    const reader = new LonLatReader(f.name, src.srid);
    let n = 0;
    for await (const raw of src.features as AsyncGenerator<RawFeature>) {
      n++;
      const g = raw.g && reader.read(raw.g);
      if (!g) { skipped++; continue; }
      const b = bboxOf(g);
      if (!isFinite(b[0])) { skipped++; continue; }
      const [lon, lat] = repPoint(g, b);
      items.push({ file: fi, id: pick(raw.p, ID_KEYS) || `${fi + 1}-${n}`, type: pick(raw.p, TYPE_KEYS) || '—',
                   name: pick(raw.p, NAME_KEYS), area: areaHa(g), lon, lat, bbox: b, g, p: raw.p });
      if (items.length - lastPost >= 5000) { lastPost = items.length; post({ type: 'progress', bytes, total, features: items.length }); }
    }
    notes.push(...reader.notes);
  }
  post({ type: 'loaded', count: items.length, skipped, files, notes, groupFields: groupFields() });
}

/** Attributes that can keep clusters apart ("within"): a few to a few thousand distinct values, mostly filled. */
function groupFields(): { name: string; values: number }[] {
  const sample = items.length > 20000 ? items.filter((_, i) => i % Math.ceil(items.length / 20000) === 0) : items;
  const seen = new Map<string, Set<string>>(), filled = new Map<string, number>();
  for (const it of sample) for (const [k, v] of Object.entries(it.p)) {
    if (v == null || String(v).trim() === '') continue;
    filled.set(k, (filled.get(k) ?? 0) + 1);
    let s = seen.get(k); if (!s) seen.set(k, s = new Set());
    if (s.size <= 3000) s.add(String(v).trim());
  }
  return [...seen.entries()]
    // not ids / coordinates / areas: a field with a different value for most water bodies groups nothing
    .filter(([k, s]) => s.size >= 2 && s.size <= 3000 && s.size <= sample.length * 0.3 && (filled.get(k) ?? 0) >= sample.length * 0.5)
    .map(([name, s]) => ({ name, values: s.size }))
    .sort((a, b) => a.values - b.values);
}

// ------------------------------------------------------------------ cluster planning (JJ-15)
export const MAX_PLAN_INPUT = 30_000;            // same as the server: a district or a block at a time
export interface PlanRequest { params: ClusterParams; within: string | null; kinds: Kind[] }
let plan: { res: PlanResult; idx: number[]; dist: Partial<Record<Kind, (number | null)[]>>; req: PlanRequest } | null = null;
let planAbort: AbortController | null = null;
const VILLAGE_KEYS = ['village', 'Village', 'VILLAGE', 'village_name', 'vill_name'];

const planPoints = (idx: number[], dist: Partial<Record<Kind, (number | null)[]>>, within: string | null) =>
  idx.map((i, k) => ({
    id: String(i), lon: items[i].lon, lat: items[i].lat, area_ha: items[i].area,
    group: within ? (String(items[i].p[within] ?? '').trim() || null) : null,
    road_m: dist.road?.[k] ?? null, village: pick(items[i].p, VILLAGE_KEYS) || null,
  }));

async function makePlan(req: PlanRequest) {
  const idx = current.slice();
  if (!idx.length) throw new Error('No water bodies match the filter.');
  if (idx.length > MAX_PLAN_INPUT)
    throw new Error(`${idx.length.toLocaleString()} water bodies match. Plan up to ${MAX_PLAN_INPUT.toLocaleString()} at a time: narrow the filter (area, type, or a block or district name in the search).`);
  planAbort?.abort();
  planAbort = new AbortController();
  // same water bodies as the last plan: keep the distances already measured (planning again is instant)
  const same = plan != null && plan.idx.length === idx.length && plan.idx.every((v, k) => v === idx[k]);
  const dist: Partial<Record<Kind, (number | null)[]>> = {};
  for (const k of req.kinds) if (same && plan!.dist[k]) dist[k] = plan!.dist[k];
  const todo = req.kinds.filter(k => !dist[k]);
  if (todo.length) {
    post({ type: 'planProgress', phase: 'distances', done: 0, total: idx.length * todo.length });
    Object.assign(dist, await nearestDistances(idx.map(i => ({ id: String(i), geom: items[i].g })), {
      kinds: todo, signal: planAbort.signal,
      onProgress: (done, total) => post({ type: 'planProgress', phase: 'distances', done, total }),
    }));
  }
  post({ type: 'planProgress', phase: 'clusters' });
  const res = planClusters(planPoints(idx, dist, req.within), req.params);
  plan = { res, idx, dist, req };
  const overlay: GeoJSON.Feature[] = [];
  for (const c of res.clusters) {
    const pr = { id: c.seq, seq: c.seq, name: c.name, n: c.wb_count, area_ha: c.total_area_ha, status: 'proposed' };
    overlay.push({ type: 'Feature', properties: { ...pr, kind: 'hull' }, geometry: c.hull });
    overlay.push({ type: 'Feature', properties: { ...pr, kind: 'label' }, geometry: { type: 'Point', coordinates: c.centroid } });
  }
  // not in any cluster: rings on the map, and the largest in a list
  const loose = res.unclustered_ids.map((sid, k) => ({ i: Number(sid), why: res.unclustered_why[k] }));
  for (const { i, why } of loose)
    overlay.push({ type: 'Feature', properties: { kind: 'loose', why }, geometry: { type: 'Point', coordinates: [items[i].lon, items[i].lat] } });
  const kOf = new Map(idx.map((i, k) => [i, k]));
  const looseList = loose.sort((a, b) => (items[b.i].area ?? 0) - (items[a.i].area ?? 0) || a.i - b.i).slice(0, 200).map(({ i, why }) => ({
    i, id: items[i].id, type: items[i].type, area: items[i].area, lon: items[i].lon, lat: items[i].lat, why,
    road_m: dist.road?.[kOf.get(i)!] ?? null, village: pick(items[i].p, VILLAGE_KEYS) || null,
  }));
  const clustered = res.clusters.reduce((s, c) => s + c.wb_count, 0);
  const nullRoad = dist.road ? dist.road.filter(d => d == null).length : null;
  post({ type: 'planned', overlay: { type: 'FeatureCollection', features: overlay },
         summary: { input: idx.length, clusters: res.clusters.length, clustered, unclustered: idx.length - clustered,
                    unclustered_few: res.unclustered_why.filter(w => w === 'few').length,
                    unclustered_limit: res.unclustered_why.filter(w => w === 'limit').length,
                    route_m: res.clusters.reduce((s, c) => s + c.route_m, 0),
                    area_ha: res.clusters.reduce((s, c) => s + c.total_area_ha, 0), no_road_within_50km: nullRoad },
         loose: looseList,
         clusters: res.clusters.map(({ member_ids, hull, ...c }) => ({ ...c, bbox: bboxOf(hull) })) });
}

/** "Compare settings": other rules on the last plan's water bodies and distances (summaries only). */
function comparePlans(list: { params: ClusterParams; within: string | null }[]) {
  if (!plan) throw new Error('Make a plan first.');
  const { idx, dist } = plan;
  post({ type: 'compared', rows: list.map(({ params, within }) => {
    const r = planClusters(planPoints(idx, dist, within), params);
    const clustered = r.clusters.reduce((s, c) => s + c.wb_count, 0);
    return { input_count: idx.length, cluster_count: r.clusters.length, clustered, unclustered: idx.length - clustered,
             route_m: r.clusters.reduce((s, c) => s + c.route_m, 0) };
  }) });
}

/** The plan as a file (download) or as the request "Save for the team" sends. */
function planOutput(name: string, mode: 'file' | 'upload') {
  if (!plan) throw new Error('Make a plan first.');
  const { res, idx, dist, req } = plan;
  const kOf = new Map(idx.map((i, k) => [String(i), k]));
  const used = new Map<string, number>();
  const waterbodies = new Map<string, PlannedWaterbody>();
  for (const c of res.clusters) for (const eid of c.member_ids) {
    const i = Number(eid), k = kOf.get(eid)!, it = items[i];
    const n = (used.get(it.id) ?? 0) + 1;                     // a file may repeat an id: keep them apart
    used.set(it.id, n);
    waterbodies.set(eid, {
      id: n > 1 ? `${it.id} (${n})` : it.id, geom: it.g, name: it.name || null, type: it.type !== '—' ? it.type : null,
      area_ha: it.area, road_m: dist.road?.[k] ?? null, river_m: dist.river?.[k] ?? null, canal_m: dist.canal?.[k] ?? null,
      village: pick(it.p, VILLAGE_KEYS) || null, block: req.within ? (String(it.p[req.within] ?? '') || null) : null, attributes: it.p,
    });
  }
  const pkg = buildPlanFile({ name, file: files.join(', '), params: { ...req.params, within_field: req.within, distances: req.kinds },
                              inputCount: idx.length, clusters: res.clusters, waterbodies });
  if (mode === 'upload') {
    const { body, waterbodies: n } = forUpload(pkg);
    post({ type: 'planBody', body, waterbodies: n });
  } else {
    post({ type: 'exported', format: 'plan', blob: new Blob([JSON.stringify(pkg)], { type: 'application/geo+json' }) });
  }
}

function matches(it: Item, f: ViewFilter): boolean {
  if (f.area_min != null && !(it.area != null && it.area >= f.area_min)) return false;
  if (f.area_max != null && !(it.area != null && it.area <= f.area_max)) return false;
  if (f.types?.length && !f.types.includes(it.type)) return false;
  if (f.q && !(it.id.toLowerCase().includes(f.q) || it.name.toLowerCase().includes(f.q))) return false;
  return true;
}

const CLASSES: [string, number, number][] = [['< 0.1 ha', 0, .1], ['0.1–0.5 ha', .1, .5], ['0.5–1 ha', .5, 1],
  ['1–3 ha', 1, 3], ['3–5 ha', 3, 5], ['> 5 ha', 5, Infinity]];

function filter(f: ViewFilter) {
  const q = f.q?.trim().toLowerCase() || undefined;
  const ff = { ...f, q };
  current = [];
  const types = new Map<string, number>();
  const classes: Record<string, number> = Object.fromEntries(CLASSES.map(c => [c[0], 0]));
  let area = 0, unknown = 0;
  const b: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  // points as a compact typed array: [lon, lat, index, area] per water body
  const buf = new Float64Array(items.length * 4);
  let k = 0;
  const allTypes = new Map<string, number>();
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    allTypes.set(it.type, (allTypes.get(it.type) ?? 0) + 1);
    if (!matches(it, ff)) continue;
    current.push(i);
    types.set(it.type, (types.get(it.type) ?? 0) + 1);
    if (it.area == null) unknown++;
    else {
      area += it.area;
      for (const [name, lo, hi] of CLASSES) if (it.area >= lo && it.area < hi) { classes[name]++; break; }
    }
    if (it.lon < b[0]) b[0] = it.lon; if (it.lat < b[1]) b[1] = it.lat; if (it.lon > b[2]) b[2] = it.lon; if (it.lat > b[3]) b[3] = it.lat;
    buf[k++] = it.lon; buf[k++] = it.lat; buf[k++] = i; buf[k++] = it.area ?? -1;
  }
  const largest = [...current].sort((x, y) => (items[y].area ?? -1) - (items[x].area ?? -1)).slice(0, 100)
    .map(i => ({ i, id: items[i].id, type: items[i].type, name: items[i].name, area: items[i].area, file: files[items[i].file],
                 lon: items[i].lon, lat: items[i].lat }));
  const stats: ViewStats = {
    count: current.length, total: items.length, area_ha: area, area_unknown: unknown,
    types: [...allTypes.entries()].sort((a, c) => c[1] - a[1]).map(([t]) => [t, types.get(t) ?? 0]),
    classes, largest, bbox: current.length ? b : null,
  };
  const pts = buf.slice(0, k);
  post({ type: 'filtered', stats, points: pts }, [pts.buffer]);
}

function inView(bb: [number, number, number, number], limit = 6000) {
  const out: GeoJSON.Feature[] = [];
  for (const i of current) {
    const b = items[i].bbox;
    if (b[2] < bb[0] || b[0] > bb[2] || b[3] < bb[1] || b[1] > bb[3]) continue;
    out.push({ type: 'Feature', id: i, properties: { i, a: items[i].area }, geometry: items[i].g });
    if (out.length >= limit) break;
  }
  post({ type: 'outlines', fc: { type: 'FeatureCollection', features: out }, truncated: out.length >= limit });
}

function details(i: number) {
  const it = items[i];
  post({ type: 'details', item: { i, id: it.id, type: it.type, name: it.name, area: it.area, lon: it.lon, lat: it.lat,
                                  file: files[it.file], bbox: it.bbox, props: it.p } });
}

function exportData(format: 'csv' | 'geojson') {
  let blob: Blob;
  if (format === 'geojson') {
    const parts: string[] = ['{"type":"FeatureCollection","features":['];
    current.forEach((i, n) => {
      const it = items[i];
      parts.push((n ? ',' : '') + JSON.stringify({ type: 'Feature', properties: { ...it.p, quick_area_ha: it.area, source_file: files[it.file] }, geometry: it.g }));
    });
    parts.push(']}');
    blob = new Blob(parts, { type: 'application/geo+json' });
  } else {
    const keys = new Set<string>();
    for (const i of current.slice(0, 5000)) Object.keys(items[i].p).forEach(k => keys.add(k));
    const cols = [...keys];
    const esc = (v: unknown) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const lines = ['﻿' + ['id', 'type', 'area_ha', 'lat', 'lon', 'source_file', ...cols].map(esc).join(',')];
    for (const i of current) {
      const it = items[i];
      lines.push([it.id, it.type, it.area?.toFixed(4) ?? '', it.lat.toFixed(6), it.lon.toFixed(6), files[it.file], ...cols.map(c => it.p[c])].map(esc).join(','));
    }
    blob = new Blob([lines.join('\n')], { type: 'text/csv' });
  }
  post({ type: 'exported', format, blob });
}

self.onmessage = async (e: MessageEvent) => {
  const m = e.data;
  try {
    if (m.cmd === 'load') { await load(m.files); filter({}); }
    else if (m.cmd === 'filter') filter(m.filter ?? {});
    else if (m.cmd === 'view') inView(m.bbox);
    else if (m.cmd === 'details') details(m.i);
    else if (m.cmd === 'export') exportData(m.format);
    else if (m.cmd === 'plan') await makePlan(m.req);
    else if (m.cmd === 'planCancel') planAbort?.abort();
    else if (m.cmd === 'planFile') planOutput(m.name, m.mode);
    else if (m.cmd === 'planCompare') comparePlans(m.list);
  } catch (err) {
    post({ type: 'error', cmd: m.cmd, message: (err as Error).message });
  }
};
