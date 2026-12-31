import { Link } from 'react-router-dom';
import { SkeletonLines } from '../components/Skeleton';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmt, label } from '../lib/format';
import type { Dataset } from '../lib/types';
import { loadMeta, useApi } from '../lib/useApi';

const GROUPS: [string, string[]][] = [
  ['Administrative', ['admin']],
  ['Water', ['waterbody', 'river', 'stream', 'canal', 'dam', 'wetland']],
  ['Infrastructure', ['road', 'railway', 'settlement', 'school']],
  ['Jaljeevika', ['field_visit', 'other']],
];

/** Layer management: each source stays a separate layer with its own metadata. */
export default function Layers() {
  const { can } = useAuth();
  const list = useApi<Dataset[]>('/datasets');
  const toggle = async (d: Dataset) => { await api(`/datasets/${d.id}`, { method: 'PATCH', json: { is_active: !d.is_active } }); list.reload(); loadMeta(true); };
  const setMinZoom = async (d: Dataset, z: number) => { await api(`/datasets/${d.id}`, { method: 'PATCH', json: { style: { ...d.style, min_zoom: z } } }); list.reload(); };

  return (
    <div className="page">
      <div className="page-title"><h1>Layer Management</h1><span className="spacer" />
        {can('admin') && <Link className="btn primary" to="/upload">Add a layer</Link>}</div>
      <p className="hint" style={{ marginTop: -8, marginBottom: 16 }}>
        Every uploaded source is kept as its own layer — NWIC water bodies, boundaries, roads and Jaljeevika data are never merged.
        Turning a layer off removes it from the map and from all statistics. Use the <b>Layers</b> button on the map to show or hide layers for yourself.
      </p>
      {list.error && <p className="notice error">{list.error}</p>}
      <div className="grid2">
        {GROUPS.map(([title, cats]) => (
          <div className="card" key={title}>
            <div className="hd"><h2>{title}</h2></div>
            <div className="bd">
              {cats.map(c => {
                const ds = list.data?.filter(d => d.category === c) ?? [];
                return (
                  <div key={c} style={{ marginBottom: 12 }}>
                    <h3>{c === 'admin' ? 'States, districts, blocks, panchayats, villages' : label(c)}</h3>
                    {!list.data && !list.error && <SkeletonLines n={2} last="40%" />}
                    {list.data && !ds.length && <p className="hint">No layer yet.{can('admin') && <> <Link to="/upload">Upload one</Link></>}</p>}
                    {ds.map(d => (
                      <div key={d.id} className="row" style={{ alignItems: 'center', padding: '6px 0', borderBottom: '1px solid #E8EDEB' }}>
                        <div>
                          <b>{d.name}</b> <span className="muted small">· {fmt(d.feature_count)} features{d.admin_level ? ` · ${d.admin_level}` : ''}</span>
                          <div className="small muted">{d.source ?? '—'} {d.source_agency ? `· ${d.source_agency}` : ''}</div>
                        </div>
                        {!['waterbody', 'admin'].includes(c) && (
                          <select className="auto" style={{ width: 'auto' }} aria-label="Visible from zoom" value={d.style?.min_zoom ?? (c === 'road' ? 5 : 0)}
                                  disabled={!can('admin')} onChange={e => setMinZoom(d, Number(e.target.value))}>
                            {[0, 5, 8, 10, 12].map(z => <option key={z} value={z}>from zoom {z}</option>)}
                          </select>
                        )}
                        <label className="check auto"><input type="checkbox" disabled={!can('admin')} checked={d.is_active} onChange={() => toggle(d)} />{d.is_active ? 'On' : 'Off'}</label>
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
