import { useEffect, useMemo, useRef, useState } from 'react';
import { SkeletonKpis, SkeletonLines, SkeletonPage, SkeletonTable } from '../components/Skeleton';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import AdminSelector from '../components/AdminSelector';
import CompareRules, { type RunSummary } from '../components/CompareRules';
import ClusterCharts from '../components/ClusterCharts';
import VillageCharts from '../components/VillageCharts';
import ViewSwitch, { useResultView } from '../components/ViewSwitch';
import GroupingRules from '../components/GroupingRules';
import MapView, { type BBox } from '../components/MapView';
import { api } from '../lib/api';
import { useFilters } from '../lib/filters';
import { acresToHa, fmt, fmtAcres, fmtDate, fmtDist, haToAcres, label } from '../lib/format';
import { googleLegs, safeName, saveText, toGpx, toKml, type Stop } from '../lib/route';
import { downloadWrapped } from '../lib/download';
import type { User } from '../lib/types';
import { useApi } from '../lib/useApi';
import { byVillage, mainVillage, NO_VILLAGE, teamMessage, villageList, villageText } from '../lib/clusterVillages';
import { fromPlanVillages, type PlanVillage, type VillageRow as ChartVillage } from '../lib/villageCharts';
import PlanFileView, { parsePlanFile, type PlanPackage } from './PlanFileView';
import { inTurns, mergePreviews, partQuery, sumSummaries, type Part, type Parts } from '../lib/planParts';

/**
 * Cluster Planning: group nearby candidate water bodies into work clusters
 * (one team, one trip), save them as a plan, then assign clusters to field workers.
 * The grouping rules are explicit and listed with every plan.
 */

interface Rules { radius_m: number; min_size: number; max_size: number | null; max_span_m: number | null; within: string; attach_m: number | null }
export interface ClusterRow {
  id?: number; seq: number; name: string; status?: string; wb_count: number; total_area_ha: number | null;
  span_m: number | null; route_m: number | null; avg_road_dist_m: number | null; villages: number | null;
  /** its villages, the one with most of its water bodies first */
  village_names?: string[] | null;
  district: string | null; block: string | null; bbox?: BBox;
  assigned_user_id?: number | null; assigned_to?: string | null; due_date?: string | null; note?: string | null;
  present?: number; surveyed?: number; intervention?: number;
}
export interface Loose { id: number; lon: number; lat: number; area_ha: number | null; road_dist_m: number | null;
  village: string | null; block: string | null; why: 'few' | 'limit' }
export interface Preview {
  input_count: number; clustered: number; unclustered: number; cluster_count: number; clustered_area_ha: number;
  unclustered_few: number; unclustered_limit: number; unclustered_items: Loose[]; route_m: number;
  criteria: string[]; clusters: ClusterRow[]; geojson: GeoJSON.FeatureCollection;
  /** the villages with most water (village charts) and how many villages there are in all */
  villages?: ChartVillage[]; villages_total?: number;
}
interface PlanSummary {
  id: number; name: string; status: string; created_at: string; created_by: string | null; cluster_count: number;
  wb_count: number; total_area_ha: number; assigned: number; completed: number; input_count: number;
}
interface Plan {
  id: number; name: string; status: string; note: string | null; filters: Record<string, string>; params: Rules;
  input_count: number; created_at: string; created_by_name: string | null; criteria: string[]; bbox: BBox | null;
  clusters: ClusterRow[]; geojson: GeoJSON.FeatureCollection;
}

const DEFAULT_RULES: Rules = { radius_m: 1000, min_size: 3, max_size: 25, max_span_m: null, within: 'block', attach_m: null };
const WITHIN_OPTIONS = [
  { value: 'block', label: 'Block (recommended: one block team per cluster)' },
  { value: 'village', label: 'Village (each cluster named after its village)' },
  { value: 'panchayat', label: 'Panchayat' }, { value: 'district', label: 'District' },
  { value: 'none', label: 'No boundary rule' },
];
const STATUSES = ['proposed', 'approved', 'assigned', 'in_progress', 'completed', 'dropped'];
const STATUS_LABEL: Record<string, string> = {
  proposed: 'Proposed', approved: 'Approved', assigned: 'Assigned', in_progress: 'In progress', completed: 'Completed',
  dropped: 'Dropped', draft: 'Draft', archived: 'Archived',
};
const statusBadge = (s?: string) => s === 'completed' ? 'good' : s === 'in_progress' ? 'plum' : s === 'assigned' ? 'info'
  : s === 'approved' ? 'good' : s === 'dropped' ? 'gray' : 'warn';

function rulesQuery(r: Rules) {
  const sp = new URLSearchParams({ radius_m: String(r.radius_m), min_size: String(r.min_size), within: r.within });
  sp.set('max_size', r.max_size ? String(r.max_size) : 'none');     // "no limit" is said, not left out (25 then)
  if (r.max_span_m) sp.set('max_span_m', String(r.max_span_m));
  if (r.attach_m) sp.set('attach_m', String(r.attach_m));
  return sp.toString();
}
function rulesText(r: Rules) {
  const parts = [`neighbours within ${fmtDist(r.radius_m)}`, `at least ${r.min_size} per cluster`];
  if (r.max_size) parts.push(`at most ${r.max_size}`);
  if (r.max_span_m) parts.push(`max width ${fmtDist(r.max_span_m)}`);
  parts.push(r.within === 'none' ? 'may cross admin boundaries' : `within one ${r.within}`);
  if (r.attach_m) parts.push(`left-overs join a cluster within ${fmtDist(r.attach_m)}`);
  return parts.join(' · ');
}
// plan files arrive inside JSON and are saved here (lib/download.ts: why)
const download = downloadWrapped;
const pad = (b: BBox): BBox => (b[0] === b[2] ? [b[0] - .01, b[1] - .01, b[2] + .01, b[3] + .01] : b);

// ---- villages: what each cluster covers, and finding clusters by village ----
const joinBoxes = (boxes: BBox[]): BBox | null => (boxes.length ? boxes.reduce((a, b) =>
  [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]) : null);

/** Search box over the villages of the clusters listed: it suggests only villages these clusters have. */
function VillageSearch({ id, rows, value, onChange, found, onShow }: {
  id: string; rows: ClusterRow[]; value: string; onChange: (v: string) => void; found: number; onShow: () => void;
}) {
  const names = useMemo(() => villageList(rows), [rows]);
  if (!names.length) return null;
  const q = value.trim();
  return (
    <div className="village-search">
      <label className="field" htmlFor={id}>Find clusters by village</label>
      <div className="row" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
        <input id={id} type="search" list={`${id}-list`} value={value} autoComplete="off"
               placeholder={`Village name (${fmt(names.length)} villages in these clusters)`} onChange={e => onChange(e.target.value)} />
        <datalist id={`${id}-list`}>
          {names.map(([v, n]) => <option key={v} value={v}>{n === 1 ? '1 cluster' : `${fmt(n)} clusters`}</option>)}
        </datalist>
        {q && (
          <span className="small auto" role="status">
            {found ? <><b>{fmt(found)}</b> {found === 1 ? 'cluster' : 'clusters'}</> : <span className="muted">No cluster in a village named “{q}”</span>}
            {found > 0 && <> · <button className="small auto" onClick={onShow}>Show on map</button></>}
            {' '}<button className="small ghost auto" onClick={() => onChange('')}>Clear</button>
          </span>
        )}
      </div>
    </div>
  );
}

// the area boxes are in acres; filters (shared with the map) keep hectares
const acresText = (ha: number) => String(+haToAcres(ha).toFixed(2));
const haFromAcres = (text: string) => +acresToHa(Number(text)).toFixed(4);

export default function ClusterPlanning() {
  const [sp] = useSearchParams();
  const planId = sp.get('plan');
  const [file, setFile] = useState<{ pkg: PlanPackage; name: string } | null>(null);
  useEffect(() => { setFile(null); }, [planId]);   // e.g. after "Import into app" opens the new plan
  if (file) return <PlanFileView pkg={file.pkg} fileName={file.name} onClose={() => setFile(null)} />;
  return planId ? <PlanView id={Number(planId)} /> : <Builder onOpenFile={(pkg, name) => setFile({ pkg, name })} />;
}

/** "Open plan file…": reads a .jjplan.geojson in the browser (nothing is uploaded). */
function OpenPlanFile({ onOpen }: { onOpen: (pkg: PlanPackage, name: string) => void }) {
  const [err, setErr] = useState<string | null>(null);
  return (
    <label className="btn auto" style={{ cursor: 'pointer' }} title={err ?? 'Open a plan file exported from a saved plan'}>
      Open plan file…
      <input type="file" accept=".geojson,.json,application/geo+json,application/json" style={{ display: 'none' }}
             onChange={async e => {
               const f = e.target.files?.[0]; e.target.value = '';
               if (!f) return;
               try { onOpen(parsePlanFile(await f.text()), f.name); setErr(null); }
               catch (x: any) { setErr(x.message); alert(x.message); }
             }} />
    </label>
  );
}

// ---------------------------------------------------------------------------
// 1. Build a plan: filters + grouping rules -> preview -> save
// ---------------------------------------------------------------------------
function Builder({ onOpenFile }: { onOpenFile: (pkg: PlanPackage, name: string) => void }) {
  const { filters, update, setRegion, query } = useFilters();
  const nav = useNavigate();
  const [minA, setMinA] = useState(filters.area_min != null ? acresText(filters.area_min) : '2.5');
  const [maxA, setMaxA] = useState(filters.area_max != null ? acresText(filters.area_max) : '');
  const [road, setRoad] = useState(filters.road_max?.toString() ?? '');
  const [notSurveyed, setNotSurveyed] = useState(filters.survey ? filters.survey.includes('not_surveyed') : false);
  const [rules, setRules] = useState<Rules>(DEFAULT_RULES);
  const [run, setRun] = useState<{ q: string; rules: Rules } | null>(null);
  const [data, setData] = useState<Preview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fitTo, setFitTo] = useState<{ bbox: BBox; key: number } | null>(null);
  const [hl, setHl] = useState<number | null>(null);
  const [village, setVillage] = useState('');
  const [view, setView] = useResultView();
  const [progress, setProgress] = useState<string | null>(null);
  // a selection larger than one run is planned district by district (lib/planParts.ts): its parts
  const [chunked, setChunked] = useState<Parts | null>(null);
  const saving = useRef<{ key: string; plans: Map<string, number>; done: Set<string> } | null>(null);
  const plans = useApi<PlanSummary[]>('/cluster-plans');

  const applyFilters = () => update({
    area_min: minA ? haFromAcres(minA) : undefined,
    area_max: maxA ? haFromAcres(maxA) : undefined,
    road_max: road ? Number(road) : undefined,
    survey: notSurveyed ? ['not_surveyed'] : undefined,
  });
  // keep the inputs in step with the URL (e.g. arriving from a link)
  useEffect(() => {
    setMinA(filters.area_min != null ? acresText(filters.area_min) : ''); setMaxA(filters.area_max != null ? acresText(filters.area_max) : '');
    setRoad(filters.road_max?.toString() ?? '');
    setNotSurveyed(!!filters.survey?.includes('not_surveyed'));
  }, [filters.area_min, filters.area_max, filters.road_max, filters.survey]);

  const fullQuery = (q: string, r: Rules) => `${q}${q ? '&' : '?'}${rulesQuery(r)}`;
  const areaBad = minA !== '' && maxA !== '' && Number(maxA) < Number(minA);
  const preview = () => { if (areaBad) return; applyFilters(); setRun({ q: '', rules }); };
  // run once the URL filters are applied
  useEffect(() => {
    if (!run) return;
    setBusy(true); setErr(null); setProgress(null);
    let stale = false;
    (async (): Promise<Preview> => {
      const pl = await api<Parts>(`/cluster-plans/parts${query}`);
      if (pl.total <= pl.limit) {
        setChunked(null);
        return api<Preview>(`/cluster-plans/preview${fullQuery(query, run.rules)}`);
      }
      const todo = pl.parts.filter(x => !x.too_big);
      let done = 0;
      if (!stale) setProgress(`Planning ${fmt(pl.total)} water bodies district by district: 0 of ${todo.length} parts`);
      const got = await inTurns(todo, 3, async x => {
        const r = await api<Preview>(`/cluster-plans/preview${fullQuery(partQuery(query, x), run.rules)}`);
        done += 1;
        if (!stale) setProgress(`Planning ${fmt(pl.total)} water bodies district by district: ${done} of ${todo.length} parts`
          + ` (${x.district ?? ''}${x.block ? ` · ${x.block}` : ''})`);
        return r;
      });
      setChunked(pl);
      return mergePreviews(got);
    })()
      .then(d => { if (stale) return; setData(d); setHl(null);
        const pts = d.geojson.features.filter(f => f.properties?.kind === 'hull');
        if (pts.length) {
          let b: BBox = [180, 90, -180, -90];
          for (const f of pts) for (const ring of (f.geometry as GeoJSON.Polygon).coordinates) for (const [x, y] of ring)
            b = [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)];
          setFitTo({ bbox: b, key: Date.now() });
        } })
      .catch(e => { if (!stale) { setErr(e.message); setData(null); } })
      .finally(() => { if (!stale) { setBusy(false); setProgress(null); } });
    return () => { stale = true; };
  }, [run, query]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    const name = prompt('Name for this cluster plan', `Plan ${new Date().toLocaleDateString('en-IN')}`);
    if (!name) return;
    setBusy(true); setErr(null);
    const r0 = run?.rules ?? rules;
    try {
      if (!chunked) {
        const r = await api<{ id: number }>(`/cluster-plans${fullQuery(query, r0)}`, { method: 'POST', json: { name } });
        nav(`/clusters?plan=${r.id}`);
        return;
      }
      // one plan per state, made from its first part; the other parts are added to it. Pressing Save again after
      // an interruption goes on where it stopped (a part already added is not added twice).
      const key = `${query}|${JSON.stringify(r0)}`;
      if (saving.current?.key !== key) saving.current = { key, plans: new Map(), done: new Set() };
      const st = saving.current;
      const todo = chunked.parts.filter(x => !x.too_big);
      const byState = new Map<string, Part[]>();
      for (const x of todo) { const k = String(x.state_id); byState.set(k, [...(byState.get(k) ?? []), x]); }
      const whole = Object.fromEntries(new URLSearchParams(query.replace(/^\?/, '')));
      let n = 0;
      for (const [k, ps] of byState) {
        const nm = byState.size > 1 ? `${name} — ${ps[0].state ?? 'state'}` : name;
        for (const x of ps) {
          n += 1;
          const pk = `${x.district_id}:${x.block_id ?? ''}`;
          if (st.done.has(pk)) continue;
          setProgress(`Saving the plan: part ${n} of ${todo.length} (${x.district ?? ''}${x.block ? ` · ${x.block}` : ''})`);
          const q = fullQuery(partQuery(query, x), r0);
          const pid = st.plans.get(k);
          if (pid == null) {
            const made = await api<{ id: number }>(`/cluster-plans${q}`, { method: 'POST', json: { name: nm, part: true, filters: whole } });
            st.plans.set(k, made.id);
          } else {
            for (let attempt = 1; ; attempt++) {          // safe to repeat: the server adds a part once
              try { await api(`/cluster-plans/${pid}/parts${q}`, { method: 'POST', json: {} }); break; }
              catch (e) { if (attempt >= 3) throw e; await new Promise(res => setTimeout(res, 2000 * attempt)); }
            }
          }
          st.done.add(pk);
        }
      }
      const ids = [...st.plans.values()];
      saving.current = null;
      nav(ids.length === 1 ? `/clusters?plan=${ids[0]}` : '/clusters');
      if (ids.length > 1) plans.reload();
    } catch (e: any) {
      setErr(chunked ? `${e.message} — press "Save as plan…" again to go on where it stopped.` : e.message);
    } finally { setBusy(false); setProgress(null); }
  };

  const d = data;
  const hullBox = (c: ClusterRow): BBox | null => {
    const f = d?.geojson.features.find(x => x.properties?.kind === 'hull' && x.properties?.seq === c.seq);
    if (!f) return null;
    let b: BBox = [180, 90, -180, -90];
    for (const ring of (f.geometry as GeoJSON.Polygon).coordinates) for (const [x, y] of ring)
      b = [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)];
    return b;
  };
  const zoomTo = (c: ClusterRow) => {
    setHl(c.seq);
    const b = hullBox(c);
    if (b) setFitTo({ bbox: b, key: Date.now() });
  };
  const shown = useMemo(() => byVillage(d?.clusters ?? [], village), [d, village]);
  const showVillage = () => {
    if (shown.length === 1) { zoomTo(shown[0]); return; }
    const b = joinBoxes(shown.map(hullBox).filter((x): x is BBox => !!x));
    if (b) setFitTo({ bbox: b, key: Date.now() });
  };

  return (
    <div className="page">
      <div className="page-title"><h1>Cluster Planning</h1><span className="spacer" />
        <OpenPlanFile onOpen={onOpenFile} /></div>
      <p className="hint" style={{ marginTop: -6 }}>Group nearby water bodies into clusters one team can cover in a trip. Choose the water bodies, set the rules,
        preview, then save the plan and assign clusters.</p>

      <div className="grid2">
        <div className="card">
          <div className="hd"><h2>1. Which water bodies</h2></div>
          <div className="bd">
            <AdminSelector value={filters} onChange={setRegion} onZoom={b => b && setFitTo({ bbox: b as BBox, key: Date.now() })} />
            <div className="row">
              <div><label className="field" htmlFor="p-min">Minimum area (acres)</label>
                <input id="p-min" type="number" min={0} step="0.1" value={minA} placeholder="any" onChange={e => setMinA(e.target.value)} /></div>
              <div><label className="field" htmlFor="p-max">Maximum area (acres)</label>
                <input id="p-max" type="number" min={0} step="0.1" value={maxA} placeholder="any" aria-invalid={areaBad}
                       onChange={e => setMaxA(e.target.value)} /></div>
            </div>
            {areaBad && <p className="hint err">Maximum area must be at least the minimum area.</p>}
            <div className="row">
              <div><label className="field" htmlFor="p-road">Road distance at most (m)</label>
                <input id="p-road" type="number" min={0} value={road} placeholder="any" onChange={e => setRoad(e.target.value)} /></div>
            </div>
            <label className="check" style={{ marginTop: 8 }}>
              <input type="checkbox" checked={notSurveyed} onChange={e => setNotSurveyed(e.target.checked)} /> Not yet surveyed
            </label>
            <p className="hint">Filters you set on the map also apply. Large areas are planned district by district.</p>
          </div>
        </div>

        <div className="card">
          <div className="hd"><h2>2. How to group them</h2></div>
          <div className="bd">
            <GroupingRules id="r" value={rules} onChange={setRules} withinOptions={WITHIN_OPTIONS} />
            <div className="row" style={{ marginTop: 6 }}>
              <button className="primary auto" onClick={preview} disabled={busy || areaBad || (rules.max_size != null && rules.max_size < rules.min_size)}>{busy ? <><span className="spin" aria-hidden="true" style={{ borderTopColor: '#fff' }} /> Working…</> : 'Preview clusters'}</button>
              <button className="auto" onClick={save} disabled={busy || !d?.cluster_count}>Save as plan…</button>
            </div>
          </div>
        </div>
      </div>

      {err && <p className="notice error" style={{ marginTop: 12 }}>{err}</p>}
      {progress && <p className="notice info" role="status" style={{ marginTop: 12 }}><span className="spin" aria-hidden="true" /> {progress}</p>}

      {busy && !d && (
        <div className="card" style={{ marginTop: 16 }}><div className="bd"><SkeletonKpis n={5} /></div></div>
      )}
      {d && (
        <div className={'card' + (busy ? ' loading-dim' : '')} style={{ marginTop: 16 }}>
          <div className="bd">
            <div className="kpis">
              <div className="kpi hero"><div className="k">Clusters</div><div className="v">{fmt(d.cluster_count)}</div>
                <div className="s">{rulesText(run?.rules ?? rules)}</div></div>
              <div className="kpi"><div className="k">Water bodies in clusters</div><div className="v">{fmt(d.clustered)}</div>
                <div className="s">of {fmt(d.input_count)} matching</div></div>
              <div className="kpi"><div className="k">Not in any cluster</div><div className="v">{fmt(d.unclustered)}</div>
                <div className="s">{d.unclustered_limit ? `${fmt(d.unclustered_few)} too few neighbours · ${fmt(d.unclustered_limit)} cut off by the limits`
                  : 'too few neighbours'}</div></div>
              <div className="kpi"><div className="k">Area in clusters</div><div className="v">{fmtAcres(d.clustered_area_ha)}</div></div>
              <div className="kpi"><div className="k">Visit routes</div><div className="v">{fmtDist(d.route_m)}</div>
                <div className="s">{d.cluster_count ? `${fmtDist(d.route_m / d.cluster_count)} per cluster, straight line` : ''}</div></div>
            </div>
            {!!d.criteria.length && <p className="hint">Filters: {d.criteria.join(' · ')}</p>}
            {chunked && (
              <p className="hint">
                Planned in {fmt(chunked.parts.filter(x => !x.too_big).length)} parts, district by district.
                {(run?.rules ?? rules).within === 'none' && ' Without a boundary rule, clusters stop at district borders.'}
                {chunked.outside > 0 && ` ${fmt(chunked.outside)} water bodies are outside every mapped district and were not planned.`}
                {chunked.parts.some(x => x.too_big) && ` Blocks with more than ${fmt(chunked.limit)} matching water bodies were skipped. `
                  + 'Add a filter such as area or road distance to include them.'}
              </p>
            )}
            <div style={{ marginTop: 12 }}>
              <CompareRules key={query} value={run?.rules ?? rules} disabled={busy}
                run={list => Promise.all(list.map(v => chunked
                  ? inTurns(chunked.parts.filter(x => !x.too_big), 3, x => api<RunSummary>(`/cluster-plans/preview${fullQuery(partQuery(query, x), v)}&summary=1`)).then(sumSummaries)
                  : api<RunSummary>(`/cluster-plans/preview${fullQuery(query, v)}&summary=1`)))}
                onUse={v => { setRules(v); setRun({ q: '', rules: v }); }} />
            </div>
          </div>
        </div>
      )}

      <div className="card" style={{ marginTop: 16, height: 480, position: 'relative', overflow: 'hidden' }}>
        <MapView tileQuery={query} fitTo={fitTo} overlay={d?.geojson ?? null} overlayHighlight={hl}
                 onOverlayClick={seq => { const c = d?.clusters.find(x => x.seq === seq); if (c) zoomTo(c); }}
                 onOpenDetails={id => nav(`/waterbodies/${id}`)} />
      </div>

      {d && d.clusters.length > 0 && <ViewSwitch view={view} onChange={setView} />}
      {d && d.clusters.length > 0 && (
        <VillageSearch id="pv-village" rows={d.clusters} value={village} onChange={setVillage} found={shown.length} onShow={showVillage} />
      )}
      {d && d.clusters.length > 0 && view === 'graphs' && (
        <ClusterCharts clusters={shown} inputCount={d.input_count} few={d.unclustered_few} limit={d.unclustered_limit} onZoom={zoomTo} village={village} />
      )}
      {d && d.clusters.length > 0 && view === 'visualization' && (
        <VillageCharts rows={d.villages ?? []} totalVillages={d.villages_total} village={village} onVillage={setVillage}
                       totals={{ blocks: new Set(d.clusters.map(c => c.block).filter(Boolean)).size, ponds: d.clustered, acres: haToAcres(d.clustered_area_ha) }} />
      )}

      {d && d.clusters.length > 0 && view === 'table' && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="hd"><b>{fmt(d.clusters.length)} clusters (preview)</b><span className="muted small">Click a row to zoom. Save the plan to assign clusters.</span></div>
          <div className="bd">
            <ClusterTable rows={shown} onZoom={zoomTo} hl={hl} />
          </div>
        </div>
      )}

      {d && d.unclustered > 0 && (
        <LeftOvers d={d} attachOn={!!(run?.rules ?? rules).attach_m} onZoom={x => setFitTo({ bbox: [x.lon - .004, x.lat - .004, x.lon + .004, x.lat + .004], key: Date.now() })}
                   onOpen={id => nav(`/waterbodies/${id}`)} />
      )}

      <div className="card" style={{ marginTop: 16 }}>
        <div className="hd"><h2>Saved cluster plans</h2></div>
        <div className="bd">
          {plans.error && <p className="notice error">{plans.error}</p>}
          {!plans.data && !plans.error && <SkeletonTable rows={4} cols={8} />}
          {plans.data && !plans.data.length && <p className="hint">No plans saved yet. Preview clusters, then save them as a plan.</p>}
          {!!plans.data?.length && (
            <div className="tbl-wrap"><table>
              <thead><tr><th>Plan</th><th>Status</th><th className="r">Clusters</th><th className="r">Water bodies</th>
                <th className="r">Area</th><th className="r">Assigned</th><th className="r">Completed</th><th>Created</th><th /></tr></thead>
              <tbody>{plans.data.map(p => (
                <tr key={p.id} className="go" tabIndex={0} onClick={() => nav(`/clusters?plan=${p.id}`)}
                    onKeyDown={e => { if (e.key === 'Enter') nav(`/clusters?plan=${p.id}`); }}>
                  <td><b>{p.name}</b></td>
                  <td><span className={`badge ${p.status === 'approved' ? 'good' : 'gray'}`}>{STATUS_LABEL[p.status] ?? p.status}</span></td>
                  <td className="r">{fmt(p.cluster_count)}</td><td className="r">{fmt(p.wb_count)}</td>
                  <td className="r">{fmtAcres(p.total_area_ha)}</td>
                  <td className="r">{fmt(p.assigned)}</td><td className="r">{fmt(p.completed)}</td>
                  <td className="small">{fmtDate(p.created_at)}<div className="muted">{p.created_by ?? ''}</div></td>
                  <td onClick={e => e.stopPropagation()}>
                    <button className="small ghost" aria-label={`Delete ${p.name}`} onClick={async () => {
                      if (!confirm(`Delete plan "${p.name}"? Field assignments already made are kept.`)) return;
                      await api(`/cluster-plans/${p.id}`, { method: 'DELETE' }); plans.reload();
                    }}>Delete</button>
                  </td>
                </tr>))}
              </tbody>
            </table></div>
          )}
        </div>
      </div>
    </div>
  );
}

/** The water bodies no cluster took, largest first: why, where, and a way to find each one. */
function LeftOvers({ d, attachOn, onZoom, onOpen }: {
  d: Preview; attachOn: boolean; onZoom: (x: Loose) => void; onOpen: (id: number) => void;
}) {
  const [more, setMore] = useState(false);
  const items = d.unclustered_items;
  const why = (x: Loose) => (x.why === 'few' ? 'too few neighbours' : 'cut off by a limit');
  const csv = () => {
    const q = (v: unknown) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    const lines = items.map(x => [x.id, x.lat, x.lon, x.area_ha != null ? haToAcres(x.area_ha).toFixed(3) : null, x.area_ha?.toFixed(3),
      x.road_dist_m?.toFixed(0), x.village, x.block,
      x.why === 'few' ? 'too few neighbours' : 'cut off by the size or width limit'].map(q).join(','));
    saveText('﻿' + ['waterbody_id,lat,lon,area_acres,area_ha,road_dist_m,village,block,reason', ...lines].join('\n'),
      'not_in_any_cluster.csv', 'text/csv;charset=utf-8');
  };
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="hd"><b>{fmt(d.unclustered)} water bodies not in any cluster</b><span className="spacer" />
        <button className="small auto" onClick={csv}>Download list (CSV)</button></div>
      <div className="bd">
        <p className="hint" style={{ marginTop: 0 }}>
          Circled on the map: <span className="loose-dot few" aria-hidden="true" /> too few neighbours ({fmt(d.unclustered_few)})
          {d.unclustered_limit > 0 && <>, <span className="loose-dot limit" aria-hidden="true" /> left out by the size or width limit ({fmt(d.unclustered_limit)})</>}.
          {' '}{attachOn ? 'Those close to a cluster with room have been added to it.' : 'Turn on rule 6 to add the ones close to a cluster.'}
          {' '}You can assign any of them on its own from its page.</p>
        <div className="tbl-wrap"><table>
          <thead><tr><th>Water body</th><th className="r">Area</th><th>Village · block</th><th className="r">Road</th><th>Why</th><th /></tr></thead>
          <tbody>{items.slice(0, more ? 200 : 10).map(x => (
            <tr key={x.id} className="go" tabIndex={0} onClick={() => onZoom(x)} onKeyDown={e => { if (e.key === 'Enter') onZoom(x); }}>
              <td><b>{x.id}</b></td><td className="r">{fmtAcres(x.area_ha)}</td>
              <td>{x.village ?? '—'}<span className="muted"> · {x.block ?? '—'}</span></td>
              <td className="r">{fmtDist(x.road_dist_m)}</td>
              <td><span className={`loose-dot ${x.why}`} aria-hidden="true" /> {why(x)}</td>
              <td className="r"><button className="small ghost" onClick={e => { e.stopPropagation(); onOpen(x.id); }}>Open</button></td>
            </tr>))}
          </tbody>
        </table></div>
        {items.length > 10 && <button className="small ghost" style={{ marginTop: 6 }} onClick={() => setMore(!more)}>
          {more ? 'Show the largest 10' : `Show the largest ${fmt(Math.min(200, items.length))}`}</button>}
        {d.unclustered > items.length && <p className="hint">Showing the largest {fmt(items.length)}.</p>}
      </div>
    </div>
  );
}

const TABLE_FIRST = 500;

function ClusterTable({ rows: all, onZoom, hl, selectedId, extra }: {
  rows: ClusterRow[]; onZoom: (c: ClusterRow) => void; hl?: number | null; selectedId?: number | null;
  extra?: boolean;
}) {
  const [full, setFull] = useState(false);
  const rows = full ? all : all.slice(0, TABLE_FIRST);
  return (
    <>
    <div className="tbl-wrap"><table>
      <thead><tr><th>Cluster</th><th>Block</th><th className="r">Water bodies</th><th className="r">Area</th>
        <th>Villages</th><th className="r">Width</th><th className="r">Visit route</th><th className="r">Avg road dist.</th>
        {extra && <><th className="r">Surveyed</th><th>Status</th><th>Assigned to</th></>}</tr></thead>
      <tbody>{rows.map(c => {
        const sel = extra ? selectedId === c.id : hl === c.seq;
        return (
          <tr key={c.id ?? c.seq} className={'go' + (sel ? ' sel' : '')} tabIndex={0} onClick={() => onZoom(c)}
              onKeyDown={e => { if (e.key === 'Enter') onZoom(c); }}>
            <td><b>{c.name}</b></td>
            <td>{c.block ?? '—'}<div className="small muted">{c.district ?? ''}</div></td>
            <td className="r">{fmt(c.wb_count)}</td><td className="r">{fmtAcres(c.total_area_ha)}</td>
            <td title={c.village_names?.join(', ') || undefined}>{villageText(c)}</td><td className="r">{fmtDist(c.span_m)}</td>
            <td className="r">{fmtDist(c.route_m)}</td><td className="r">{fmtDist(c.avg_road_dist_m)}</td>
            {extra && <>
              <td className="r">{fmt(c.surveyed)}/{fmt(c.present)}</td>
              <td><span className={`badge ${statusBadge(c.status)}`}>{STATUS_LABEL[c.status ?? ''] ?? c.status}</span></td>
              <td>{c.assigned_to ?? <span className="muted">—</span>}{c.due_date && <div className="small muted">due {fmtDate(c.due_date)}</div>}</td>
            </>}
          </tr>
        );
      })}</tbody>
    </table></div>
    {all.length > rows.length && (
      <button className="small auto" style={{ marginTop: 8 }} onClick={() => setFull(true)}>
        Show all {fmt(all.length)} clusters (first {fmt(rows.length)} shown)
      </button>
    )}
    </>
  );
}

// ---------------------------------------------------------------------------
// 2. A saved plan: status, assignment, visit order, export
// ---------------------------------------------------------------------------
function PlanView({ id }: { id: number }) {
  const nav = useNavigate();
  const res = useApi<Plan>(`/cluster-plans/${id}`);
  const [sel, setSel] = useState<number | null>(null);
  const [fitTo, setFitTo] = useState<{ bbox: BBox; key: number } | null>(null);
  const [users, setUsers] = useState<User[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState('');
  const [village, setVillage] = useState('');
  const [view, setView] = useResultView();
  useEffect(() => { api<User[]>('/users').then(u => setUsers(u.filter(x => x.role === 'field'))).catch(() => undefined); }, []);
  useEffect(() => { if (res.data?.bbox) setFitTo({ bbox: pad(res.data.bbox), key: Date.now() }); }, [res.data?.id]); // eslint-disable-line

  const p = res.data;
  const cluster = p?.clusters.find(c => c.id === sel) ?? null;
  const byStatus = useMemo(() => (p?.clusters ?? []).filter(c => !statusFilter || c.status === statusFilter), [p, statusFilter]);
  const rows = useMemo(() => byVillage(byStatus, village), [byStatus, village]);
  const totals = useMemo(() => {
    const cs = p?.clusters ?? [];
    return {
      wb: cs.reduce((s, c) => s + c.wb_count, 0), area: cs.reduce((s, c) => s + (c.total_area_ha ?? 0), 0),
      assigned: cs.filter(c => c.assigned_user_id).length, completed: cs.filter(c => c.status === 'completed').length,
      surveyed: cs.reduce((s, c) => s + (c.surveyed ?? 0), 0), present: cs.reduce((s, c) => s + (c.present ?? 0), 0),
    };
  }, [p]);
  const charted = useMemo(() => (p?.clusters ?? []).filter(c => c.status !== 'dropped'), [p]);
  const chartedHere = useMemo(() => byVillage(charted, village), [charted, village]);
  const vres = useApi<{ villages: PlanVillage[] }>(`/cluster-plans/${id}/villages`);
  const chartVillages = useMemo(() => fromPlanVillages(vres.data?.villages ?? []), [vres.data]);

  const pick = (c: ClusterRow) => { setSel(c.id!); setMsg(null); if (c.bbox) setFitTo({ bbox: pad(c.bbox), key: Date.now() }); };
  const zoomVillage = (name: string) => {
    const b = joinBoxes(byVillage(p?.clusters ?? [], name).map(c => c.bbox).filter((x): x is BBox => !!x));
    if (b) setFitTo({ bbox: pad(b), key: Date.now() });
  };
  const showVillage = () => {
    if (rows.length === 1) { pick(rows[0]); return; }
    const b = joinBoxes(rows.map(c => c.bbox).filter((x): x is BBox => !!x));
    if (b) setFitTo({ bbox: pad(b), key: Date.now() });
  };
  const patchPlan = async (body: object) => { await api(`/cluster-plans/${id}`, { method: 'PATCH', json: body }); res.reload(); };

  if (res.error) return <div className="page"><p className="notice error">{res.error}</p><Link to="/clusters">← All plans</Link></div>;
  if (!p) return <SkeletonPage cards={1} />;

  return (
    <div className="page">
      <div className="page-title">
        <Link className="btn small auto" to="/clusters">← Plans</Link>
        <h1 style={{ marginLeft: 8 }}>{p.name}</h1><span className="spacer" />
        <select aria-label="Plan status" value={p.status} onChange={e => patchPlan({ status: e.target.value })} style={{ width: 'auto' }}>
          {['draft', 'approved', 'archived'].map(s => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
        </select>
        <button className="auto" onClick={() => { const n = prompt('Rename plan', p.name); if (n) patchPlan({ name: n }); }}>Rename</button>
        <button className="auto" onClick={() => download(`/cluster-plans/${id}/export?format=csv`, 'cluster_plan.csv')}>CSV</button>
        <button className="auto" onClick={() => download(`/cluster-plans/${id}/export?format=geojson`, 'cluster_plan.geojson')}>GeoJSON</button>
        <button className="auto" title="Every cluster's stops and route, for phone map apps that work offline (Organic Maps, OsmAnd, Google Earth)"
                onClick={() => download(`/cluster-plans/${id}/export?format=gpx`, 'cluster_plan.gpx')}>GPX</button>
        <button className="primary auto" title="One file with every layer of this plan (clusters, water bodies, rivers, canals, roads…). Open it later with “Open plan file…” or in QGIS."
                onClick={() => download(`/cluster-plans/${id}/export?format=package`, 'plan.jjplan.geojson')}>Plan file</button>
      </div>
      <p className="hint" style={{ marginTop: -6 }}>
        Rules: {rulesText(p.params)}{p.criteria.length ? <> · Filters: {p.criteria.join(' · ')}</> : null}
        {' '}· created {fmtDate(p.created_at)}{p.created_by_name ? ` by ${p.created_by_name}` : ''}.
        {' '}A saved plan doesn't change with new data. <Link to={`/clusters?${new URLSearchParams(p.filters).toString()}`}>Plan again with the same filters</Link>.
      </p>

      <div className="card"><div className="bd"><div className="kpis">
        <div className="kpi hero"><div className="k">Clusters</div><div className="v">{fmt(p.clusters.length)}</div>
          <div className="s">{fmt(totals.wb)} water bodies · {fmtAcres(totals.area)}</div></div>
        <div className="kpi"><div className="k">Assigned</div><div className="v">{fmt(totals.assigned)}</div><div className="s">clusters with a field worker</div></div>
        <div className="kpi"><div className="k">Surveyed</div><div className="v">{fmt(totals.surveyed)}</div>
          <div className="s">of {fmt(totals.present)} ({totals.present ? fmt(100 * totals.surveyed / totals.present) : 0}%)</div></div>
        <div className="kpi"><div className="k">Completed clusters</div><div className="v">{fmt(totals.completed)}</div>
          <div className="s">of {fmt(p.clusters.length)}</div></div>
      </div>
      <p className="hint" style={{ marginBottom: 0 }}>A cluster turns <b>In progress</b> at its first survey and <b>Completed</b> when all its water bodies
        are surveyed.{p.input_count > totals.wb ? <> {fmt(p.input_count - totals.wb)} of the {fmt(p.input_count)} matching water bodies
        are not in any cluster.</> : null}</p>
      </div></div>

      <div className="grid2" style={{ marginTop: 16, gridTemplateColumns: cluster ? '1.4fr 1fr' : '1fr' }}>
        <div className="card" style={{ height: 520, position: 'relative', overflow: 'hidden' }}>
          <MapView tileQuery={sel ? `?cluster=${sel}` : `?cluster_plan=${id}`} fitTo={fitTo} overlay={p.geojson} overlayHighlight={sel}
                   onOverlayClick={cid => { const c = p.clusters.find(x => x.id === cid); if (c) pick(c); }}
                   onOpenDetails={wid => nav(`/waterbodies/${wid}`)} />
        </div>
        {cluster && <ClusterPanel key={cluster.id} c={cluster} plan={p.name} users={users} onChanged={() => res.reload()} onClose={() => setSel(null)}
                                  msg={msg} setMsg={setMsg} />}
      </div>

      <ViewSwitch view={view} onChange={setView} />
      <VillageSearch id="plan-village" rows={byStatus} value={village} onChange={setVillage} found={rows.length} onShow={showVillage} />

      {view === 'graphs' && <ClusterCharts clusters={chartedHere} inputCount={p.input_count} onZoom={pick} village={village} />}
      {view === 'visualization' && <VillageCharts rows={chartVillages} loading={vres.loading} village={village} onVillage={setVillage} />}

      {view === 'table' && (
        <>
          <Progress clusters={p.clusters} />

          <VillagesToVisit planId={id} clusters={p.clusters} village={village} setVillage={setVillage} onZoom={zoomVillage} />

          <div className="card" style={{ marginTop: 16 }}>
            <div className="hd"><b>{fmt(rows.length)} clusters</b><span className="spacer" />
              <select aria-label="Filter by status" value={statusFilter} onChange={e => setStatusFilter(e.target.value)} style={{ width: 'auto' }}>
                <option value="">All statuses</option>
                {STATUSES.map(s => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
              </select></div>
            <div className="bd">
              <ClusterTable rows={rows} onZoom={pick} selectedId={sel} extra />
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** A plan's field progress by field worker or by block: clusters done, water bodies surveyed, due dates. */
function Progress({ clusters }: { clusters: ClusterRow[] }) {
  const [by, setBy] = useState<'worker' | 'block' | 'village'>('worker');
  const NONE = 'Not assigned yet';
  const today = new Date().toISOString().slice(0, 10);
  const rows = useMemo(() => {
    const m = new Map<string, { name: string; clusters: number; completed: number; wb: number; surveyed: number; due: string | null; late: number }>();
    for (const c of clusters) {
      if (c.status === 'dropped') continue;
      const name = by === 'worker' ? (c.assigned_to ?? NONE) : by === 'village' ? mainVillage(c) : (c.block ?? c.district ?? '—');
      const r = m.get(name) ?? { name, clusters: 0, completed: 0, wb: 0, surveyed: 0, due: null, late: 0 };
      r.clusters++;
      if (c.status === 'completed') r.completed++;
      r.wb += c.present ?? c.wb_count;
      r.surveyed += c.surveyed ?? 0;
      if (c.due_date && c.status !== 'completed') {
        if (!r.due || c.due_date < r.due) r.due = c.due_date;
        if (c.due_date < today) r.late++;
      }
      m.set(name, r);
    }
    const last = (n: string) => Number(n === NONE || n === NO_VILLAGE);
    return [...m.values()].sort((a, b) => last(a.name) - last(b.name) || a.name.localeCompare(b.name));
  }, [clusters, by, today]);
  if (!rows.length) return null;
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="hd"><h2>Progress</h2><span className="spacer" />
        <div className="seg">
          <button aria-pressed={by === 'worker'} onClick={() => setBy('worker')}>By field worker</button>
          <button aria-pressed={by === 'block'} onClick={() => setBy('block')}>By block</button>
          <button aria-pressed={by === 'village'} onClick={() => setBy('village')}>By village</button>
        </div></div>
      <div className="bd"><div className="tbl-wrap"><table>
        <thead><tr><th>{by === 'worker' ? 'Field worker' : by === 'village' ? 'Village' : 'Block'}</th><th className="r">Clusters done</th>
          <th style={{ minWidth: 180 }}>Water bodies surveyed</th><th>Next due</th><th className="r">Overdue</th></tr></thead>
        <tbody>{rows.map(r => {
          const pct = r.wb ? (100 * r.surveyed) / r.wb : 0;
          return (
            <tr key={r.name}>
              <td>{r.name === NONE || r.name === NO_VILLAGE ? <span className="muted">{r.name}</span> : <b>{r.name}</b>}</td>
              <td className="r">{fmt(r.completed)} / {fmt(r.clusters)}</td>
              <td><div className="progress" role="img" aria-label={`${fmt(pct)} percent surveyed`}><i style={{ width: `${pct}%` }} /></div>
                <span className="small muted">{fmt(r.surveyed)} of {fmt(r.wb)} ({fmt(pct)}%)</span></td>
              <td className="small">{r.due ? fmtDate(r.due) : '—'}</td>
              <td className="r">{r.late ? <span className="badge bad">{fmt(r.late)}</span> : <span className="muted">—</span>}</td>
            </tr>
          );
        })}</tbody>
      </table></div>
      {by === 'village' && <p className="hint" style={{ marginBottom: 0 }}>A cluster that covers more than one village is counted under the village
        with most of its water bodies. To keep each cluster inside one village, choose “Village” in rule 5 before you save the plan.</p>}
      </div>
    </div>
  );
}

interface VillageRow {
  village_id: number | null; village: string | null; village_code: string | null; block: string | null; district: string | null;
  state: string | null; ponds: number; surveyed: number; to_visit: number; area_ha: number | null; clusters: string[];
  field_workers: string[]; due_date: string | null; map: string | null;
}
const VILLAGES_FIRST = 100;

/**
 * The plan village by village, for sending teams: where to go, how many ponds, who and by when; one field worker's
 * villages, or the villages matching the search; downloads (Excel with every pond, or CSV) to share with the team.
 */
function VillagesToVisit({ planId, clusters, village, setVillage, onZoom }: {
  planId: number; clusters: ClusterRow[]; village: string; setVillage: (v: string) => void; onZoom: (name: string) => void;
}) {
  const [who, setWho] = useState('');                       // '' everyone, '0' not assigned yet, else a user id
  const res = useApi<{ villages: VillageRow[]; totals: { villages: number; ponds: number; surveyed: number; to_visit: number } }>(
    `/cluster-plans/${planId}/villages${who ? `?user_id=${who}` : ''}`);
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const workers = useMemo(() => {
    const m = new Map<number, string>();
    for (const c of clusters) if (c.assigned_user_id) m.set(c.assigned_user_id, c.assigned_to ?? `User ${c.assigned_user_id}`);
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [clusters]);
  const rows = useMemo(() => byVillage((res.data?.villages ?? []).map(r => ({ ...r, village_names: r.village ? [r.village] : [] })), village),
    [res.data, village]);
  const shown = all ? rows : rows.slice(0, VILLAGES_FIRST);
  const sum = (k: 'ponds' | 'surveyed' | 'to_visit') => rows.reduce((t, r) => t + r[k], 0);
  const get = async (format: string, fallback: string) => {
    const q = new URLSearchParams({ format });
    if (who) q.set('user_id', who);
    if (village.trim()) q.set('village_name', village.trim());
    setBusy(format); setErr(null);
    try { await download(`/cluster-plans/${planId}/export?${q}`, fallback); }
    catch (x: any) { setErr(x?.message || 'The download did not work. Try again.'); }
    finally { setBusy(null); }
  };
  const whoText = who === '' ? '' : who === '0' ? ' not assigned yet' : ` for ${workers.find(([id]) => String(id) === who)?.[1] ?? 'this field worker'}`;

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="hd" style={{ flexWrap: 'wrap' }}>
        <h2>Villages to visit</h2><span className="spacer" />
        <select aria-label="Field worker" value={who} onChange={e => setWho(e.target.value)} style={{ width: 'auto' }}>
          <option value="">Every field worker</option>
          <option value="0">Not assigned yet</option>
          {workers.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </div>
      <div className="bd">
        <div className="row village-tools" style={{ alignItems: 'end', flexWrap: 'wrap' }}>
          <div style={{ flex: '1 1 260px', maxWidth: 420 }}>
            <label className="field" htmlFor="vv-search">Village</label>
            <input id="vv-search" type="search" value={village} placeholder="All villages: type a name to narrow"
                   onChange={e => setVillage(e.target.value)} autoComplete="off" />
          </div>
          <span className="spacer" />
          <button className="primary auto" disabled={!!busy || !rows.length} onClick={() => get('village_sheet', 'villages.xlsx')}
                  title="One Excel file: the villages, every pond by village in visit order with a map link, and the plan">
            {busy === 'village_sheet' ? 'Preparing…' : 'Download for the team (Excel)'}</button>
          <button className="auto" disabled={!!busy || !rows.length} onClick={() => get('villages', 'villages.csv')}>Villages (CSV)</button>
          <button className="auto" disabled={!!busy || !rows.length} onClick={() => get('village_ponds', 'village_ponds.csv')}>Ponds by village (CSV)</button>
        </div>
        {err && <p className="notice error" role="alert">{err}</p>}
        {res.error && <p className="notice error">{res.error}</p>}
        {!res.data && !res.error && <SkeletonTable rows={5} cols={8} />}
        {res.data && (
          <>
            <p className="hint" style={{ marginTop: 4 }}>
              <b>{fmt(rows.length)}</b> {rows.length === 1 ? 'village' : 'villages'}{whoText}{village.trim() ? ` matching “${village.trim()}”` : ''}
              {' '}· {fmt(sum('ponds'))} ponds · {fmt(sum('surveyed'))} surveyed · <b>{fmt(sum('to_visit'))} still to visit</b>.
              {' '}The download has exactly these villages. Click a village to see its clusters on the map.
            </p>
            {!rows.length ? <p className="notice info">No village here. Choose “Every field worker” or clear the village name.</p> : (
              <div className="tbl-wrap"><table>
                <thead><tr><th>Village</th><th>Block · district</th><th className="r">Ponds</th><th className="r">Surveyed</th>
                  <th className="r">Still to visit</th><th className="r">Area</th><th>Clusters</th><th>Field worker</th><th>Due</th><th /></tr></thead>
                <tbody>{shown.map(r => (
                  <tr key={`${r.village_id ?? 'none'}-${r.block}`} className="go" tabIndex={0}
                      onClick={() => { if (r.village) { setVillage(r.village); onZoom(r.village); } }}
                      onKeyDown={e => { if (e.key === 'Enter' && r.village) { setVillage(r.village); onZoom(r.village); } }}>
                    <td><b>{r.village ?? <span className="muted">{NO_VILLAGE}</span>}</b>{r.village_code && <div className="small muted">code {r.village_code}</div>}</td>
                    <td>{r.block ?? '—'}<div className="small muted">{r.district ?? ''}</div></td>
                    <td className="r">{fmt(r.ponds)}</td><td className="r">{fmt(r.surveyed)}</td>
                    <td className="r"><b>{fmt(r.to_visit)}</b></td><td className="r">{fmtAcres(r.area_ha)}</td>
                    <td className="small">{r.clusters.join(', ')}</td>
                    <td className="small">{r.field_workers.length ? r.field_workers.join(', ') : <span className="muted">Not assigned</span>}</td>
                    <td className="small">{r.due_date ? fmtDate(r.due_date) : '—'}</td>
                    <td onClick={e => e.stopPropagation()}>{r.map && <a className="btn small auto" href={r.map} target="_blank" rel="noopener">Map</a>}</td>
                  </tr>))}
                </tbody>
              </table></div>
            )}
            {rows.length > shown.length && (
              <button className="small auto" style={{ marginTop: 8 }} onClick={() => setAll(true)}>
                Show all {fmt(rows.length)} villages (first {fmt(shown.length)} shown)</button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function ClusterPanel({ c, plan, users, onChanged, onClose, msg, setMsg }: {
  c: ClusterRow; plan: string; users: User[]; onChanged: () => void; onClose: () => void; msg: string | null; setMsg: (m: string | null) => void;
}) {
  const members = useApi<any[]>(`/clusters/${c.id}/members`);
  const [who, setWho] = useState(c.assigned_user_id ? String(c.assigned_user_id) : '');
  const [due, setDue] = useState(c.due_date ?? '');
  const [note, setNote] = useState(c.note ?? '');
  const [teamText, setTeamText] = useState<string | null>(null);   // the message for the team, shown to copy
  const patch = async (body: object) => { await api(`/clusters/${c.id}`, { method: 'PATCH', json: body }); onChanged(); };
  const assign = async () => {
    if (!who) { setMsg('Choose a field worker first.'); return; }
    const r = await api<{ assigned: number }>(`/clusters/${c.id}/assign`, { method: 'POST', json: { user_id: Number(who), due_date: due || null } });
    setMsg(`${fmt(r.assigned)} water bodies assigned in visit order. They appear in the field worker's "My work".`);
    onChanged();
  };
  const m = members.data ?? [];
  // the whole visit order: Google Maps directions in parts, or a file for offline phone map apps
  const stops: Stop[] = m.filter(x => x.lat != null).map((x, k) => ({
    lat: x.lat, lon: x.lon, name: `${c.name} · stop ${k + 1}`,
    desc: [`Water body ${x.id}`, x.village, x.area_ha != null ? fmtAcres(x.area_ha) : null].filter(Boolean).join(' · '),
  }));
  const legs = googleLegs(stops);
  // where the team goes and what to do there, as text for WhatsApp / SMS / email
  const makeMessage = () => teamMessage({
    name: c.name, plan, block: c.block, district: c.district, wb_count: m.length || c.wb_count, area: fmtAcres(c.total_area_ha),
    due: due ? fmtDate(due) : null, worker: users.find(u => String(u.id) === who)?.full_name || c.assigned_to || null,
    directions: legs.map(l => l.url),
  }, m.map(x => ({ id: x.id, village: x.village, area_ha: x.area_ha, lat: x.lat, lon: x.lon })), fmtAcres);
  const copyMessage = async (text: string) => {
    try { await navigator.clipboard.writeText(text); setMsg('Message copied. Paste it in WhatsApp, SMS or email to the team.'); }
    catch { setMsg('Select the message below and copy it (Ctrl+C).'); }
  };

  return (
    <div className="card" style={{ maxHeight: 520, display: 'flex', flexDirection: 'column' }}>
      <div className="hd"><h2>{c.name}</h2><span className="spacer" /><button className="small ghost" aria-label="Close" onClick={onClose}>×</button></div>
      <div className="bd" style={{ overflow: 'auto' }}>
        <p className="small muted" style={{ marginTop: 0 }}>{c.block ?? '—'}, {c.district ?? '—'} · {fmt(c.wb_count)} water bodies · {fmtAcres(c.total_area_ha)}
          {' '}· route {fmtDist(c.route_m)} (straight line)</p>
        <p className="small" style={{ marginTop: 0 }}><b>{c.village_names?.length === 1 ? 'Village' : 'Villages'}:</b>{' '}
          {c.village_names?.length ? c.village_names.join(', ') : <span className="muted">{NO_VILLAGE}</span>}</p>
        <div className="row">
          <div><label className="field" htmlFor="c-st">Status</label>
            <select id="c-st" value={c.status} onChange={e => patch({ status: e.target.value })}>
              {STATUSES.map(s => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
            </select></div>
          <div><label className="field" htmlFor="c-due">Due date</label><input id="c-due" type="date" value={due} onChange={e => setDue(e.target.value)} /></div>
        </div>
        <label className="field" htmlFor="c-fw">Field worker</label>
        <div className="row">
          <select id="c-fw" value={who} onChange={e => setWho(e.target.value)}>
            <option value="">{users.length ? 'Choose…' : 'No field workers yet (add in Admin)'}</option>
            {users.map(u => <option key={u.id} value={u.id}>{u.full_name || u.email}</option>)}
          </select>
          <button className="primary auto" onClick={assign} disabled={!who}>Assign cluster</button>
        </div>
        {c.assigned_to && <p className="small">Currently assigned to <b>{c.assigned_to}</b>{c.due_date ? `, due ${fmtDate(c.due_date)}` : ''}.</p>}
        <label className="field" htmlFor="c-note">Note</label>
        <div className="row">
          <input id="c-note" value={note} onChange={e => setNote(e.target.value)} placeholder="e.g. partner NGO, season, budget" />
          <button className="auto" onClick={() => patch({ note })} disabled={note === (c.note ?? '')}>Save</button>
        </div>
        <div className="row" style={{ marginTop: 10, flexWrap: 'wrap' }}>
          <button className="auto" disabled={!members.data} title="The villages, block, due date and every stop with its village and a map link"
                  onClick={() => { const t = makeMessage(); setTeamText(t); copyMessage(t); }}>Message for the team</button>
          {teamText && <button className="small ghost auto" onClick={() => setTeamText(null)}>Hide message</button>}
        </div>
        {teamText && (
          <textarea className="team-message" aria-label="Message for the team" readOnly rows={8} value={teamText}
                    onFocus={e => e.currentTarget.select()} />
        )}
        {msg && <p className="notice info">{msg}</p>}
        <div className="row" style={{ alignItems: 'center', marginTop: 10, flexWrap: 'wrap' }}>
          <b>Visit order</b><span className="spacer" />
          <Link className="btn small auto" to={`/explorer?cluster=${c.id}`}>Open in Explorer</Link>
        </div>
        {stops.length >= 2 && (
          <div className="route-bar">
            <span className="small muted">Directions:</span>
            {legs.map((l, k) => (
              <a key={l.from} className="btn small auto" href={l.url} target="_blank" rel="noopener"
                 title={`Google Maps, stops ${l.from} to ${l.to}`}>{legs.length > 1 ? `Part ${k + 1} (stops ${l.from}–${l.to})` : 'Google Maps'}</a>
            ))}
            <button className="small auto" title="For Organic Maps, OsmAnd or Google Earth: works without mobile data"
                    onClick={() => saveText(toGpx(c.name, stops), `${safeName(c.name)}.gpx`, 'application/gpx+xml')}>GPX</button>
            <button className="small auto" title="For Google Earth or Google My Maps"
                    onClick={() => saveText(toKml(c.name, stops), `${safeName(c.name)}.kml`, 'application/vnd.google-earth.kml+xml')}>KML</button>
          </div>
        )}
        {members.error && <p className="notice error">{members.error}</p>}
        {!members.data && !members.error && <SkeletonLines n={5} />}
        <ol style={{ paddingLeft: 22, margin: '6px 0' }}>
          {m.map(x => (
            <li key={x.id} style={{ marginBottom: 4 }}>
              <Link to={`/waterbodies/${x.id}`}>Water body {x.id}</Link> · {fmtAcres(x.area_ha)} · {x.village ?? '—'}
              <span className="small muted"> · road {fmtDist(x.road_dist_m)} · {label(x.survey_status)}</span>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
