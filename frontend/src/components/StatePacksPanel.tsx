import { useEffect, useState } from 'react';
import { useAuth } from '../lib/auth';
import { fmt, fmtBytes, fmtDate } from '../lib/format';
import { sites } from '../lib/sites';
import { SkeletonTable } from './Skeleton';
import { jobError, loadPackList, runningJob, startJob, useJobs, type PackList } from './StateLoader';

const STATUS: Record<string, [string, string]> = {
  loaded: ['Loaded', 'good'], unloaded: ['Available (not loaded)', 'gray'], loading: ['Loading…', 'info'],
  unloading: ['Unloading…', 'warn'],
};

/** Admin → State data: every state, its pack and whether it is loaded; build / load / unload. */
export default function StatePacksPanel() {
  const { can } = useAuth();
  const [list, setList] = useState<PackList | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const refresh = () => loadPackList(true).then(setList).catch(e => setErr(e.message));
  useEffect(() => { refresh(); }, []);
  useJobs();
  const work = list?.states.map(s => runningJob(s.id)).find(Boolean);

  // runs on even if this page is left (StateLoader.tsx, startJob); the table refreshes when it ends
  const act = (id: number, action: 'build' | 'load' | 'unload', confirmText?: string) => {
    if (confirmText && !confirm(confirmText)) return;
    setErr(null);
    startJob(id, action, true).done.catch(() => undefined).finally(refresh);
  };

  if (!list) return err ? <p className="notice error">{err}</p> : <div className="card"><div className="bd"><SkeletonTable rows={4} cols={6} /></div></div>;
  const pctUsed = Math.min(100, (100 * list.db_mb) / list.budget_mb);
  return (
    <div className="card">
      <div className="hd"><h2>State data</h2><span className="spacer" />
        <span className="small muted">database {fmt(list.db_mb)} MB of {fmt(list.budget_mb)} MB budget</span></div>
      <div className="bd">
        <div className="progress" style={{ marginBottom: 12 }} title="Database size / budget"><i style={{ width: `${pctUsed}%` }} /></div>
        <p className="hint" style={{ marginTop: 0 }}>
          Every state stays available as a <b>pack</b> (compressed file in storage). Only states in use are loaded into the
          database; when space runs short the least recently used state is unloaded automatically. Water bodies with surveys,
          interventions, assignments or plans are never removed. Build a pack after importing or changing a state’s data.
        </p>
        {err && <p className="notice error">{err}</p>}
        <div className="tbl-wrap"><table>
          <thead><tr><th>State</th><th>Status</th><th className="r">Water bodies</th><th>Pack</th><th className="r">Space when loaded</th>
            <th>Last used</th><th /></tr></thead>
          <tbody>{list.states.map(s => {
            const [lbl, cls] = STATUS[s.status] ?? [s.status, 'gray'];
            const mine = work?.id === s.id;
            const failed = jobError(s.id);
            const other = sites.elsewhere(s.id);
            return (
              <tr key={s.id}>
                <td><b>{s.name}</b><div className="small muted">{s.datasets.length} datasets</div></td>
                <td><span className={`badge ${cls}`}>{lbl}</span>{failed && <div className="small err">{failed}</div>}</td>
                <td className="r">{fmt(s.status === 'loaded' ? s.waterbodies_in_db : s.waterbodies_in_pack)}</td>
                <td className="small">{s.has_pack ? <>{fmtBytes(s.pack_bytes)} · {fmtDate(s.pack_built_at)}</> : <span className="muted">not built</span>}</td>
                <td className="r">{s.est_db_mb ? `${fmt(s.est_db_mb)} MB` : '—'}</td>
                <td className="small">{fmtDate(s.last_used)}</td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  {other ? <a className="small" href={`${other.url.replace(/\/+$/, '')}/?state=${s.id}`}>on its own site ↗</a>
                    : mine && work ? <span className="small">{work.msg ?? 'Starting…'}</span> : can('admin') && <>
                    {s.status === 'loaded' && <button className="small" disabled={!!work}
                      onClick={() => act(s.id, 'build')}>{s.has_pack ? 'Rebuild pack' : 'Build pack'}</button>}{' '}
                    {s.status !== 'loaded' && s.has_pack && <button className="small primary" disabled={!!work}
                      onClick={() => act(s.id, 'load')}>Load</button>}{' '}
                    {s.status === 'loaded' && s.has_pack && <button className="small" disabled={!!work}
                      onClick={() => act(s.id, 'unload', `Unload ${s.name}? Its data stays in the pack and can be loaded again; field work is kept.`)}>Unload</button>}
                  </>}
                </td>
              </tr>
            );
          })}</tbody>
        </table></div>
      </div>
    </div>
  );
}
