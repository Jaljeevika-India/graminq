// The Dashboard's model: aggregation levels, count / area criteria (as typed, and as the API reads them), unit
// conversion, the locations API's types, and the CSV the table is exported as.
//
// A criterion travels in the URL as `op:value[:value2][:unit]`, e.g. loc_count=gte:50, loc_area=btw:100:500:ac
// (the same text backend/app/criteria.py parses), so a view can be bookmarked and shared.
import { api } from './api';
import type { Filters, Region } from './filters';
import { toQuery } from './filters';
import { ACRES_PER_HA } from './format';

export type Level = 'state' | 'district' | 'block' | 'panchayat' | 'village';
export const LEVELS: Level[] = ['state', 'district', 'block', 'panchayat', 'village'];
export const LEVEL_INFO: Record<Level, { one: string; many: string; short: string }> = {
  state: { one: 'state', many: 'states', short: 'State' },
  district: { one: 'district', many: 'districts', short: 'District' },
  block: { one: 'block / taluka', many: 'blocks / talukas', short: 'Block' },
  panchayat: { one: 'gram panchayat', many: 'gram panchayats', short: 'Gram panchayat' },
  village: { one: 'village', many: 'villages', short: 'Village' },
};
export const isLevel = (v: string | undefined | null): v is Level => !!v && (LEVELS as string[]).includes(v);

export type AreaUnit = 'ac' | 'ha' | 'km2';
export const AREA_UNITS: Record<AreaUnit, { label: string; perHa: number }> = {
  ac: { label: 'acres', perHa: ACRES_PER_HA },
  ha: { label: 'hectares', perHa: 1 },
  km2: { label: 'km²', perHa: 0.01 },
};

export type Mode = 'any' | 'min' | 'max' | 'eq' | 'gt' | 'lt' | 'btw';
export const MODES: { value: Mode; label: string }[] = [
  { value: 'any', label: 'Any' }, { value: 'min', label: 'Minimum (at least)' }, { value: 'max', label: 'Maximum (at most)' },
  { value: 'eq', label: 'Exactly' }, { value: 'gt', label: 'Greater than' }, { value: 'lt', label: 'Less than' },
  { value: 'btw', label: 'Between' },
];
const OP: Record<Exclude<Mode, 'any'>, string> = { min: 'gte', max: 'lte', eq: 'eq', gt: 'gt', lt: 'lt', btw: 'btw' };
const MODE_OF: Record<string, Mode> = { gte: 'min', lte: 'max', eq: 'eq', gt: 'gt', lt: 'lt', btw: 'btw' };
const OP_WORDS: Record<string, string> = { gte: 'at least', lte: 'at most', gt: 'more than', lt: 'fewer than', eq: 'exactly' };

/** What the boxes hold while a person is typing (text, not numbers: half-typed values must not be lost). */
export interface Draft { mode: Mode; a: string; b: string; unit: AreaUnit }
export const emptyDraft = (unit: AreaUnit = 'ac'): Draft => ({ mode: 'any', a: '', b: '', unit });
export type Kind = 'count' | 'area';

const MAX_VALUE = 1e12;
const num = (t: string) => (t.trim() === '' ? NaN : Number(t));
const show = (v: number) => (Number.isInteger(v) ? v.toLocaleString('en-IN') : String(+v.toFixed(2)));

/** The criterion as the API reads it, or the message to show next to the box. `param` null with no error: no criterion. */
export function draftToParam(d: Draft, kind: Kind): { param: string | null; error: string | null } {
  if (d.mode === 'any') return { param: null, error: null };
  const what = kind === 'count' ? 'Water-body count' : 'Total area';
  const a = num(d.a), b = num(d.b);
  const bad = (m: string) => ({ param: null, error: m });
  if (!Number.isFinite(a)) return bad(`${what}: enter a number`);
  if (d.mode === 'btw' && !Number.isFinite(b)) return bad(`${what}: enter both ends of the range`);
  for (const v of d.mode === 'btw' ? [a, b] : [a]) {
    if (v < 0) return bad(`${what} cannot be negative`);
    if (v > MAX_VALUE) return bad(`${what}: ${v} is too large`);
    if (kind === 'count' && !Number.isInteger(v)) return bad(`${what} must be a whole number`);
  }
  if (d.mode === 'btw' && a > b) return bad(`The minimum (${show(a)}) is larger than the maximum (${show(b)})`);
  if (d.mode === 'lt' && a === 0) return bad(`${what}: nothing is less than 0`);
  const nums = d.mode === 'btw' ? [a, b] : [a];
  return { param: [OP[d.mode], ...nums.map(n => String(+n)), ...(kind === 'area' ? [d.unit] : [])].join(':'), error: null };
}

/** The boxes for a criterion read from the URL. */
export function paramToDraft(text: string | undefined, kind: Kind, fallbackUnit: AreaUnit = 'ac'): Draft {
  if (!text) return emptyDraft(fallbackUnit);
  const parts = text.split(':');
  const mode = MODE_OF[parts[0]];
  if (!mode) return emptyDraft(fallbackUnit);
  let unit: AreaUnit = fallbackUnit;
  const rest = parts.slice(1);
  if (kind === 'area' && rest.length && rest[rest.length - 1] in AREA_UNITS) unit = rest.pop() as AreaUnit;
  return { mode, a: rest[0] ?? '', b: rest[1] ?? '', unit };
}

/** "at least 50 water bodies", "between 100 and 500 acres": what a criterion says, in words. */
export function criterionWords(text: string | undefined, kind: Kind): string {
  if (!text) return '';
  const d = paramToDraft(text, kind);
  const unit = kind === 'area' ? ` ${AREA_UNITS[d.unit].label}` : ' water bodies';
  const a = show(Number(d.a)), b = show(Number(d.b));
  if (d.mode === 'btw') return `between ${a} and ${b}${unit}`;
  return `${kind === 'area' && (d.mode === 'lt' || d.mode === 'gt') ? (d.mode === 'lt' ? 'less than' : 'more than') : OP_WORDS[OP[d.mode as Exclude<Mode, 'any'>]]} ${a}${unit}`;
}

/** What the criteria ask, without the noun: "at least 50 water bodies and at least 50 acres" (empty without criteria). */
export function criteriaParts(f: Pick<Filters, 'loc_count' | 'loc_area'>): string {
  return [criterionWords(f.loc_count, 'count'), criterionWords(f.loc_area, 'area')].filter(Boolean).join(' and ');
}

/** The whole criterion for a title or chip: "villages with at least 50 water bodies and at least 50 acres". */
export function criteriaWords(f: Pick<Filters, 'loc_level' | 'loc_count' | 'loc_area'>): string {
  const level = isLevel(f.loc_level) ? f.loc_level : 'village';
  const parts = criteriaParts(f);
  return parts ? `${LEVEL_INFO[level].many} with ${parts}` : `every ${LEVEL_INFO[level].one}`;
}

/** Changing the unit keeps the meaning: 50 acres becomes 20.23 hectares. */
export function convertDraft(d: Draft, unit: AreaUnit): Draft {
  if (d.unit === unit) return d;
  const conv = (t: string) => {
    const n = num(t);
    return Number.isFinite(n) ? String(+((n / AREA_UNITS[d.unit].perHa) * AREA_UNITS[unit].perHa).toPrecision(8)) : t;
  };
  return { ...d, a: conv(d.a), b: conv(d.b), unit };
}

// ---------------------------------------------------------------------------
// the locations API
// ---------------------------------------------------------------------------
export interface LocationRow {
  id: number; level: Level; name: string; code: string | null;
  state: string | null; state_id: number | null; district: string | null; district_id: number | null;
  block: string | null; block_id: number | null; panchayat: string | null;
  water_bodies: number; area_ha: number; area_acres: number; avg_area_ha: number | null; avg_area_acres: number | null;
  villages: number | null; blocks: number | null; lon: number | null; lat: number | null;
  bbox: [number, number, number, number] | null;
}
export interface Totals { locations: number; water_bodies: number; area_ha: number; area_acres: number }
export interface LocationsResponse {
  level: Level; rows: LocationRow[]; total: number; limit: number; offset: number;
  totals: Totals & { villages: number | null }; scope: Totals;
  level_available: boolean; strategy: 'summary' | 'live' | 'mixed'; criteria: string | null; ms: number;
}
export type SortKey = 'name' | 'count' | 'area' | 'avg' | 'state' | 'district' | 'block' | 'villages';

/** The region a row stands for (so a click can narrow every filter to it, or open it on the map). */
export function rowRegion(r: Pick<LocationRow, 'id' | 'level' | 'state_id' | 'district_id' | 'block_id'>): Region {
  const up = (a: number | null) => (a == null ? undefined : [a]);
  switch (r.level) {
    case 'state': return { state: [r.id] };
    case 'district': return { state: up(r.state_id), district: [r.id] };
    case 'block': return { state: up(r.state_id), district: up(r.district_id), block: [r.id] };
    case 'village': return { state: up(r.state_id), district: up(r.district_id), block: up(r.block_id), village: [r.id] };
    default: return { state: up(r.state_id), district: up(r.district_id), block: up(r.block_id), panchayat: [r.id] };
  }
}

export interface TableQuery { level: Level; search: string; sort: SortKey; dir: 'asc' | 'desc'; limit: number; offset: number }

export function locationsPath(filters: Filters, t: TableQuery): string {
  return '/analytics/locations' + toQuery(filters, { loc_level: t.level, search: t.search.trim() || undefined, sort: t.sort, dir: t.dir, limit: t.limit, offset: t.offset });
}

// ---------------------------------------------------------------------------
// export: every matching location as one CSV (pages of 2,000 are joined here, nothing large crosses the network at once)
// ---------------------------------------------------------------------------
const CSV_COLUMNS: [string, (r: LocationRow) => string | number | null][] = [
  ['Level', r => r.level], ['Name', r => r.name], ['Code', r => r.code], ['Gram panchayat', r => r.panchayat], ['Block / taluka', r => r.block],
  ['District', r => r.district], ['State', r => r.state], ['Water bodies', r => r.water_bodies],
  ['Total area (acres)', r => +r.area_acres.toFixed(3)], ['Total area (ha)', r => +r.area_ha.toFixed(3)],
  ['Average area (acres)', r => (r.avg_area_acres == null ? null : +r.avg_area_acres.toFixed(3))],
  ['Villages with water bodies', r => r.villages], ['Blocks with water bodies', r => r.blocks],
  ['Latitude', r => (r.lat == null ? null : +r.lat.toFixed(6))], ['Longitude', r => (r.lon == null ? null : +r.lon.toFixed(6))],
];
const cell = (v: string | number | null) => {
  if (v == null) return '';
  const s = String(v);
  // a leading = + - @ (or a tab / carriage return, which spreadsheets also accept before a formula) would be run as a
  // formula: names are text, so they are marked as text
  const safe = /^[=+\-@\t\r]/.test(s) && typeof v === 'string' ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
export function locationsCsv(rows: LocationRow[]): string {
  const head = CSV_COLUMNS.map(([h]) => cell(h)).join(',');
  return '﻿' + [head, ...rows.map(r => CSV_COLUMNS.map(([, f]) => cell(f(r))).join(','))].join('\r\n') + '\r\n';
}

export const EXPORT_PAGE = 2000;
export const EXPORT_MAX = 200_000;

/** Every location matching the filters, page after page, up to EXPORT_MAX; `truncated` says there were more (the caller
 *  must tell the person). A combined answer of several databases can list only its first 2,000 (the server says so with
 *  an error): then the message says to choose a state. */
export async function fetchAllLocations(filters: Filters, t: Omit<TableQuery, 'limit' | 'offset'>,
                                        onProgress?: (done: number, total: number) => void, signal?: AbortSignal):
    Promise<{ rows: LocationRow[]; total: number; truncated: boolean }> {
  const rows: LocationRow[] = [];
  let total = Infinity, all = 0;
  while (rows.length < total && rows.length < EXPORT_MAX) {
    const page = await api<LocationsResponse>(locationsPath(filters, { ...t, limit: EXPORT_PAGE, offset: rows.length }), { signal });
    all = page.total;
    total = Math.min(page.total, EXPORT_MAX);
    rows.push(...page.rows);
    onProgress?.(rows.length, total);
    if (!page.rows.length) break;
  }
  return { rows, total: all, truncated: all > rows.length };
}

// ---------------------------------------------------------------------------
// cluster jobs
// ---------------------------------------------------------------------------
export interface ClusterJob {
  id: number; name: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'; kind: string;
  progress: { parts_total: number; parts_done: number; percent: number; next: string | null; eta_s: number | null };
  input_count: number; cluster_count: number; clustered: number; unclustered: number; area_ha: number; area_acres: number;
  plan_id: number | null; error: string | null; errors: { part: string; error: string }[];
  params: Record<string, unknown>; criteria: string | null; eligible_units: number | null; level: Level | null; outside: number;
  created_at: string; started_at: string | null; finished_at: string | null; elapsed_s: number | null; created_by: string | null;
}

export interface AnalyticsStatus {
  summary: { fresh: boolean; built_at: string | null; build_ms: number | null; by_level: Record<string, { locations: number; water_bodies: number }> };
  panchayats_loaded: boolean; timeout_ms: number;
  timings: { samples: number; slow_ms: number; by_kind: Record<string, { n: number; p50_ms: number; p95_ms: number; max_ms: number; slow: number }> };
}
