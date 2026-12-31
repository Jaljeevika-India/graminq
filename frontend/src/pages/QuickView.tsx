import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import MapView, { type BBox } from '../components/MapView';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmt, fmtBytes, fmtDist, fmtHa } from '../lib/format';
import type { ViewFilter, ViewStats } from '../workers/viewWorker';
import type { Kind } from '../workers/tileDistances';
import GroupingRules, { type GroupingValue } from '../components/GroupingRules';
import CompareRules, { type RunSummary } from '../components/CompareRules';

interface PlanRow { seq: number; name: string; group: string | null; wb_count: number; total_area_ha: number;
  avg_road_dist_m: number | null; span_m: number; route_m: number; villages: number; bbox: BBox }
interface PlanSummary { input: number; clusters: number; clustered: number; unclustered: number; unclustered_few: number;
  unclustered_limit: number; route_m: number; area_ha: number; no_road_within_50km: number | null }
interface LooseRow { i: number; id: string; type: string; area: number | null; lon: number; lat: number; why: 'few' | 'limit';
  road_m: number | null; village: string | null }

/**
 * Quick view: open any state's KML / KMZ / GeoJSON / Shapefile / CSV and see it at once.
 * Everything happens in this browser tab; nothing is uploaded and no database space is used.
 */
interface Details { i: number; id: string; type: string; name: string; area: number | null; lon: number; lat: number;
  file: string; bbox: BBox; props: Record<string, unknown> }

export default function QuickView() {
  const { can } = useAuth();
  const worker = useRef<Worker | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [phase, setPhase] = useState<'idle' | 'reading' | 'ready'>('idle');
  const [progress, setProgress] = useState<{ bytes: number; total: number; features: number } | null>(null);
  const [stats, setStats] = useState<ViewStats | null>(null);
  const [points, setPoints] = useState<GeoJSON.FeatureCollection | null>(null);
  const [outlines, setOutlines] = useState<GeoJSON.FeatureCollection | null>(null);
  const [fitTo, setFitTo] = useState<{ bbox: BBox; key: number } | null>(null);
  const [details, setDetails] = useState<Details | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [f, setF] = useState<{ min: string; max: string; types: string[]; q: string }>({ min: '', max: '', types: [], q: '' });
  const firstFit = useRef(true);
  const view = useRef<{ bbox: BBox; zoom: number } | null>(null);
  // cluster planning in the browser (docs/BROWSER_PLANNING.md)
  const [groupFields, setGroupFields] = useState<{ name: string; values: number }[]>([]);
  const [pp, setPp] = useState({ road: true, river: true, canal: true });
  const [rules, setRules] = useState<GroupingValue>({ radius_m: 1000, min_size: 3, max_size: 25, max_span_m: null, within: '', attach_m: null });
  const [planRules, setPlanRules] = useState<GroupingValue | null>(null);    // the rules of the plan shown
  const [loose, setLoose] = useState<LooseRow[]>([]);
  const [looseMore, setLooseMore] = useState(false);
  const compareWait = useRef<{ resolve: (r: RunSummary[]) => void; reject: (e: Error) => void } | null>(null);
  const [planState, setPlanState] = useState<'idle' | 'running' | 'done'>('idle');
  const [planProg, setPlanProg] = useState<{ phase: string; done?: number; total?: number } | null>(null);
  const [planSum, setPlanSum] = useState<PlanSummary | null>(null);
  const [planRows, setPlanRows] = useState<PlanRow[]>([]);
  const [overlay, setOverlay] = useState<GeoJSON.FeatureCollection | null>(null);
  const [planName, setPlanName] = useState('');
  const [saved, setSaved] = useState<{ id: number; created: number; matched: number } | null>(null);
  const [planErr, setPlanErr] = useState<string | null>(null);
  const planRunning = useRef(false);                 // the worker's messages are handled by a closure made at load
  const planNameRef = useRef('');
  useEffect(() => { planNameRef.current = planName; }, [planName]);

  useEffect(() => () => worker.current?.terminate(), []);

  const start = () => {
    if (!files.length) return;
    worker.current?.terminate();
    const w = new Worker(new URL('../workers/viewWorker.ts', import.meta.url), { type: 'module' });
    worker.current = w;
    setPhase('reading'); setErr(null); setStats(null); setPoints(null); setOutlines(null); setDetails(null);
    firstFit.current = true;
    w.onmessage = (e: MessageEvent) => {
      const m = e.data;
      if (m.type === 'progress') setProgress(m);
      else if (m.type === 'loaded') {
        setPhase('ready');
        setNote([...(m.notes ?? []), m.skipped ? `${fmt(m.skipped)} features without geometry were skipped.` : ''].filter(Boolean).join(' ') || null);
        setGroupFields(m.groupFields ?? []);
        setPlanName(`${String(m.files?.[0] ?? 'Plan').replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ')} — ${new Date().toISOString().slice(0, 10)}`);
      }
      else if (m.type === 'planProgress') setPlanProg(m);
      else if (m.type === 'planned') {
        planRunning.current = false;
        setPlanState('done'); setPlanProg(null); setPlanSum(m.summary); setPlanRows(m.clusters); setOverlay(m.overlay);
        setLoose(m.loose ?? []); setLooseMore(false);
      }
      else if (m.type === 'compared') { compareWait.current?.resolve(m.rows); compareWait.current = null; }
      else if (m.type === 'planBody') {
        api<{ id: number; created: number; matched: number }>('/cluster-plans/import', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: m.body.replace(/^\{"package":/, `{"name":${JSON.stringify(planNameRef.current || 'Browser plan')},"package":`),
        }).then(r => { setSaved(r); setPlanErr(null); }).catch(e => setPlanErr(`Not saved: ${e.message}`));
      }
      else if (m.type === 'filtered') {
        setStats(m.stats);
        const a: Float64Array = m.points;
        const feats: GeoJSON.Feature[] = new Array(a.length / 4);
        for (let k = 0, n = 0; k < a.length; k += 4, n++)
          feats[n] = { type: 'Feature', properties: { i: a[k + 2], a: a[k + 3] }, geometry: { type: 'Point', coordinates: [a[k], a[k + 1]] } };
        setPoints({ type: 'FeatureCollection', features: feats });
        if (m.stats.bbox && firstFit.current) { firstFit.current = false; setFitTo({ bbox: m.stats.bbox, key: Date.now() }); }
        if (view.current && view.current.zoom >= 11) w.postMessage({ cmd: 'view', bbox: view.current.bbox });
      }
      else if (m.type === 'outlines') setOutlines(m.fc);
      else if (m.type === 'details') setDetails(m.item);
      else if (m.type === 'exported') {
        const url = URL.createObjectURL(m.blob);
        const a = document.createElement('a');
        const day = new Date().toISOString().slice(0, 10);
        a.href = url;
        a.download = m.format === 'plan' ? `${(planNameRef.current || 'plan').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_')}.jjplan.geojson`
          : `quick_view_${day}.${m.format === 'csv' ? 'csv' : 'geojson'}`;
        a.click(); setTimeout(() => URL.revokeObjectURL(url), 3000);
      }
      else if (m.type === 'error' && m.cmd === 'planCompare') {
        compareWait.current?.reject(new Error(m.message)); compareWait.current = null;
      }
      else if (m.type === 'error') {
        setPhase(p => (p === 'reading' ? 'idle' : p));
        if (planRunning.current) {             // a planning error belongs to the planning card; a cancel is not an error
          planRunning.current = false;
          setPlanState('idle'); setPlanProg(null); setPlanErr(/abort/i.test(m.message) ? 'Planning cancelled.' : m.message);
        } else setErr(m.message);
      }
    };
    w.postMessage({ cmd: 'load', files });
  };

  const apply = () => {
    const vf: ViewFilter = {
      area_min: f.min ? Number(f.min) : undefined, area_max: f.max ? Number(f.max) : undefined,
      types: f.types.length ? f.types : undefined, q: f.q || undefined,
    };
    worker.current?.postMessage({ cmd: 'filter', filter: vf });
  };
  useEffect(() => { if (phase === 'ready') apply(); }, [f.types]);  // eslint-disable-line react-hooks/exhaustive-deps

  const onView = (bbox: BBox, zoom: number) => {
    view.current = { bbox, zoom };
    if (phase !== 'ready') return;
    if (zoom >= 11) worker.current?.postMessage({ cmd: 'view', bbox });
    else if (outlines?.features.length) setOutlines(null);
  };
  const paramsOf = (r: GroupingValue) => ({ radius_m: r.radius_m, min_size: r.min_size, max_size: r.max_size, max_span_m: r.max_span_m, attach_m: r.attach_m });
  const compare = (list: GroupingValue[]) => new Promise<RunSummary[]>((resolve, reject) => {
    compareWait.current = { resolve, reject };
    worker.current?.postMessage({ cmd: 'planCompare', list: list.map(r => ({ params: paramsOf(r), within: r.within || null })) });
  });
  const runPlan = (r: GroupingValue = rules) => {
    const params = paramsOf(r);
    if (!(params.radius_m >= 50 && params.radius_m <= 20000)) { setPlanErr('Distance: between 50 and 20,000 m.'); return; }
    if (!(params.min_size >= 2)) { setPlanErr('The smallest cluster needs at least 2 water bodies.'); return; }
    if (params.max_size != null && params.max_size < params.min_size) { setPlanErr('The largest cluster must be at least the smallest.'); return; }
    const kinds = (['road', 'river', 'canal'] as Kind[]).filter(k => pp[k]);
    planRunning.current = true;
    setPlanState('running'); setPlanErr(null); setSaved(null); setPlanProg({ phase: kinds.length ? 'distances' : 'clusters' });
    setPlanRules(r);
    worker.current?.postMessage({ cmd: 'plan', req: { params, within: r.within || null, kinds } });
  };
  const planPct = planProg?.total ? Math.min(99, (100 * (planProg.done ?? 0)) / planProg.total) : 0;
  const size = useMemo(() => files.reduce((s, x) => s + x.size, 0), [files]);
  const pct = progress && progress.total ? Math.min(99, (100 * progress.bytes) / progress.total) : 0;

  return (
    <div className="page">
      <div className="page-title"><h1>Quick view</h1><span className="spacer" />
        {phase === 'ready' && <>
          <button className="auto" onClick={() => worker.current?.postMessage({ cmd: 'export', format: 'csv' })}>CSV</button>
          <button className="auto" onClick={() => worker.current?.postMessage({ cmd: 'export', format: 'geojson' })}>GeoJSON</button>
          {can('admin') && <Link className="btn auto" to="/upload" title="Import this file to use surveys, distances and cluster planning">Save to app…</Link>}
        </>}
      </div>
      <p className="hint" style={{ marginTop: -6 }}>Open any water body file and see it on the map right away. The file stays <b>in this browser</b>: nothing is
        uploaded, and closing the tab clears it. To get district counts, distances and field work, save the file to the app.</p>

      <div className="card"><div className="bd">
        <div className="row" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
          <label className="btn auto" style={{ cursor: 'pointer' }}>
            Choose files…
            <input type="file" multiple hidden accept=".kml,.kmz,.geojson,.json,.zip,.csv,.xlsx,.xls"
                   onChange={e => { setFiles([...(e.target.files ?? [])]); e.target.value = ''; }} />
          </label>
          <span className="small">{files.length ? `${files.map(x => x.name).join(', ')} · ${fmtBytes(size)}` : 'KML, KMZ, GeoJSON, zipped Shapefile, CSV or Excel. Several files at once is fine.'}</span>
          <span className="spacer" />
          <button className="primary auto" disabled={!files.length || phase === 'reading'} onClick={start}>
            {phase === 'reading' ? 'Reading…' : 'Show on map'}</button>
        </div>
        {size > 300e6 && phase !== 'ready' && <p className="notice warn" style={{ marginBottom: 0 }}>Large file ({fmtBytes(size)}). Reading takes about
          {' '}{Math.ceil(size / 250e6)} min and needs about {Math.ceil(size * 3 / 1e9)} GB of free memory. A KMZ (zipped) copy downloads faster.</p>}
        {phase === 'reading' && progress && (
          <div style={{ marginTop: 10 }}>
            <div className="progress"><i style={{ width: `${pct}%` }} /></div>
            <div className="small" style={{ marginTop: 4 }}>{fmt(progress.features)} water bodies read · {fmtBytes(progress.bytes)} of {fmtBytes(progress.total)}</div>
          </div>
        )}
        {err && <p className="notice error" style={{ marginBottom: 0 }}>{err}</p>}
        {note && <p className="hint" style={{ marginBottom: 0 }}>{note}</p>}
      </div></div>

      {stats && (
        <div className="card" style={{ marginTop: 16 }}><div className="bd">
          <div className="kpis">
            <div className="kpi hero"><div className="k">Water bodies</div><div className="v">{fmt(stats.count)}</div>
              <div className="s">{stats.count === stats.total ? 'in the file' : `of ${fmt(stats.total)} in the file`}</div></div>
            <div className="kpi"><div className="k">Total area</div><div className="v">{fmtHa(stats.area_ha)}</div>
              <div className="s">{stats.area_unknown ? `${fmt(stats.area_unknown)} points without area` : 'approx.'}</div></div>
            <div className="kpi"><div className="k">Average</div><div className="v">{stats.count - stats.area_unknown ? fmtHa(stats.area_ha / (stats.count - stats.area_unknown)) : '—'}</div></div>
            <div className="kpi"><div className="k">&gt; 1 ha</div><div className="v">{fmt(stats.classes['1–3 ha'] + stats.classes['3–5 ha'] + stats.classes['> 5 ha'])}</div></div>
          </div>
          <div className="row" style={{ marginTop: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <div><label className="field" htmlFor="qv-min">Minimum area (ha)</label>
              <input id="qv-min" type="number" min={0} step="0.1" value={f.min} onChange={e => setF({ ...f, min: e.target.value })} /></div>
            <div><label className="field" htmlFor="qv-max">Maximum area (ha)</label>
              <input id="qv-max" type="number" min={0} step="0.1" value={f.max} onChange={e => setF({ ...f, max: e.target.value })} /></div>
            <div><label className="field" htmlFor="qv-q">ID or name</label>
              <input id="qv-q" value={f.q} onChange={e => setF({ ...f, q: e.target.value })} placeholder="search" /></div>
            <button className="primary auto" onClick={apply}>Apply</button>
          </div>
          <div className="chips" style={{ marginTop: 10 }} role="group" aria-label="Types">
            {stats.types.slice(0, 16).map(([t, n]) => (
              <span key={t} className="chip" role="button" tabIndex={0} aria-pressed={f.types.includes(t)}
                    onClick={() => setF(s => ({ ...s, types: s.types.includes(t) ? s.types.filter(x => x !== t) : [...s.types, t] }))}>
                {t} ({fmt(n)})</span>
            ))}
          </div>
          <div className="chips" style={{ marginTop: 6 }}>
            {Object.entries(stats.classes).map(([k, n]) => <span key={k} className="chip" style={{ cursor: 'default' }}>{k}: {fmt(n)}</span>)}
          </div>
        </div></div>
      )}

      {stats && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="hd"><h2>Plan clusters</h2><span className="muted small">for the {fmt(stats.count)} water bodies shown · in this browser</span></div>
          <div className="bd">
            <p className="hint" style={{ marginTop: 0 }}>Groups nearby water bodies into clusters, as in
              {' '}<Link to="/clusters">Cluster Planning</Link>. Distances to roads, rivers and canals come from OpenStreetMap.
              The file stays in this browser. Only a plan you save is stored.</p>
            <GroupingRules id="pl" value={rules} onChange={setRules} withinOptions={[
              { value: '', label: 'No boundary rule (the file has no block column chosen)' },
              ...groupFields.map(g => ({ value: g.name, label: `${g.name} (${fmt(g.values)} values in the file)` }))]} />
            <div className="row" style={{ marginTop: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <span className="small muted">Distances:</span>
              {(['road', 'river', 'canal'] as Kind[]).map(k => (
                <label key={k} className="check"><input type="checkbox" checked={pp[k]} onChange={e => setPp({ ...pp, [k]: e.target.checked })} /> {k}</label>
              ))}
              <span className="spacer" />
              {planState === 'running'
                ? <button className="auto danger" onClick={() => worker.current?.postMessage({ cmd: 'planCancel' })}>Cancel</button>
                : <button className="primary auto" disabled={!stats.count} onClick={() => runPlan()}>{planState === 'done' ? 'Plan again' : 'Plan clusters'}</button>}
            </div>
            {planState === 'running' && planProg && (
              <div style={{ marginTop: 10 }}>
                {planProg.phase === 'distances' && <div className="progress"><i style={{ width: `${planPct}%` }} /></div>}
                <div className="small" style={{ marginTop: 4 }}>{planProg.phase === 'distances'
                  ? `Measuring distances on the map tiles… ${fmt(planProg.done ?? 0)} of ${fmt(planProg.total ?? 0)}`
                  : 'Grouping into clusters…'}</div>
              </div>
            )}
            {planErr && <p className={'notice' + (/cancel/i.test(planErr) ? '' : ' error')} style={{ marginBottom: 0 }}>{planErr}</p>}
            {planSum && planState !== 'idle' && (<div style={{ opacity: planState === 'running' ? .55 : 1 }}>   {/* dimmed while planning again */}
              <div className="kpis" style={{ marginTop: 12 }}>
                <div className="kpi hero"><div className="k">Clusters</div><div className="v">{fmt(planSum.clusters)}</div>
                  <div className="s">{fmt(planSum.clustered)} water bodies · {fmtHa(planSum.area_ha)}</div></div>
                <div className="kpi"><div className="k">Not clustered</div><div className="v">{fmt(planSum.unclustered)}</div>
                  <div className="s">{planSum.unclustered_limit ? `${fmt(planSum.unclustered_few)} too few neighbours · ${fmt(planSum.unclustered_limit)} cut off by the limits`
                    : 'too few neighbours · ringed on the map'}</div></div>
                <div className="kpi"><div className="k">Visit routes</div><div className="v">{fmtDist(planSum.route_m)}</div>
                  <div className="s">{planSum.clusters ? `${fmtDist(planSum.route_m / planSum.clusters)} per cluster, straight line` : ''}</div></div>
                {planSum.no_road_within_50km != null && planSum.no_road_within_50km > 0 &&
                  <div className="kpi"><div className="k">No road within 50 km</div><div className="v">{fmt(planSum.no_road_within_50km)}</div></div>}
              </div>
              {planRules && (
                <div style={{ marginTop: 12 }}>
                  <CompareRules value={planRules} run={compare} disabled={planState === 'running'}
                                onUse={v => { setRules(v); runPlan(v); }} />
                </div>
              )}
              <div className="row" style={{ marginTop: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
                <div style={{ flex: 1, minWidth: 220 }}><label className="field" htmlFor="pl-name">Plan name</label>
                  <input id="pl-name" value={planName} onChange={e => setPlanName(e.target.value)} /></div>
                <button className="auto" disabled={!planSum.clusters || planState === 'running'} onClick={() => worker.current?.postMessage({ cmd: 'planFile', name: planName, mode: 'file' })}>Download plan file</button>
                {can('admin', 'analyst') && <button className="primary auto" disabled={!planSum.clusters || !!saved || planState === 'running'}
                  onClick={() => { setPlanErr(null); worker.current?.postMessage({ cmd: 'planFile', name: planName, mode: 'upload' }); }}>
                  {saved ? 'Saved' : 'Save for the team'}</button>}
              </div>
              {saved && <p className="notice" style={{ marginBottom: 0 }}>Saved: {fmt(saved.created)} water bodies added, {fmt(saved.matched - saved.created)} already
                in the app. <Link to={`/clusters?plan=${saved.id}`}>Open the plan</Link> to assign clusters to field staff.</p>}
              {planRows.length > 0 && <div className="tbl-wrap" style={{ marginTop: 12, maxHeight: 320, overflow: 'auto' }}><table>
                <thead><tr><th>Cluster</th><th className="r">Water bodies</th><th className="r">Area</th><th className="r">Avg. road</th>
                  <th className="r">Widest</th><th className="r">Route</th><th className="r">Villages</th></tr></thead>
                <tbody>{planRows.map(r => (
                  <tr key={r.seq} className="go" tabIndex={0} onClick={() => setFitTo({ bbox: r.bbox, key: Date.now() })}>
                    <td>{r.name}</td><td className="r">{fmt(r.wb_count)}</td><td className="r">{fmtHa(r.total_area_ha)}</td>
                    <td className="r">{fmtDist(r.avg_road_dist_m)}</td><td className="r">{fmtDist(r.span_m)}</td>
                    <td className="r">{fmtDist(r.route_m)}</td><td className="r">{r.villages || '—'}</td>
                  </tr>))}
                </tbody>
              </table></div>}
              {loose.length > 0 && (<>
                <h3 style={{ margin: '16px 0 4px' }}>Not in any cluster, largest first</h3>
                <p className="hint" style={{ marginTop: 0 }}>Circled on the map: <span className="loose-dot few" aria-hidden="true" /> too few neighbours,
                  {' '}<span className="loose-dot limit" aria-hidden="true" /> left out by the size or width limit.
                  {planRules?.attach_m ? ' Those close to a cluster with room have been added to it.' : ' Turn on rule 6 to add the ones close to a cluster.'}</p>
                <div className="tbl-wrap" style={{ maxHeight: 280, overflow: 'auto' }}><table>
                  <thead><tr><th>Water body</th><th className="r">Area</th><th>Village</th><th className="r">Road</th><th>Why</th></tr></thead>
                  <tbody>{loose.slice(0, looseMore ? 200 : 10).map(x => (
                    <tr key={x.i} className="go" tabIndex={0}
                        onClick={() => { setFitTo({ bbox: [x.lon - .004, x.lat - .004, x.lon + .004, x.lat + .004], key: Date.now() }); worker.current?.postMessage({ cmd: 'details', i: x.i }); }}>
                      <td><b>{x.id}</b> <span className="small muted">{x.type}</span></td><td className="r">{fmtHa(x.area)}</td>
                      <td>{x.village ?? '—'}</td><td className="r">{fmtDist(x.road_m)}</td>
                      <td><span className={`loose-dot ${x.why}`} aria-hidden="true" /> {x.why === 'few' ? 'too few neighbours' : 'cut off by a limit'}</td>
                    </tr>))}
                  </tbody>
                </table></div>
                {loose.length > 10 && <button className="small ghost" style={{ marginTop: 6 }} onClick={() => setLooseMore(!looseMore)}>
                  {looseMore ? 'Show the largest 10' : `Show the largest ${fmt(loose.length)}`}</button>}
              </>)}
            </div>)}
          </div>
        </div>
      )}

      <div className="grid2" style={{ marginTop: 16, gridTemplateColumns: details ? '1.5fr 1fr' : '1fr' }}>
        <div className="card" style={{ height: 520, position: 'relative', overflow: 'hidden' }}>
          <MapView tileQuery="?ids=0" fitTo={fitTo} localPoints={points} localOutlines={outlines} overlay={overlay}
                   onLocalPick={i => worker.current?.postMessage({ cmd: 'details', i })} onViewChange={onView} />
        </div>
        {details && (
          <div className="card" style={{ maxHeight: 520, display: 'flex', flexDirection: 'column' }}>
            <div className="hd"><h2>{details.type} · {fmtHa(details.area)}</h2><span className="spacer" />
              <button className="small ghost" aria-label="Close" onClick={() => setDetails(null)}>×</button></div>
            <div className="bd" style={{ overflow: 'auto' }}>
              <p className="small muted" style={{ marginTop: 0 }}>ID {details.id} · {details.file} · {details.lat.toFixed(5)}, {details.lon.toFixed(5)}</p>
              <div className="row">
                <button className="small auto" onClick={() => setFitTo({ bbox: details.bbox, key: Date.now() })}>Zoom to</button>
                <a className="btn small auto" target="_blank" rel="noopener"
                   href={`https://www.google.com/maps/dir/?api=1&destination=${details.lat},${details.lon}`}>Navigate</a>
              </div>
              <table style={{ marginTop: 8 }}><tbody>
                {Object.entries(details.props).map(([k, v]) => <tr key={k}><td className="muted small">{k}</td><td className="small">{String(v ?? '')}</td></tr>)}
              </tbody></table>
            </div>
          </div>
        )}
      </div>

      {stats && stats.largest.length > 0 && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="hd"><b>Largest {fmt(stats.largest.length)}</b><span className="muted small">click to zoom</span></div>
          <div className="bd"><div className="tbl-wrap"><table>
            <thead><tr><th>ID</th><th>Type</th><th>Name</th><th className="r">Area</th><th>File</th></tr></thead>
            <tbody>{stats.largest.map(r => (
              <tr key={r.i} className="go" tabIndex={0} onClick={() => { worker.current?.postMessage({ cmd: 'details', i: r.i });
                setFitTo({ bbox: [r.lon - .004, r.lat - .004, r.lon + .004, r.lat + .004], key: Date.now() }); }}>
                <td className="num">{r.id}</td><td>{r.type}</td><td>{r.name || '—'}</td><td className="r">{fmtHa(r.area)}</td>
                <td className="small muted">{r.file}</td>
              </tr>))}
            </tbody>
          </table></div></div>
        </div>
      )}
    </div>
  );
}
