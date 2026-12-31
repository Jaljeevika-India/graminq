import { useState } from 'react';
import { fmt, fmtDist } from '../lib/format';
import { PRESETS, type GroupingValue } from './GroupingRules';
import { Spinner } from './Spinner';

/** What one run of the rules gives, for comparing settings side by side. */
export interface RunSummary { input_count: number; cluster_count: number; clustered: number; unclustered: number; route_m: number }

const same = (a: GroupingValue, b: GroupingValue) =>
  a.radius_m === b.radius_m && a.min_size === b.min_size && a.max_size === b.max_size && a.max_span_m === b.max_span_m
  && a.within === b.within && a.attach_m === b.attach_m;

/** "Compare settings": the ready-made rules (and yours) on the same water bodies, in one table, so a
 *  planner can see the trade-off (fewer clusters vs. more left out vs. longer routes) and pick one.
 *  Only the distance and sizes change; the width, boundary and left-over rules stay as set. */
export default function CompareRules({ value, run, onUse, disabled }: {
  value: GroupingValue; run: (list: GroupingValue[]) => Promise<RunSummary[]>; onUse: (v: GroupingValue) => void; disabled?: boolean;
}) {
  const [rows, setRows] = useState<{ label: string; v: GroupingValue; s: RunSummary }[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const go = async () => {
    const opts = PRESETS.map(p => ({ label: p.label, v: { ...value, ...p.v } }));
    if (!opts.some(o => same(o.v, value))) opts.unshift({ label: 'Your settings', v: value });
    setBusy(true); setErr(null);
    try {
      const res = await run(opts.map(o => o.v));
      setRows(opts.map((o, k) => ({ ...o, s: res[k] })));
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };

  return (
    <div className="compare">
      <div className="row" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
        <button className="auto" onClick={go} disabled={disabled || busy} aria-busy={busy}>
          {busy ? <><Spinner show /> Comparing…</> : rows ? 'Compare again' : 'Compare settings'}</button>
        <span className="small muted">How each ready-made rule groups these water bodies.</span>
      </div>
      {err && <p className="notice error">{err}</p>}
      {rows && (
        <div className="tbl-wrap" style={{ marginTop: 8 }}><table>
          <thead><tr><th>Setting</th><th className="r">Clusters</th><th className="r">In clusters</th><th className="r">Not clustered</th>
            <th className="r">Average size</th><th className="r">Average route</th><th /></tr></thead>
          <tbody>{rows.map(r => {
            const on = same(r.v, value);
            const pct = r.s.input_count ? (100 * r.s.clustered) / r.s.input_count : 0;
            return (
              <tr key={r.label} className={on ? 'sel' : ''}>
                <td><b>{r.label}</b><div className="small muted">{fmtDist(r.v.radius_m)} · {r.v.min_size}–{r.v.max_size ?? 'any'} per cluster</div></td>
                <td className="r">{fmt(r.s.cluster_count)}</td>
                <td className="r">{fmt(r.s.clustered)} <span className="small muted">({fmt(pct)}%)</span></td>
                <td className="r">{fmt(r.s.unclustered)}</td>
                <td className="r">{r.s.cluster_count ? fmt(r.s.clustered / r.s.cluster_count, 1) : '—'}</td>
                <td className="r">{r.s.cluster_count ? fmtDist(r.s.route_m / r.s.cluster_count) : '—'}</td>
                <td className="r">{on ? <span className="small muted">in use</span>
                  : <button className="small" onClick={() => onUse(r.v)}>Use this</button>}</td>
              </tr>
            );
          })}</tbody>
        </table></div>
      )}
    </div>
  );
}
