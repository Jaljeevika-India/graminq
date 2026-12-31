// Filter state lives in the URL (?district=12&area_min=3&road_max=500 ...) so every
// screen — map, explorer, cluster planning — works on the same selection and a
// filtered view can be bookmarked or shared.
import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';

export interface Filters {
  // admin units: several may be chosen per level (?district=12,15)
  state?: number[]; district?: number[]; block?: number[]; panchayat?: number[]; village?: number[];
  area_min?: number; area_max?: number; area_class?: string[];
  road_max?: number; road_min?: number;
  survey?: string[]; intervention?: string[];
  type?: string[]; q?: string; near?: string; cross_boundary?: boolean;
  polygon?: GeoJSON.Polygon;
  datasets?: number[];
  ids?: number[];
  cluster?: number; cluster_plan?: number;
  // Dashboard: only water bodies in locations that meet a count / area criterion (see lib/analytics.ts for the text form)
  loc_level?: string; loc_count?: string; loc_area?: string;
}

export const ADMIN_LEVELS = ['state', 'district', 'block', 'panchayat', 'village'] as const;
export type AdminLevel = typeof ADMIN_LEVELS[number];
export type Region = Pick<Filters, AdminLevel>;
const NUM = ['area_min', 'area_max', 'road_max', 'road_min', 'cluster', 'cluster_plan'] as const;
const LIST = ['area_class', 'survey', 'intervention'] as const;
export const FILTER_KEYS = [...ADMIN_LEVELS, ...NUM, ...LIST, 'type', 'q', 'near', 'cross_boundary', 'polygon', 'datasets', 'ids',
  'loc_level', 'loc_count', 'loc_area'];

export function parseFilters(sp: URLSearchParams): Filters {
  const f: Filters = {};
  for (const k of ADMIN_LEVELS) {
    const ids = (sp.get(k) ?? '').split(',').filter(Boolean).map(Number).filter(Number.isFinite);
    if (ids.length) f[k] = [...new Set(ids)];
  }
  for (const k of NUM) {
    const v = sp.get(k);
    if (v !== null && v !== '' && !Number.isNaN(Number(v))) (f as any)[k] = Number(v);
  }
  for (const k of LIST) {
    const v = sp.get(k);
    if (v) (f as any)[k] = v.split(',').filter(Boolean);
  }
  if (sp.get('type')) f.type = sp.get('type')!.split('|').filter(Boolean);
  if (sp.get('q')) f.q = sp.get('q')!;
  if (sp.get('near')) f.near = sp.get('near')!;
  if (sp.get('cross_boundary')) f.cross_boundary = sp.get('cross_boundary') === '1';
  if (sp.get('datasets')) f.datasets = sp.get('datasets')!.split(',').map(Number);
  if (sp.get('ids')) f.ids = sp.get('ids')!.split(',').map(Number);
  if (sp.get('polygon')) { try { f.polygon = JSON.parse(sp.get('polygon')!); } catch { /* ignore */ } }
  for (const k of ['loc_level', 'loc_count', 'loc_area'] as const) { const v = sp.get(k); if (v) f[k] = v; }
  return f;
}

/** Query string understood by the API (same keys). */
export function toQuery(f: Filters, extra: Record<string, string | number | undefined> = {}): string {
  const sp = new URLSearchParams();
  for (const k of ADMIN_LEVELS) if (f[k]?.length) sp.set(k, f[k]!.join(','));
  for (const k of NUM) if (f[k] != null) sp.set(k, String(f[k]));
  for (const k of LIST) if (f[k]?.length) sp.set(k, f[k]!.join(','));
  if (f.type?.length) sp.set('type', f.type.join('|'));
  if (f.q) sp.set('q', f.q);
  if (f.near) sp.set('near', f.near);
  if (f.cross_boundary != null) sp.set('cross_boundary', f.cross_boundary ? '1' : '0');
  if (f.datasets?.length) sp.set('datasets', f.datasets.join(','));
  if (f.ids?.length) sp.set('ids', f.ids.join(','));
  if (f.polygon) sp.set('polygon', JSON.stringify(f.polygon));
  for (const k of ['loc_level', 'loc_count', 'loc_area'] as const) if (f[k]) sp.set(k, f[k]!);
  for (const [k, v] of Object.entries(extra)) if (v != null && v !== '') sp.set(k, String(v));
  const s = sp.toString();
  return s ? `?${s}` : '';
}

export function useFilters() {
  const [sp, setSp] = useSearchParams();
  const filters = useMemo(() => parseFilters(sp), [sp]);

  const update = useCallback((patch: Partial<Filters>, opts: { replace?: boolean } = {}) => {
    setSp(prev => {
      const next = { ...parseFilters(prev), ...patch };
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined || v === null || (Array.isArray(v) && !v.length) || v === '') delete (next as any)[k];
      }
      const q = new URLSearchParams(toQuery(next));
      // keep non-filter params (e.g. tab, wb)
      for (const [k, v] of prev.entries()) if (!FILTER_KEYS.includes(k)) q.set(k, v);
      return q;
    }, { replace: opts.replace ?? true });
  }, [setSp]);

  const setRegion = useCallback((r: Region) => {
    update({ state: r.state, district: r.district, block: r.block, panchayat: r.panchayat, village: r.village });
  }, [update]);

  const clearAttributeFilters = useCallback(() => {
    update({ area_min: undefined, area_max: undefined, area_class: undefined, road_max: undefined, road_min: undefined,
      survey: undefined, intervention: undefined, type: undefined, q: undefined, near: undefined,
      cross_boundary: undefined, polygon: undefined, cluster: undefined, cluster_plan: undefined,
      loc_level: undefined, loc_count: undefined, loc_area: undefined });
  }, [update]);

  /** Everything off, in ONE update: separate update() calls in one handler all start from the same URL, so only the last would stick. */
  const clearAll = useCallback(() => {
    update({ state: undefined, district: undefined, block: undefined, panchayat: undefined, village: undefined,
      area_min: undefined, area_max: undefined, area_class: undefined, road_max: undefined, road_min: undefined,
      survey: undefined, intervention: undefined, type: undefined, q: undefined, near: undefined, cross_boundary: undefined,
      polygon: undefined, cluster: undefined, cluster_plan: undefined, datasets: undefined, ids: undefined,
      loc_level: undefined, loc_count: undefined, loc_area: undefined });
  }, [update]);

  const query = useMemo(() => toQuery(filters), [filters]);
  return { filters, update, setRegion, clearAttributeFilters, clearAll, query };
}

export function activeFilterCount(f: Filters): number {
  let n = 0;
  if (f.area_min != null || f.area_max != null) n++;
  if (f.area_class?.length) n++;
  if (f.road_max != null || f.road_min != null) n++;
  if (f.survey?.length) n++;
  if (f.intervention?.length) n++;
  if (f.type?.length) n++;
  if (f.near) n++;
  if (f.polygon) n++;
  if (f.cross_boundary != null) n++;
  if (f.q) n++;
  if (f.cluster != null || f.cluster_plan != null) n++;
  if (f.loc_count || f.loc_area) n++;
  return n;
}
