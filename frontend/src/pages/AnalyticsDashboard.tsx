import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import AdminSelector from '../components/AdminSelector';
import ClusterJobPanel from '../components/ClusterJobPanel';
import CriteriaPanel from '../components/CriteriaPanel';
import Icon from '../components/Icon';
import LocationsTable from '../components/LocationsTable';
import MapView, { type BBox, type LocationPick } from '../components/MapView';
import { Skeleton } from '../components/Skeleton';
import VillageCharts from '../components/VillageCharts';
import { fromLocations } from '../lib/villageCharts';
import {
  LEVEL_INFO, criteriaParts, criteriaWords, fetchAllLocations, isLevel, locationsCsv, locationsPath, rowRegion,
  type AnalyticsStatus, type ClusterJob, type Level, type LocationRow, type LocationsResponse, type TableQuery,
} from '../lib/analytics';
import { api } from '../lib/api';
import { saveBlob } from '../lib/download';
import { ACRES_PER_HA, fmt, haToAcres } from '../lib/format';
import { toQuery, useFilters, ADMIN_LEVELS, type AdminLevel, type Filters } from '../lib/filters';
import { useAbortableApi } from '../lib/useAbortableApi';
import { useApi } from '../lib/useApi';
import type { Stats } from '../lib/types';

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => { const t = window.setTimeout(() => setV(value), ms); return () => window.clearTimeout(t); }, [value, ms]);
  return v;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const CHART_VILLAGES = 600;          // villages in the charts: the ones with most water (the server keeps answers up to about 500 KB)

const PLURAL: Record<AdminLevel, [string, string]> = {
  state: ['state', 'states'], district: ['district', 'districts'], block: ['block', 'blocks'], panchayat: ['gram panchayat', 'gram panchayats'], village: ['village', 'villages'],
};

export default function AnalyticsDashboard() {
  const { filters, update, setRegion, clearAll } = useFilters();
  const nav = useNavigate();
  const level: Level = isLevel(filters.loc_level) ? filters.loc_level : 'village';
  const hasCriteria = !!(filters.loc_count || filters.loc_area);

  // ---- the table: sorted, searched and paged by the server; a newer request cancels the older one ----
  const [searchText, setSearchText] = useState('');
  const search = useDebounced(searchText, 350);
  const [sort, setSort] = useState<{ sort: TableQuery['sort']; dir: TableQuery['dir']; limit: number }>({ sort: 'count', dir: 'desc', limit: 50 });
  const filterKey = toQuery(filters) + '|' + level + '|' + search + '|' + sort.sort + sort.dir + sort.limit;
  const [pageAt, setPageAt] = useState<{ key: string; offset: number }>({ key: '', offset: 0 });
  const offset = pageAt.key === filterKey ? pageAt.offset : 0;          // a new selection starts on the first page
  useEffect(() => { setPageAt(p => (p.key === filterKey ? p : { key: filterKey, offset: 0 })); }, [filterKey]);   // and forgets the old one
  const table: TableQuery = { level, search, ...sort, offset };
  const path = locationsPath(filters, table);
  const locs = useAbortableApi<LocationsResponse>(path, 0);
  const data = locs.data && locs.data.level === level ? locs.data : null;

  // ---- the village charts: the villages with most water of the same selection (one request, kept per data version by the server) ----
  const chartPath = level === 'village' && data?.level_available
    ? locationsPath(filters, { level, search: '', sort: 'area', dir: 'desc', limit: CHART_VILLAGES, offset: 0 }) : null;
  const chartLocs = useAbortableApi<LocationsResponse>(chartPath, 0);
  const chartRows = useMemo(() => fromLocations(chartPath && chartLocs.data?.level === 'village' ? chartLocs.data.rows : []), [chartPath, chartLocs.data]);

  // ---- the two top-line figures come from the statistics the Map page shows (kept per data version): they do not
  //      depend on the aggregation level (a pond without a village still counts), and the two screens agree ----
  const statsPath = '/water-bodies/stats' + toQuery({ ...filters, loc_level: undefined, loc_count: undefined, loc_area: undefined });
  const base = useAbortableApi<Stats>(statsPath, 0);

  // ---- the summary behind the fast path: rebuilt in the background when it is out of date ----
  const status = useApi<AnalyticsStatus>('/analytics/status');
  const rebuilding = useRef(false);                  // asked once per visit (the server also waits ten minutes after a failure)
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    const st = status.data;
    if (!st || st.summary.fresh || rebuilding.current) return;
    rebuilding.current = true;
    setRefreshing(true);
    api('/analytics/refresh?if_stale=1', { method: 'POST' }).catch(() => undefined).finally(() => { setRefreshing(false); status.reload(); });
  }, [status.data]);   // eslint-disable-line react-hooks/exhaustive-deps
  const panchayatsLoaded = status.data ? status.data.panchayats_loaded : null;

  // ---- map and table stay together ----
  const [selected, setSelected] = useState<{ id: number; name: string; level: string; count: number; acres: number; row?: LocationRow } | null>(null);
  const [fitTo, setFitTo] = useState<{ bbox: BBox; key: number } | null>(null);
  const zoom = useCallback((bbox: BBox | null) => { if (bbox) setFitTo({ bbox, key: Date.now() }); }, []);
  const selectRow = (r: LocationRow) => {
    setSelected(s => (s?.id === r.id ? null : { id: r.id, name: r.name, level: r.level, count: r.water_bodies, acres: r.area_acres, row: r }));
    if (r.bbox && selected?.id !== r.id) zoom(r.bbox);
  };
  const pick = (p: LocationPick) => {
    const row = data?.rows.find(r => r.id === p.id);
    setSelected({ id: p.id, name: p.name, level: p.level, count: p.count, acres: p.acres, row });
  };
  useEffect(() => { setSelected(null); }, [level]);
  const openedWith = useRef(ADMIN_LEVELS.slice().reverse().map(l => filters[l]).find(ids => ids?.length) ?? []);
  useEffect(() => {
    const ids = openedWith.current;
    if (!ids.length) return;
    let live = true;
    Promise.all(ids.slice(0, 20).map(id => api<{ bbox: BBox | null }>(`/admin-units/${id}`).catch(() => null))).then(us => {
      const boxes = us.map(u => u?.bbox).filter((b): b is BBox => !!b);
      if (!live || !boxes.length) return;
      zoom([Math.min(...boxes.map(b => b[0])), Math.min(...boxes.map(b => b[1])), Math.max(...boxes.map(b => b[2])), Math.max(...boxes.map(b => b[3]))]);
    });
    return () => { live = false; };
  }, [zoom]);

  // ---- clusters made here, drawn on the map ----
  const [job, setJob] = useState<ClusterJob | null>(null);
  const [planId, setPlanId] = useState<number | null>(null);
  const plan = useApi<{ geojson: GeoJSON.FeatureCollection; bbox: BBox | null; clusters: { id: number }[] }>(planId ? `/cluster-plans/${planId}` : null);
  useEffect(() => { if (plan.data?.bbox) zoom(plan.data.bbox); }, [plan.data?.bbox?.join(',')]);   // eslint-disable-line react-hooks/exhaustive-deps
  const showPlan = useCallback((id: number | null) => setPlanId(id), []);
  const clusterCard = useRef<HTMLElement>(null);
  const [clustersOpen, setClustersOpen] = useState(false);          // cluster generation stays folded until it is wanted
  useEffect(() => { if (job) setClustersOpen(true); }, [job]);       // ... and opens by itself once a job exists
  const [filtersOpen, setFiltersOpen] = useState(() => !window.matchMedia('(max-width: 900px)').matches);   // folded on a phone

  // ---- export every matching location as one CSV ----
  const [exporting, setExporting] = useState<{ done: number; total: number } | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportNote, setExportNote] = useState<string | null>(null);
  const exportCsv = async () => {
    setExporting({ done: 0, total: data?.total ?? 0 }); setExportError(null); setExportNote(null);
    try {
      const { rows, total, truncated } = await fetchAllLocations(filters, { level, search, sort: sort.sort, dir: sort.dir }, (done, total) => setExporting({ done, total }));
      if (truncated) setExportNote(`The file holds the first ${fmt(rows.length)} of ${fmt(total)} locations. Choose a state or a district (or add a criterion) to export the rest.`);
      saveBlob(new Blob([locationsCsv(rows)], { type: 'text/csv;charset=utf-8' }), `jaljeevika_${LEVEL_INFO[level].many.replace(/\W+/g, '_')}_${new Date().toISOString().slice(0, 10)}.csv`);
    } catch (e: any) { setExportError(e?.message ?? String(e)); } finally { setExporting(null); }
  };

  // ---- what the filters say ----
  const anyFilter = !!(filters.state?.length || filters.district?.length || filters.block?.length || filters.panchayat?.length || filters.village?.length
    || hasCriteria || filters.area_min != null || filters.survey?.length || filters.road_max != null || filters.loc_level);
  const reset = () => { clearAll(); setSearchText(''); setSelected(null); };

  // ---- KPI figures ----
  const t = data?.totals, sc = data?.scope;
  const topWb = base.data ? base.data.total : sc?.water_bodies ?? null;
  const topAcres = base.data ? haToAcres(base.data.region_area_ha ?? base.data.total_area_ha) : sc?.area_acres ?? null;
  const deepest = ADMIN_LEVELS.slice().reverse().find(l => filters[l]?.length);
  const selectedText = deepest ? `${filters[deepest]!.length} ${PLURAL[deepest][filters[deepest]!.length === 1 ? 0 : 1]}` : 'All places';
  const hasRegion = !!deepest;
  const defaultName = `Clusters · ${hasCriteria ? criteriaWords(filters) : 'chosen places'} · ${new Date().toISOString().slice(0, 10)}`;
  const clustersMade = job && (job.status === 'completed' || job.cluster_count > 0) ? job.cluster_count : null;
  const loadingKpi = !data && locs.loading;

  const openMap = (r: LocationRow) => {
    const keep: Filters = { ...filters, state: undefined, district: undefined, block: undefined, panchayat: undefined, village: undefined,
      loc_level: undefined, loc_count: undefined, loc_area: undefined, ...rowRegion(r) };
    nav('/' + toQuery(keep));
  };
  const filterTo = (r: Pick<LocationRow, 'id' | 'level' | 'state_id' | 'district_id' | 'block_id'>) => { setRegion(rowRegion(r)); };

  const tileQuery = useMemo(() => toQuery(filters), [filters]);
  const locQuery = useMemo(() => toQuery(filters, { loc_level: level }), [filters, level]);
  const sel = selected?.row;
  const goToClusters = () => { setClustersOpen(true); window.setTimeout(() => clusterCard.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50); };
  const noun = LEVEL_INFO[level];
  const place = deepest ? `in ${selectedText}` : 'in all loaded states';
  const parts = criteriaParts(filters);

  return (
    <div className="an-page">
      <header className="an-head">
        <div>
          <h1>Dashboard</h1>
          <p className="muted">Find the villages, blocks or districts with the water bodies you need, then plan work on them.</p>
        </div>
        <div className="an-head-acts">
          {status.data && !status.data.summary.fresh && (refreshing
            ? <span className="badge info" title="The pre-aggregated counts are being rebuilt after a data change; answers are counted live meanwhile (slower, never wrong)">Refreshing counts…</span>
            : <span className="badge warn" title="The pre-aggregated counts are out of date after a data change, so answers are counted from the water bodies (slower, never wrong). An administrator can rebuild them under Admin → GIS settings.">Counting live</span>)}
          <button type="button" onClick={goToClusters}><Icon name="clusters" size={16} /> Make clusters</button>
        </div>
      </header>

      <section className={'an-filterbar' + (filtersOpen ? '' : ' is-folded')} aria-label="Filters">
        <button type="button" className="an-fb-toggle" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(o => !o)}>
          <b>Filters</b>
          <span className="small muted">{anyFilter ? `${deepest ? selectedText : 'All places'}${parts ? ` · ${noun.many} with ${parts}` : ''}` : 'none set'}</span>
          <span aria-hidden="true" className="an-chev">{filtersOpen ? '▴' : '▾'}</span>
        </button>
        <div className="an-fb-body">
          <div className="an-fb-row">
            <span className="an-fb-label">1 · Where</span>
            <AdminSelector layout="bar" value={filters} onChange={setRegion} onZoom={b => zoom(b as BBox | null)} alwaysShowPanchayat />
          </div>
          <div className="an-fb-row">
            <span className="an-fb-label">2 · What</span>
            <CriteriaPanel filters={filters} level={level} panchayatsLoaded={panchayatsLoaded}
                           onApply={patch => update(patch)} canReset={anyFilter} onReset={reset} />
          </div>
        </div>
      </section>

      <p className="an-headline" aria-live="polite">
        {!data ? (locs.error ? '' : <Skeleton w="60%" h={18} />) : !data.level_available ? (
          <><b>No {noun.one} boundaries are loaded yet</b>, so there is nothing to list at this level. Choose another level in the box above.</>
        ) : !hasCriteria ? (
          <><b>{fmt(data.scope.locations)}</b> {data.scope.locations === 1 ? noun.one : noun.many} hold water bodies {place}.
            Add a number above to find the ones that hold enough.</>
        ) : t && t.locations > 0 ? (
          <><b>{fmt(t.locations)}</b> of {fmt(sc?.locations)} {noun.many} have {parts} {place}.
            Together they hold <b>{fmt(t.water_bodies)}</b> water bodies ({fmt(t.area_acres, 0)} acres).</>
        ) : (
          <><b>No {noun.one} has {parts}</b> {place}. Try a smaller number, or show {level === 'village' ? 'blocks or districts' : 'a smaller level'}.</>
        )}
      </p>

      <section className="an-kpis" aria-label="Key figures" aria-busy={loadingKpi}>
        <div className="an-kpi">
          <span className="k">Water bodies</span>
          <b className="v">{topWb != null ? fmt(topWb) : <Skeleton w={80} h={22} />}</b>
          <span className="s">{hasRegion ? 'in the chosen places' : 'in all loaded states'}</span>
        </div>
        <div className="an-kpi">
          <span className="k">Mapped area</span>
          <b className="v">{topAcres != null ? <>{fmt(topAcres, 0)} <small>acres</small></> : <Skeleton w={100} h={22} />}</b>
          <span className="s">{topAcres != null ? `${fmt(topAcres / ACRES_PER_HA, 0)} hectares` : ' '}</span>
        </div>
        <div className="an-kpi">
          <span className="k">Chosen places</span>
          <b className="v">{selectedText}</b>
          <span className="s">{sc ? `${fmt(sc.locations)} ${sc.locations === 1 ? noun.one : noun.many} with water` : ' '}</span>
        </div>
        <div className="an-kpi an-kpi-hot">
          <span className="k">Eligible {noun.many}</span>
          <b className="v">{t ? fmt(t.locations) : <Skeleton w={60} h={22} />}</b>
          <span className="s">{t ? (level === 'village' || level === 'panchayat' ? `${fmt(t.water_bodies)} water bodies` : `${fmt(t.villages)} villages inside`) : ' '}</span>
        </div>
        <div className="an-kpi">
          <span className="k">Clusters made</span>
          <b className="v">{clustersMade == null ? '—' : fmt(clustersMade)}</b>
          <span className="s">{job ? (job.status === 'running' ? `planning… ${job.progress.percent}%` : `${fmt(job.clustered)} water bodies`) : 'none yet'}</span>
        </div>
      </section>

      <div className="an-main">
        <section className="an-card an-mapcard" aria-label="Map">
          <div className="an-card-hd">
            <b>Map</b>
            <span className="small muted">{hasCriteria ? `Green: ${noun.many} that qualify.` : 'Set a number above to colour the places that qualify.'}</span>
            {planId && plan.data && <span className="badge good">{plan.data.clusters.length} clusters</span>}
          </div>
          <div className="an-map">
            <MapView tileQuery={tileQuery} fitTo={fitTo} onOpenDetails={id => nav(`/waterbodies/${id}`)}
                     locations={{ query: locQuery, level, selectedId: selected?.id ?? null }} onLocationPick={pick}
                     overlay={planId ? plan.data?.geojson ?? null : null} />
          </div>
          {selected && (
            <div className="an-selected" role="status">
              <b>{selected.name}</b> <span className="muted">· {LEVEL_INFO[(selected.level as Level)]?.one ?? selected.level}</span>
              <span><b>{fmt(selected.count)}</b> water bodies</span>
              <span><b>{fmt(selected.acres, selected.acres >= 100 ? 0 : 1)}</b> acres <span className="muted">({fmt(selected.acres / ACRES_PER_HA, 1)} ha)</span></span>
              <span className="an-selected-acts">
                {sel?.bbox && <button type="button" className="small" onClick={() => zoom(sel.bbox)}>Zoom</button>}
                {sel && <button type="button" className="small" onClick={() => filterTo(sel)}>Filter to this</button>}
                {sel && <button type="button" className="small" onClick={() => openMap(sel)}>Open in Map Explorer</button>}
                <button type="button" className="small ghost" onClick={() => setSelected(null)} aria-label="Clear selection">×</button>
              </span>
            </div>
          )}
        </section>

        <section className="an-card" aria-label="Results">
          <div className="an-card-hd">
            <b>{hasCriteria ? cap(noun.many) + ' that qualify' : `All ${noun.many} with water bodies`}</b>
            {data && <span className="badge gray">{fmt(data.total)} {data.total === 1 ? 'row' : 'rows'}</span>}
          </div>
          {exportError && <div className="notice error an-state" role="alert">{exportError}</div>}
          {exportNote && <div className="notice an-state" role="status">{exportNote}</div>}
          <LocationsTable data={data} loading={locs.loading} error={locs.error} level={level} table={table}
                          onTable={p => {
                            // a new sort or page size changes the key, which puts the table back on its first page by itself
                            const { offset: o, ...rest } = p;
                            if (Object.keys(rest).length) setSort(s => ({ ...s, ...rest } as typeof s));
                            else if (o !== undefined) setPageAt({ key: filterKey, offset: o });
                          }}
                          search={searchText} onSearch={setSearchText}
                          selectedId={selected?.id ?? null} onSelect={selectRow} oneState={filters.state?.length === 1}
                          hasCriteria={hasCriteria} onRetry={locs.reload} onExport={exportCsv} exporting={exporting} />
        </section>

        <section className="an-card an-fold" aria-label="Cluster generation" ref={clusterCard}>
          <button type="button" className="an-fold-hd" aria-expanded={clustersOpen} aria-controls="an-clusters" onClick={() => setClustersOpen(o => !o)}>
            <b>Make clusters from these results</b>
            <span className="small muted">Group the water bodies into trips a team can cover.</span>
            <span aria-hidden="true" className="an-chev">{clustersOpen ? '▴' : '▾'}</span>
          </button>
          <div className="an-card-bd" id="an-clusters" hidden={!clustersOpen}>
            <ClusterJobPanel filters={filters} level={level} eligibleLocations={t?.locations ?? null} eligibleWaterBodies={hasCriteria ? t?.water_bodies ?? null : sc?.water_bodies ?? null}
                             hasCriteria={hasCriteria} onJob={setJob} onShowPlan={showPlan} defaultName={defaultName} />
          </div>
        </section>
      </div>

      {level === 'village' && data?.level_available && (
        <VillageCharts rows={chartRows} totalVillages={chartLocs.data?.total ?? null} loading={chartLocs.loading}
                       totals={t ? { ponds: t.water_bodies, acres: t.area_acres } : undefined}
                       title={hasCriteria ? 'Water in the villages that qualify' : 'Water by village'} />
      )}
    </div>
  );
}
