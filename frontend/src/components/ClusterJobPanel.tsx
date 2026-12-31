import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { type ClusterJob, type Level, LEVEL_INFO } from '../lib/analytics';
import { api } from '../lib/api';
import { downloadWrapped } from '../lib/download';
import { toQuery, type Filters } from '../lib/filters';
import { fmt, fmtDate } from '../lib/format';
import { useApi } from '../lib/useApi';
import GroupingRules, { type GroupingValue } from './GroupingRules';

const WITHIN_OPTIONS = [
  { value: 'block', label: 'Block (recommended: one block team per cluster)' },
  { value: 'village', label: 'Village (each cluster named after its village)' },
  { value: 'panchayat', label: 'Gram panchayat' }, { value: 'district', label: 'District' },
  { value: 'none', label: 'No boundary rule' },
];
const DEFAULT_RULES: GroupingValue = { radius_m: 1000, min_size: 3, max_size: 25, max_span_m: null, within: 'block', attach_m: null };
const STATUS: Record<ClusterJob['status'], { text: string; cls: string }> = {
  queued: { text: 'Queued', cls: 'gray' }, running: { text: 'Running', cls: 'info' }, completed: { text: 'Complete', cls: 'good' },
  failed: { text: 'Failed', cls: 'bad' }, cancelled: { text: 'Cancelled', cls: 'warn' },
};
const clock = (s: number | null) => (s == null ? '' : s >= 90 ? `${Math.round(s / 60)} min` : `${Math.max(1, Math.round(s))} s`);

/**
 * Cluster generation: the rules, the job (it runs in parts and keeps its progress, so closing the page loses nothing),
 * its result as an ordinary cluster plan, and the jobs made before.
 */
export default function ClusterJobPanel({ filters, level, eligibleLocations, eligibleWaterBodies, hasCriteria, onJob, onShowPlan, defaultName }: {
  filters: Filters; level: Level; eligibleLocations: number | null; eligibleWaterBodies: number | null; hasCriteria: boolean;
  onJob: (j: ClusterJob | null) => void; onShowPlan: (planId: number | null) => void; defaultName: string;
}) {
  const [rules, setRules] = useState<GroupingValue>(DEFAULT_RULES);
  const [name, setName] = useState('');
  const [minArea, setMinArea] = useState('');
  const [job, setJob] = useState<ClusterJob | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const stop = useRef<AbortController | null>(null);
  const history = useApi<ClusterJob[]>('/analytics/cluster-jobs?limit=8');

  useEffect(() => () => stop.current?.abort(), []);           // leaving the page stops asking; the job itself goes on from where it is
  const publish = useCallback((j: ClusterJob | null) => { setJob(j); onJob(j); }, [onJob]);

  const hasRegion = !!(filters.state?.length || filters.district?.length || filters.block?.length || filters.panchayat?.length || filters.village?.length);
  const areaN = minArea.trim() === '' ? null : Number(minArea);
  const areaBad = areaN != null && (!Number.isFinite(areaN) || areaN < 0);
  const sizeBad = rules.max_size != null && rules.max_size < rules.min_size;
  const problem = !hasRegion ? 'Choose at least one state (or a district, block or village) under Location: a job plans one region at a time.'
    : level === 'state' && hasCriteria ? 'Clusters are made inside a state. Evaluate the criteria per district, block, gram panchayat or village.'
    : hasCriteria && eligibleLocations === 0 ? `No ${LEVEL_INFO[level].one} meets the criteria, so there is nothing to cluster.`
    : areaBad ? 'The minimum combined area must be a number of 0 or more.' : sizeBad ? 'The largest cluster must be at least as big as the smallest.' : null;
  const active = busy || job?.status === 'running' || job?.status === 'queued';

  /** Ask the server to plan the next parts until the job is complete (each request does what fits in about 40 s). */
  const drive = useCallback(async (id: number) => {
    stop.current?.abort();
    const ctrl = new AbortController();
    stop.current = ctrl;
    setBusy(true); setError(null);
    try {
      let seen = -1, stalled = 0;
      for (;;) {
        const j = await api<ClusterJob>(`/analytics/cluster-jobs/${id}/run`, { method: 'POST', signal: ctrl.signal });
        publish(j);
        if (j.status !== 'running' && j.status !== 'queued') {
          if (j.status === 'completed' && j.plan_id) onShowPlan(j.plan_id);
          break;
        }
        // nothing planned by this call (another request is planning the rest): wait before asking again, more each time
        stalled = j.progress.parts_done === seen ? stalled + 1 : 0;
        seen = j.progress.parts_done;
        if (stalled) await new Promise(r => setTimeout(r, Math.min(1500 * stalled, 6000)));
        if (ctrl.signal.aborted) break;
      }
    } catch (e: any) {
      if (e?.name !== 'AbortError') setError(`${e?.message ?? e}. The job keeps what it has planned: choose Resume to continue.`);
    } finally { setBusy(false); history.reload(); }
  }, [publish, onShowPlan]);   // eslint-disable-line react-hooks/exhaustive-deps

  const start = async () => {
    if (problem || active) return;
    setBusy(true); setError(null); onShowPlan(null);
    try {
      const q = toQuery(filters, {
        loc_level: level, radius_m: rules.radius_m, min_size: rules.min_size, max_size: rules.max_size ?? 'none',
        max_span_m: rules.max_span_m ?? 'none', within: rules.within, attach_m: rules.attach_m ?? 'none',
        min_area_acres: areaN || undefined,
      });
      const j = await api<ClusterJob>(`/analytics/cluster-jobs${q}`, { method: 'POST', json: { name: name.trim() || defaultName } });
      publish(j);
      await drive(j.id);
    } catch (e: any) {
      setError(e?.message ?? String(e)); setBusy(false);
    }
  };
  const cancel = async () => {
    if (!job) return;
    stop.current?.abort();
    try { publish(await api<ClusterJob>(`/analytics/cluster-jobs/${job.id}/cancel`, { method: 'POST' })); } catch (e: any) { setError(e.message); }
    setBusy(false); history.reload();
  };
  const open = async (j: ClusterJob) => {
    publish(j); setError(null);
    if (j.status === 'completed' && j.plan_id) onShowPlan(j.plan_id);
    else if (j.status === 'running' || j.status === 'queued') await drive(j.id);
  };
  const download = async (format: string, file: string) => {
    if (!job?.plan_id) return;
    setSaving(format);
    try { await downloadWrapped(`/cluster-plans/${job.plan_id}/export?format=${format}`, file); }
    catch (e: any) { setError(e.message); } finally { setSaving(null); }
  };

  const p = job?.progress;
  const done = job?.status === 'completed';
  const scope = hasCriteria
    ? `the ${fmt(eligibleWaterBodies)} water bodies in the ${fmt(eligibleLocations)} ${eligibleLocations === 1 ? LEVEL_INFO[level].one : LEVEL_INFO[level].many} that meet the criteria`
    : `the ${fmt(eligibleWaterBodies)} water bodies in the chosen places`;

  return (
    <div className="an-cluster">
      <div className="an-cluster-form">
        <div className="row">
          <div>
            <label className="field" htmlFor="cj-name">Cluster set name</label>
            <input id="cj-name" type="text" maxLength={120} placeholder={defaultName} value={name} onChange={e => setName(e.target.value)} disabled={active} />
          </div>
          <div>
            <label className="field" htmlFor="cj-area">Minimum combined area per cluster <span className="muted">(optional)</span></label>
            <div className="crit-input"><input id="cj-area" type="number" min={0} step="any" inputMode="decimal" placeholder="no minimum" value={minArea}
              aria-invalid={areaBad} onChange={e => setMinArea(e.target.value)} disabled={active} /><span className="crit-unit">acres</span></div>
          </div>
        </div>
        <p className="hint">A cluster whose water bodies add up to less than this is not made; its water bodies are listed as not clustered.</p>

        <fieldset className="an-rules" disabled={active}>
          <legend className="sr-only">Grouping rules</legend>
          <GroupingRules id="cj" value={rules} onChange={setRules} withinOptions={WITHIN_OPTIONS} />
        </fieldset>

        <details className="an-algo">
          <summary>How are clusters made, and why this method?</summary>
          <div className="small">
            <p><b>Method: density-based grouping (DBSCAN), then cut to your limits.</b> Water bodies closer than the chosen distance are linked, also through
              others; a group needs the minimum size to count. Groups larger or wider than your limits are split into compact parts (k-means-style cuts), and the
              boundary rule keeps every cluster inside one block (or village, district…).</p>
            <p><b>Why not something else?</b> <i>k-means / k-medoids</i> need the number of clusters beforehand and force every pond into one, so far-away
              ponds distort the result. <i>Hierarchical</i> grouping needs memory growing with the square of the number of ponds, which is too much for
              30,000. <i>HDBSCAN</i> copes with uneven density but cannot promise a size or width limit. <i>Grid cells</i> are fast but cut clusters at arbitrary lines.</p>
            <p><b>What to know:</b> one distance fits uneven density only roughly (use “Close together” for dense villages, “Spread out” for scattered ponds), long
              chains of ponds are why the size and width limits exist, and distances are straight-line, not by road. Ponds are grouped by their centre point.
              Large selections are planned part by part (a district, or a block of a very large district) and each part is independent.</p>
          </div>
        </details>

        <div className="an-launch">
          <p className="small" aria-live="polite">
            {problem ? <span className="err">{problem}</span> : <>Clusters will be made from <b>{scope}</b>.</>}
          </p>
          <button type="button" className="primary" disabled={!!problem || active} onClick={start}>
            {active ? 'Generating…' : 'Generate clusters'}
          </button>
        </div>
      </div>

      {error && <div className="notice error an-state" role="alert">{error}
        {job && (job.status === 'running' || job.status === 'queued') && <div style={{ marginTop: 6 }}><button type="button" className="small" onClick={() => drive(job.id)}>Resume</button></div>}
      </div>}

      {job && (
        <div className="an-job" aria-live="polite">
          <div className="an-job-head">
            <b>{job.name}</b> <span className={'badge ' + STATUS[job.status].cls}>{STATUS[job.status].text}</span>
            {job.criteria && <span className="small muted">for {job.criteria}</span>}
            {(job.status === 'running' || job.status === 'queued') && <button type="button" className="small danger auto" onClick={cancel} style={{ marginLeft: 'auto' }}>Cancel</button>}
          </div>
          <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={p?.percent ?? 0} aria-label="Cluster generation progress"><i style={{ width: `${p?.percent ?? 0}%` }} /></div>
          <p className="small muted">
            {job.status === 'queued' ? 'Waiting to start…' : null}
            {job.status === 'running' && <>Planned <b>{p?.parts_done}</b> of <b>{p?.parts_total}</b> parts{p?.next ? <> · now: {p.next}</> : null}{p?.eta_s ? <> · about {clock(p.eta_s)} left</> : null}</>}
            {done && <>Planned {p?.parts_total} {p?.parts_total === 1 ? 'part' : 'parts'} in {clock(job.elapsed_s)}.</>}
            {job.status === 'cancelled' && <>Stopped after {p?.parts_done} of {p?.parts_total} parts. What was planned is kept in the plan below.</>}
            {job.status === 'failed' && <span className="err">{job.error}</span>}
          </p>
          {job.errors.length > 0 && (
            <div className="notice warn an-state"><b>{job.errors.length} {job.errors.length === 1 ? 'part' : 'parts'} could not be planned:</b>
              <ul>{job.errors.slice(0, 5).map((e, i) => <li key={i}>{e.part}: {e.error}</li>)}</ul></div>
          )}
          {(done || job.cluster_count > 0) && (
            <>
              <div className="an-job-stats">
                <div><span>Clusters</span><b>{fmt(job.cluster_count)}</b></div>
                <div><span>Water bodies clustered</span><b>{fmt(job.clustered)}</b></div>
                <div><span>Not clustered</span><b>{fmt(job.unclustered)}</b></div>
                <div><span>Area in clusters</span><b>{fmt(job.area_acres, job.area_acres >= 100 ? 0 : 1)} acres</b></div>
                <div><span>Average size</span><b>{job.cluster_count ? fmt(job.clustered / job.cluster_count, 1) : '—'}</b></div>
              </div>
              {job.unclustered > 0 && <p className="hint">Not clustered: too few neighbours within the distance, cut off by a size / width limit, or in a group below the minimum combined area. Open the plan to see each one.</p>}
              {job.outside > 0 && <p className="hint">{fmt(job.outside)} water bodies lie outside every mapped district and are not planned.</p>}
              {job.plan_id && (
                <div className="an-job-acts">
                  <button type="button" className="small" onClick={() => onShowPlan(job.plan_id)}>Show on map</button>
                  <Link className="btn small primary" to={`/clusters?plan=${job.plan_id}`}>Open in Cluster Planning</Link>
                  <button type="button" className="small" disabled={!!saving} onClick={() => download('csv', 'clusters.csv')}>{saving === 'csv' ? 'Preparing…' : 'Download CSV'}</button>
                  <button type="button" className="small" disabled={!!saving} onClick={() => download('geojson', 'clusters.geojson')}>{saving === 'geojson' ? 'Preparing…' : 'Download GeoJSON'}</button>
                  <button type="button" className="small" disabled={!!saving} onClick={() => download('village_sheet', 'villages.xlsx')}>{saving === 'village_sheet' ? 'Preparing…' : 'Village sheet (Excel)'}</button>
                </div>
              )}
              {job.plan_id && <p className="hint">Saved as a draft cluster plan: approve it, assign clusters to field workers and plan visit routes in Cluster Planning.</p>}
            </>
          )}
        </div>
      )}

      <div className="an-history">
        <h3>Earlier jobs</h3>
        {history.error && <p className="hint err">{history.error}</p>}
        {history.data && !history.data.length && <p className="hint">No cluster jobs yet. The ones you generate are listed here, and can be reopened.</p>}
        {history.data && history.data.length > 0 && (
          <div className="tbl-wrap"><table>
            <thead><tr><th>Name</th><th>Status</th><th className="r">Clusters</th><th className="r">Water bodies</th><th>Started</th><th /></tr></thead>
            <tbody>{history.data.map(j => (
              <tr key={j.id} className={job?.id === j.id ? 'sel' : ''}>
                <td><b>{j.name}</b>{j.criteria && <div className="small muted">{j.criteria}</div>}</td>
                <td><span className={'badge ' + STATUS[j.status].cls}>{STATUS[j.status].text}</span>
                  {(j.status === 'running' || j.status === 'queued') && <span className="small muted"> {j.progress.percent}%</span>}</td>
                <td className="r num">{fmt(j.cluster_count)}</td><td className="r num">{fmt(j.input_count)}</td>
                <td className="small">{fmtDate(j.created_at)}</td>
                <td className="r"><button type="button" className="small" disabled={active && j.id !== job?.id} onClick={() => open(j)}>
                  {j.status === 'running' || j.status === 'queued' ? 'Resume' : 'Open'}</button></td>
              </tr>))}</tbody>
          </table></div>
        )}
      </div>
    </div>
  );
}
