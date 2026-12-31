import { Fragment, useEffect, useState } from 'react';
import { Skeleton, SkeletonTable } from '../components/Skeleton';
import AnalyticsStatusCard from '../components/AnalyticsStatusCard';
import StatePacksPanel from '../components/StatePacksPanel';
import { Link, useSearchParams } from 'react-router-dom';
import { exportFiltered } from '../lib/download';
import { api, apiRaw } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmt, fmtBytes, fmtDate, label } from '../lib/format';
import type { Dataset } from '../lib/types';
import { loadMeta, useApi } from '../lib/useApi';

export default function Admin() {
  const { can } = useAuth();
  const [sp, setSp] = useSearchParams();
  const tab = sp.get('tab') ?? 'datasets';
  return (
    <div className="page">
      <div className="page-title">
        <h1>Admin</h1>
        <div className="seg" role="tablist">
          {[['datasets', 'Datasets'], ['states', 'State data'], ['users', 'Users'], ['settings', 'GIS settings']].map(([k, l]) => (
            <button key={k} role="tab" aria-pressed={tab === k} onClick={() => setSp({ tab: k })}>{l}</button>
          ))}
        </div>
        <span className="spacer" />
        {can('admin') && <Link className="btn primary" to="/upload">Upload data</Link>}
      </div>
      {tab === 'datasets' && <Datasets focus={Number(sp.get('dataset')) || null} />}
      {tab === 'states' && <StatePacksPanel />}
      {tab === 'users' && <Users />}
      {tab === 'settings' && <Settings />}
    </div>
  );
}

function Datasets({ focus }: { focus: number | null }) {
  const { can } = useAuth();
  const [showDeleted, setShowDeleted] = useState(false);
  const list = useApi<Dataset[]>(`/datasets?include_deleted=${showDeleted}`);
  const [open, setOpen] = useState<number | null>(focus);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const patch = async (d: Dataset, body: any) => { await api(`/datasets/${d.id}`, { method: 'PATCH', json: body }); list.reload(); loadMeta(true); };
  const del = async (d: Dataset) => {
    if (!confirm(`Delete the features of “${d.name}” (${fmt(d.feature_count)} features)?\n\nThe dataset's metadata and import log are kept.`)) return;
    setBusy(`del${d.id}`);
    try { const r = await api<any>(`/datasets/${d.id}`, { method: 'DELETE' }); setMsg(`Deleted ${fmt(r.deleted_features)} features. Metadata retained.`); list.reload(); loadMeta(true); }
    catch (e: any) { setMsg(e.message); } finally { setBusy(null); }
  };
  const reprocess = async (d: Dataset) => {
    setBusy(`re${d.id}`); let after = 0, done = 0;
    try {
      for (;;) {
        const r = await api<any>(`/datasets/${d.id}/reprocess`, { method: 'POST', json: { after_id: after, limit: 1500 } });
        done += r.processed;
        setMsg(`Reprocessing “${d.name}”: ${fmt(done)} done${r.remaining ? `, ${fmt(r.remaining)} remaining` : ''}…`);
        if (r.done) break;
        after = r.next_after_id;
      }
      setMsg(`Reprocessed “${d.name}”.${['admin', 'road'].includes(d.category) ? ' Now recompute water bodies (GIS settings tab) so they use this layer.' : ''}`);
      list.reload();
    } catch (e: any) { setMsg(e.message); } finally { setBusy(null); }
  };
  const exportDs = async (d: Dataset) => {
    setBusy(`ex${d.id}`);
    try {
      if (d.category === 'waterbody') await exportFiltered({ datasets: [d.id] }, 'geojson', (a, b) => setMsg(`Exporting ${fmt(a)} / ${fmt(b)}…`), d.name.replace(/\W+/g, '_'));
      else {
        const parts: string[] = []; let after = 0;
        for (;;) {
          const r = await apiRaw(`/datasets/${d.id}/features.geojson?after_id=${after}&limit=3000`);
          const fc = await r.json(); parts.push(...fc.features.map((f: any) => JSON.stringify(f)));
          setMsg(`Exporting ${fmt(parts.length)} features…`);
          if (r.headers.get('X-Export-Done') === '1') break;
          after = Number(r.headers.get('X-Export-Next'));
        }
        const blob = new Blob(['{"type":"FeatureCollection","features":[', parts.join(','), ']}'], { type: 'application/geo+json' });
        const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `${d.name.replace(/\W+/g, '_')}.geojson`; a.click();
      }
      setMsg(null);
    } catch (e: any) { setMsg(e.message); } finally { setBusy(null); }
  };

  return (
    <div className="card">
      <div className="hd"><b>{list.data ? `${list.data.length} datasets` : <Skeleton w={110} h={16} />}</b>
        <span style={{ flex: 1 }} />
        <label className="check small"><input type="checkbox" checked={showDeleted} onChange={e => setShowDeleted(e.target.checked)} /> Show deleted</label>
      </div>
      <div className="bd">
        {msg && <p className="notice info">{msg}</p>}
        {list.error && <p className="notice error">{list.error}</p>}
        {!list.data && !list.error && <SkeletonTable rows={6} cols={6} />}
        <div className="tbl-wrap" hidden={!list.data}>
          <table>
            <thead><tr><th>Dataset</th><th>Layer</th><th className="r">Features</th><th>Geometry</th><th>CRS</th><th>Uploaded</th><th>Status</th><th>Active</th><th /></tr></thead>
            <tbody>
              {list.data?.map(d => (
                <Fragment key={d.id}>
                  <tr className={open === d.id ? 'sel' : ''}>
                    <td><b>{d.name}</b><div className="small muted">{d.source ?? '—'}{d.source_agency ? ` · ${d.source_agency}` : ''}</div>
                      <div className="small muted">{d.file_name} {d.file_size_bytes ? `· ${fmtBytes(d.file_size_bytes)}` : ''}</div></td>
                    <td>{d.category === 'admin' ? `Admin (${d.admin_level})` : label(d.category)}</td>
                    <td className="r">{fmt(d.feature_count)}</td>
                    <td className="small">{d.geometry_types?.join(', ') ?? '—'}</td>
                    <td className="small">{d.original_crs ?? '—'}</td>
                    <td className="small">{fmtDate(d.created_at)}<div className="muted">{d.created_by ?? 'CLI'}</div></td>
                    <td><span className={`badge ${d.status === 'processed' ? 'good' : d.status === 'failed' ? 'bad' : d.status === 'deleted' ? 'gray' : 'warn'}`}>{d.status}</span></td>
                    <td>{can('admin') && d.status !== 'deleted' ? (
                      <label className="check"><input type="checkbox" checked={d.is_active} onChange={e => patch(d, { is_active: e.target.checked })} aria-label="Active" />{d.is_active ? 'Active' : 'Off'}</label>
                    ) : (d.is_active ? 'Active' : '—')}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <button className="small" onClick={() => setOpen(open === d.id ? null : d.id)}>{open === d.id ? 'Hide' : 'Log'}</button>{' '}
                      {d.status !== 'deleted' && <button className="small" disabled={!!busy} onClick={() => exportDs(d)}>Export</button>}{' '}
                      {can('admin') && d.status !== 'deleted' && <button className="small" disabled={!!busy} onClick={() => reprocess(d)}>Reprocess</button>}{' '}
                      {can('admin') && d.status !== 'deleted' && <button className="small danger" disabled={!!busy} onClick={() => del(d)}>Delete</button>}
                    </td>
                  </tr>
                  {open === d.id && <tr><td colSpan={9}><DatasetLog id={d.id} /></td></tr>}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function DatasetLog({ id }: { id: number }) {
  const ds = useApi<any>(`/datasets/${id}`);
  const [level, setLevel] = useState('');
  const logs = useApi<any[]>(`/datasets/${id}/logs?limit=500${level ? `&level=${level}` : ''}`);
  const j = ds.data?.jobs?.[0];
  const q = ds.data?.quality;
  return (
    <div style={{ padding: '6px 0' }}>
      {j && (
        <div className="report-grid">
          <div className="kpi"><div className="k">Detected</div><div className="v">{fmt(j.features_detected)}</div></div>
          <div className="kpi"><div className="k">Inserted</div><div className="v">{fmt(j.features_inserted)}</div></div>
          <div className="kpi"><div className="k">Valid</div><div className="v">{fmt(j.valid_geometries)}</div></div>
          <div className="kpi"><div className="k">Repaired</div><div className="v">{fmt(j.repaired_geometries)}</div></div>
          <div className="kpi"><div className="k">Failed</div><div className="v">{fmt(j.failed_geometries + j.empty_geometries)}</div></div>
          <div className="kpi"><div className="k">Duplicate IDs</div><div className="v">{fmt(j.duplicate_ids)}</div></div>
        </div>
      )}
      {q && (
        <p className="hint">Quality: {fmt(q.cross_boundary)} cross an admin boundary · {fmt(q.unassigned)} outside all mapped units ·
          {' '}{fmt(q.assigned_nearest)} assigned to the nearest unit · {fmt(q.no_road_distance)} without road distance ·
          calculated area {fmt(q.calc_area_ha, 0)} ha vs source {fmt(q.source_area_ha, 0)} ha.</p>
      )}
      <div className="row" style={{ margin: '8px 0' }}>
        <select value={level} onChange={e => setLevel(e.target.value)} style={{ maxWidth: 200 }} aria-label="Log level">
          <option value="">All messages</option><option value="error">Errors</option><option value="warning">Warnings (repairs, duplicates)</option><option value="info">Info</option>
        </select>
      </div>
      <div style={{ maxHeight: 260, overflowY: 'auto' }}>
        <table><thead><tr><th>Level</th><th>Feature</th><th>Message</th><th>Time</th></tr></thead>
          <tbody>{logs.data?.map(l => (
            <tr key={l.id}><td><span className={`badge ${l.level === 'error' ? 'bad' : l.level === 'warning' ? 'warn' : 'gray'}`}>{l.level}</span></td>
              <td className="small">{l.feature_ref ?? '—'}</td><td className="small">{l.message}</td><td className="small muted">{new Date(l.created_at).toLocaleString('en-IN')}</td></tr>
          ))}</tbody></table>
        {logs.data?.length === 0 && <p className="hint">No messages.</p>}
      </div>
    </div>
  );
}

function Users() {
  const { can, user: me } = useAuth();
  const users = useApi<any[]>('/users');
  const [f, setF] = useState({ email: '', full_name: '', role: 'field', password: '' });
  const [err, setErr] = useState<string | null>(null);
  const add = async () => {
    setErr(null);
    try { await api('/users', { method: 'POST', json: f }); setF({ email: '', full_name: '', role: 'field', password: '' }); users.reload(); }
    catch (e: any) { setErr(e.message); }
  };
  const patch = async (id: number, body: any) => { try { await api(`/users/${id}`, { method: 'PATCH', json: body }); users.reload(); } catch (e: any) { alert(e.message); } };
  if (!can('admin')) return <p className="notice">Only admins can manage users.</p>;
  return (
    <div className="grid2">
      <div className="card">
        <div className="hd"><h2>Users</h2></div>
        <div className="bd tbl-wrap">
          <table><thead><tr><th>Name</th><th>Role</th><th className="r">Open tasks</th><th>Last login</th><th /></tr></thead>
            <tbody>{users.data?.map(u => (
              <tr key={u.id}><td>{u.full_name || '—'}<div className="small muted">{u.email}</div></td>
                <td><select value={u.role} disabled={u.id === me?.id} onChange={e => patch(u.id, { role: e.target.value })} style={{ width: 'auto' }}>
                  {['admin', 'analyst', 'field'].map(r => <option key={r} value={r}>{label(r)}</option>)}</select></td>
                <td className="r">{fmt(u.open_assignments)}</td>
                <td className="small">{u.last_login_at ? fmtDate(u.last_login_at) : 'never'}</td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  <button className="small" disabled={u.id === me?.id} onClick={() => patch(u.id, { is_active: !u.is_active })}>{u.is_active ? 'Disable' : 'Enable'}</button>{' '}
                  <button className="small" onClick={() => { const p = prompt('New password (min 8 characters)'); if (p) patch(u.id, { password: p }); }}>Reset password</button>
                </td></tr>
            ))}</tbody></table>
        </div>
      </div>
      <div className="card">
        <div className="hd"><h2>Add a user</h2></div>
        <div className="bd">
          <label className="field" htmlFor="u-name">Full name</label><input id="u-name" type="text" value={f.full_name} onChange={e => setF({ ...f, full_name: e.target.value })} />
          <label className="field" htmlFor="u-email">Email</label><input id="u-email" type="email" value={f.email} onChange={e => setF({ ...f, email: e.target.value })} />
          <label className="field" htmlFor="u-role">Role</label>
          <select id="u-role" value={f.role} onChange={e => setF({ ...f, role: e.target.value })}>
            <option value="field">Field Worker — assigned water bodies, surveys, photos</option>
            <option value="analyst">GIS Analyst — view, filter, analyse, export, assign</option>
            <option value="admin">Admin — upload & manage data and users</option>
          </select>
          <label className="field" htmlFor="u-pw">Initial password</label><input id="u-pw" type="password" autoComplete="new-password" value={f.password} onChange={e => setF({ ...f, password: e.target.value })} />
          {err && <p className="hint err">{err}</p>}
          <button className="primary" style={{ marginTop: 12 }} disabled={!f.email || f.password.length < 8} onClick={add}>Add user</button>
          <p className="hint">Share the password with the person directly; they cannot change it themselves yet.</p>
        </div>
      </div>
    </div>
  );
}

function Settings() {
  const { can } = useAuth();
  const [meta, setMeta] = useState<any>(null);
  const [prog, setProg] = useState<string | null>(null);
  useEffect(() => { loadMeta().then(setMeta); }, []);
  const recompute = async () => {
    let after = 0, done = 0;
    try {
      for (;;) {
        const r = await api<any>('/water-bodies/recompute', { method: 'POST', json: { after_id: after, limit: 1500 } });
        done += r.processed;
        setProg(`${fmt(done)} water bodies recomputed${r.remaining ? `, ${fmt(r.remaining)} remaining…` : '. Finished.'}`);
        if (r.done) break;
        after = r.next_after_id;
      }
    } catch (e: any) { setProg(`Stopped: ${e.message}`); }
  };
  return (
    <div className="grid2">
      <div className="card"><div className="hd"><h2>CRS & analysis settings</h2></div>
        <div className="bd">
          <dl className="dl">{meta && Object.entries(meta.settings).map(([k, v]: any) => <Fragment key={k}><dt>{k}</dt><dd>{v.value}<div className="small muted">{v.description}</div></dd></Fragment>)}</dl>
          <p className="hint">These live in the database table app_setting. Change them with SQL, then recompute.</p>
        </div></div>
      <div className="card"><div className="hd"><h2>Recompute derived fields</h2></div>
        <div className="bd">
          <p>Recalculates area, district/block/village assignment, cross-boundary splits and road distances for every water body.
            Run this after uploading new boundaries or roads. Source values are never changed.</p>
          <button className="primary" disabled={!can('admin') || (!!prog && !prog.includes('Finished') && !prog.startsWith('Stopped'))} onClick={recompute}>Recompute all water bodies</button>
          {prog && <p className="hint">{prog}</p>}
          <p className="hint">For very large datasets, running <code>tools/compute_derived.py</code> on the office computer is faster.</p>
        </div></div>
      <div style={{ gridColumn: '1 / -1' }}><AnalyticsStatusCard /></div>
    </div>
  );
}
