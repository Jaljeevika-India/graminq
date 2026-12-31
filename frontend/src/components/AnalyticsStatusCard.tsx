import { useState } from 'react';
import { LEVEL_INFO, type AnalyticsStatus, type Level } from '../lib/analytics';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmt, fmtDate } from '../lib/format';
import { useApi } from '../lib/useApi';

const KIND: Record<string, string> = {
  locations: 'Location tables', tile: 'Location map tiles', eligible: 'Eligible-location counts (live)',
  refresh: 'Summary rebuilds', 'cluster-part': 'Cluster job parts',
};
const ms = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${n} ms`);

/** What the Dashboard's counting is doing: is the pre-aggregated summary current, how big is it, and how long do its
 *  queries take (this server's last requests: a serverless instance keeps its own). Admins can rebuild it. */
export default function AnalyticsStatusCard() {
  const { can } = useAuth();
  const st = useApi<AnalyticsStatus>('/analytics/status');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const rebuild = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await api<{ ms: number; rows: number | null }>('/analytics/refresh', { method: 'POST' });
      setMsg(`Rebuilt in ${ms(r.ms)}${r.rows ? ` (${fmt(r.rows)} locations)` : ''}.`);
      st.reload();
    } catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  };
  const d = st.data;
  const kinds = d ? Object.entries(d.timings.by_kind) : [];
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="hd"><h2>Dashboard analytics</h2>
        <span className="spacer" style={{ flex: 1 }} />
        {d && <span className={'badge ' + (d.summary.fresh ? 'good' : 'warn')}>{d.summary.fresh ? 'Counts up to date' : 'Counts out of date: counted live'}</span>}
      </div>
      <div className="bd">
        {st.error && <p className="hint err">{st.error}</p>}
        {!d && !st.error && <p className="hint">Loading…</p>}
        {d && (
          <>
            <p>The Dashboard answers "which villages, blocks or districts hold at least N water bodies or A acres" from a pre-aggregated summary
              (one row per location). Any change to water bodies or boundaries marks it out of date; until it is rebuilt, counts come
              from the water bodies themselves, which is slower but never wrong. Surveys do not change it.</p>
            <dl className="dl">
              <dt>Summary built</dt><dd>{d.summary.built_at ? fmtDate(d.summary.built_at) : 'not yet'}{d.summary.build_ms != null && <span className="muted small"> · took {ms(d.summary.build_ms)}</span>}</dd>
              <dt>Locations in it</dt>
              <dd>{(['state', 'district', 'block', 'panchayat', 'village'] as Level[]).map(l => d.summary.by_level[l]
                ? <span key={l} style={{ marginRight: 14 }}>{fmt(d.summary.by_level[l].locations)} {LEVEL_INFO[l].many}</span> : null)}</dd>
              <dt>Gram panchayats</dt><dd>{d.panchayats_loaded ? 'Boundaries loaded' : 'No boundaries loaded: panchayats cannot be chosen or counted yet'}</dd>
              <dt>Query time limit</dt><dd>{ms(d.timeout_ms)} (a longer query stops and asks for narrower filters)</dd>
            </dl>
            {kinds.length > 0 ? (
              <div className="tbl-wrap"><table>
                <thead><tr><th>Query</th><th className="r">Requests</th><th className="r">Median</th><th className="r">95th percentile</th><th className="r">Slowest</th><th className="r">Slow (&gt; {ms(d.timings.slow_ms)})</th></tr></thead>
                <tbody>{kinds.map(([k, v]) => (
                  <tr key={k}><td>{KIND[k] ?? k}</td><td className="r num">{fmt(v.n)}</td><td className="r num">{ms(v.p50_ms)}</td><td className="r num">{ms(v.p95_ms)}</td>
                    <td className="r num">{ms(v.max_ms)}</td><td className="r num">{v.slow ? <b className="err">{v.slow}</b> : 0}</td></tr>))}</tbody>
              </table></div>
            ) : <p className="hint">No queries yet on this server since it started.</p>}
            <p className="hint">Timings cover the last {d.timings.samples} requests this server answered. Slow queries are also written to its log.</p>
          </>
        )}
        <div style={{ marginTop: 8, display: 'flex', gap: 8, alignItems: 'center' }}>
          <button className="primary" disabled={!can('admin') || busy} onClick={rebuild}
                  title={can('admin') ? undefined : 'Only an administrator can force a rebuild'}>{busy ? 'Rebuilding…' : 'Rebuild summary now'}</button>
          <button onClick={st.reload} disabled={st.loading}>Refresh</button>
          {msg && <span className="small">{msg}</span>}
        </div>
      </div>
    </div>
  );
}
