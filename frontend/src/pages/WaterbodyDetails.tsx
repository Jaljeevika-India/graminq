import { useEffect, useMemo, useState } from 'react';
import FarmerDetails, { type WbDetails } from '../components/FarmerDetails';
import { SkeletonPage } from '../components/Skeleton';
import { Link, useNavigate, useParams } from 'react-router-dom';
import MapView, { type BBox } from '../components/MapView';
import { api, apiRaw } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmt, fmtDate, fmtDist, fmtHa, label } from '../lib/format';
import type { User } from '../lib/types';
import { useApi } from '../lib/useApi';

export default function WaterbodyDetails() {
  const { id } = useParams();
  const nav = useNavigate();
  const { can } = useAuth();
  const wb = useApi<any>(`/water-bodies/${id}`);
  const surveys = useApi<any[]>(`/water-bodies/${id}/surveys`);
  const [surveyOpen, setSurveyOpen] = useState(false);
  const [fitKey] = useState(Date.now());
  const [saved, setSaved] = useState<WbDetails | undefined>(undefined);   // details just saved here
  const d = wb.data;

  const fitTo = useMemo(() => (d?.bbox ? { bbox: d.bbox as BBox, key: fitKey } : null), [d?.bbox, fitKey]);
  const sel = useMemo(() => (d ? { id: d.id, geometry: d.geometry } : null), [d]);

  if (wb.error) return <div className="page"><p className="notice error">{wb.error}</p><Link to="/">Back to map</Link></div>;
  if (!d) return <SkeletonPage />;

  const nav_url = `https://www.google.com/maps/dir/?api=1&destination=${d.lat},${d.lon}`;
  const attrs = Object.entries(d.original_attributes ?? {});

  return (
    <div className="page">
      <div className="page-title">
        <button className="ghost" onClick={() => nav(-1)}>← Back</button>
        <h1>Water body {d.id}</h1>
        <span className="badge">{d.source_type ?? 'Water body'}</span>
        <span className={`badge ${d.survey_status === 'surveyed' ? 'good' : d.survey_status === 'needs_verification' ? 'warn' : 'gray'}`}>{label(d.survey_status)}</span>
        {d.intervention_status !== 'none' && <span className="badge plum">{label(d.intervention_status)}</span>}
        <span className="spacer" />
        <button className="primary" onClick={() => setSurveyOpen(true)}>Start survey</button>
        <a className="btn" href={nav_url} target="_blank" rel="noopener">Open navigation</a>
      </div>

      <div className="grid2">
        <div className="card" style={{ overflow: 'hidden' }}>
          <div className="mini-map">
            <MapView compact tileQuery="" fitTo={fitTo} selectedWb={sel} selectionGeom={d.road_link} />
          </div>
          <div className="bd small muted">
            Highlighted: water body outline{d.road_link ? '; the shortest line to the nearest road' : ''}.
            Centre {d.lat?.toFixed(6)}, {d.lon?.toFixed(6)}
          </div>
        </div>

        <div className="card">
          <div className="hd"><h2>Summary</h2></div>
          <div className="bd">
            <dl className="dl">
              <dt>Water body ID</dt><dd>{d.id} <span className="muted">(source ID {d.source_id})</span></dd>
              <dt>Area</dt><dd>{fmtHa(d.analysis_area_ha)} <span className="tag-der">derived</span>
                {d.source_area_ha != null && <span className="muted small"> · source says {fmtHa(d.source_area_ha)}</span>}</dd>
              <dt>Type</dt><dd>{d.source_type ?? '—'} <span className="tag-src">source</span></dd>
              <dt>Village</dt><dd>{d.village ?? 'Outside mapped villages'} {d.village_code && <span className="muted">({d.village_code})</span>}</dd>
              {d.panchayat && <><dt>Panchayat</dt><dd>{d.panchayat}</dd></>}
              <dt>Block</dt><dd>{d.block ?? '—'}</dd>
              <dt>District</dt><dd>{d.district ?? '—'}</dd>
              <dt>Coordinates</dt><dd>{d.lat?.toFixed(6)}, {d.lon?.toFixed(6)}</dd>
              <dt>Nearest road</dt><dd>{d.road_dist_m != null ? `${fmtDist(d.road_dist_m)}${d.road_class ? ` · ${d.road_class}` : ''}${d.road_name ? ` · ${d.road_name}` : ''}${d.road_ref ? ` (${d.road_ref})` : ''}` : 'No road nearby, or no road layer loaded for this area'}</dd>
              <dt>Source</dt><dd>{d.source ?? d.dataset_name} {d.source_agency && <span className="muted">· {d.source_agency}</span>}</dd>
              <dt>Source date</dt><dd>{fmtDate(d.source_date)}</dd>
              <dt>Survey status</dt><dd>{label(d.survey_status)} <span className="tag-jj">Jaljeevika</span></dd>
              <dt>Intervention</dt><dd>{label(d.intervention_status)}</dd>
            </dl>
            {can('admin', 'analyst') && <StatusEditor d={d} onDone={wb.reload} />}
          </div>
        </div>
      </div>

      <div style={{ marginTop: 16 }}>
        <FarmerDetails wbId={d.id} value={saved ?? d.details ?? null} onSaved={setSaved} />
      </div>

      <div className="grid2" style={{ marginTop: 16 }}>
        <div className="card">
          <div className="hd"><h2>Derived by the application</h2><span className="tag-der">derived</span></div>
          <div className="bd">
            <dl className="dl">
              <dt>Calculated area</dt><dd>{fmt(d.calc_area_ha, 4)} ha</dd>
              <dt>Perimeter</dt><dd>{fmt(d.calc_perimeter_m, 0)} m</dd>
              <dt>Admin assignment</dt><dd>{d.admin_assign_method === 'rep_point' ? 'Representative point inside polygon' : d.admin_assign_method === 'nearest' ? 'Nearest unit (point fell in a boundary gap)' : 'Not inside any mapped unit'}</dd>
              <dt>Crosses boundary</dt><dd>{d.cross_boundary_flag ? ['district', 'block', 'panchayat', 'village'].filter(l => d[`cross_${l}`]).join(', ') : 'No'}</dd>
              <dt>Geometry</dt><dd>{d.geometry_type}{d.geom_was_invalid ? ` · repaired with ${d.geom_repair_method} (${d.geom_invalid_reason})` : ' · valid as supplied'}</dd>
              <dt>Computed at</dt><dd>{d.derived_at ? new Date(d.derived_at).toLocaleString('en-IN') : '—'}</dd>
            </dl>
            {d.splits?.length > 0 && (
              <>
                <h3 style={{ margin: '14px 0 6px' }}>Area allocation across boundaries</h3>
                <table><thead><tr><th>Level</th><th>Unit</th><th className="r">Area (ha)</th></tr></thead>
                  <tbody>{d.splits.map((s: any) => <tr key={s.admin_unit_id}><td>{label(s.level)}</td><td>{s.name}</td><td className="r">{fmt(s.area_ha, 3)}</td></tr>)}</tbody></table>
                <p className="hint">Counted once, in {d.village ?? d.block}. Its area is shared between the areas it touches.</p>
              </>
            )}
          </div>
        </div>

        <div className="card">
          <div className="hd"><h2>Original source attributes</h2><span className="tag-src">source</span></div>
          <div className="bd tbl-wrap" style={{ maxHeight: 360, overflowY: 'auto' }}>
            <p className="hint" style={{ marginTop: 0 }}>Dataset: {d.dataset_name}. Kept exactly as imported.</p>
            <table><tbody>{attrs.map(([k, v]) => <tr key={k}><td className="muted">{k}</td><td>{v === null || v === '' ? '—' : String(v)}</td></tr>)}</tbody></table>
          </div>
        </div>
      </div>

      <div className="grid2" style={{ marginTop: 16 }}>
        <div className="card">
          <div className="hd"><h2>Survey history</h2><span className="spacer" style={{ flex: 1 }} />
            <button className="small primary" onClick={() => setSurveyOpen(true)}>New survey</button></div>
          <div className="bd">
            {!surveys.data?.length && <p className="hint">Not surveyed yet.</p>}
            {surveys.data?.map(s => <SurveyCard key={s.id} s={s} />)}
          </div>
        </div>
        <div className="card">
          <div className="hd"><h2>Interventions & field assignments</h2></div>
          <div className="bd">
            <Interventions wbId={d.id} items={d.interventions} canEdit={can('admin', 'analyst')} onChange={wb.reload} />
            <h3 style={{ margin: '16px 0 6px' }}>Assigned to</h3>
            {d.assignments?.length ? (
              <table><tbody>{d.assignments.map((a: any) => <tr key={a.id}><td>{a.full_name || a.email}</td><td>{a.due_date ? `due ${fmtDate(a.due_date)}` : ''}</td><td><span className="badge gray">{a.status}</span></td></tr>)}</tbody></table>
            ) : <p className="hint">Not assigned.</p>}
            {can('admin', 'analyst') && <AssignBox wbId={d.id} onDone={wb.reload} />}
          </div>
        </div>
      </div>

      {surveyOpen && <SurveyForm wb={d} onClose={() => setSurveyOpen(false)} onSaved={() => { setSurveyOpen(false); wb.reload(); surveys.reload(); }} />}
    </div>
  );
}

function StatusEditor({ d, onDone }: { d: any; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const set = async (patch: any) => {
    setBusy(true);
    try { await api(`/water-bodies/${d.id}/status`, { method: 'PATCH', json: patch }); onDone(); } finally { setBusy(false); }
  };
  return (
    <div className="row" style={{ marginTop: 12 }}>
      <div><label className="field" htmlFor="ss">Survey status</label>
        <select id="ss" disabled={busy} value={d.survey_status} onChange={e => set({ survey_status: e.target.value })}>
          {['not_surveyed', 'surveyed', 'needs_verification'].map(s => <option key={s} value={s}>{label(s)}</option>)}
        </select></div>
      <div><label className="field" htmlFor="is">Intervention</label>
        <select id="is" disabled={busy} value={d.intervention_status} onChange={e => set({ intervention_status: e.target.value })}>
          {['none', 'required', 'in_progress', 'completed'].map(s => <option key={s} value={s}>{label(s)}</option>)}
        </select></div>
    </div>
  );
}

function Photo({ id }: { id: number }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let url: string | null = null;
    apiRaw(`/photos/${id}`).then(r => r.blob()).then(b => { url = URL.createObjectURL(b); setSrc(url); }).catch(() => undefined);
    return () => { if (url) URL.revokeObjectURL(url); };
  }, [id]);
  return src ? <a href={src} target="_blank" rel="noopener"><img src={src} alt="Survey photo" style={{ width: 96, height: 72, objectFit: 'cover', borderRadius: 6 }} /></a> : null;
}

function SurveyCard({ s }: { s: any }) {
  return (
    <div style={{ borderBottom: '1px solid var(--rule)', padding: '10px 0' }}>
      <b>{fmtDate(s.survey_date)}</b> <span className="muted">by {s.surveyor_name ?? '—'}</span>
      <dl className="dl small" style={{ marginTop: 6 }}>
        <dt>Water</dt><dd>{s.water_availability ?? '—'}{s.water_availability_months != null ? ` · ${s.water_availability_months} months/yr` : ''}</dd>
        <dt>Condition</dt><dd>{s.condition ?? '—'} · encroachment {s.encroachment ?? '—'}</dd>
        <dt>Desilting needed</dt><dd>{s.desilting_required == null ? '—' : s.desilting_required ? 'Yes' : 'No'}</dd>
        <dt>Potential</dt><dd>recharge {s.recharge_potential ?? '—'} · irrigation {s.irrigation_potential ?? '—'}</dd>
        <dt>Intervention</dt><dd>{s.intervention_required ? `Required${s.intervention_types?.length ? ': ' + s.intervention_types.join(', ') : ''}` : 'Not required'}</dd>
        {s.remarks && <><dt>Remarks</dt><dd>{s.remarks}</dd></>}
        {s.lat && <><dt>GPS</dt><dd>{s.lat.toFixed(6)}, {s.lon.toFixed(6)}{s.gps_accuracy_m ? ` (±${Math.round(s.gps_accuracy_m)} m)` : ''}</dd></>}
      </dl>
      {s.photos?.length > 0 && <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>{s.photos.map((p: any) => <Photo key={p.id} id={p.id} />)}</div>}
    </div>
  );
}

async function resizeImage(file: File, maxSide = 1600, quality = 0.8): Promise<Blob> {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
  return new Promise(res => c.toBlob(b => res(b!), 'image/jpeg', quality));
}

const INTERVENTION_TYPES = ['Desilting', 'Inlet/outlet repair', 'Bund strengthening', 'Recharge structure', 'Fencing / encroachment removal', 'Aquaculture support', 'Makhana cultivation'];

function SurveyForm({ wb, onClose, onSaved }: { wb: any; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState<any>({ survey_date: new Date().toISOString().slice(0, 10), water_availability: 'seasonal', intervention_types: [] });
  const [gps, setGps] = useState<{ lat: number; lon: number; acc: number } | null>(null);
  const [photos, setPhotos] = useState<File[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: string, v: any) => setF((x: any) => ({ ...x, [k]: v }));
  const locate = () => navigator.geolocation?.getCurrentPosition(
    p => setGps({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy }),
    e => setErr(`GPS: ${e.message}`), { enableHighAccuracy: true, timeout: 20000 });
  useEffect(locate, []);  // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async () => {
    setBusy(true); setErr(null);
    try {
      const body = { ...f, lat: gps?.lat, lon: gps?.lon, gps_accuracy_m: gps?.acc,
        water_availability_months: f.water_availability_months === '' || f.water_availability_months == null ? null : Number(f.water_availability_months) };
      for (const k of ['condition', 'encroachment', 'recharge_potential', 'irrigation_potential']) if (!body[k]) body[k] = null;
      const r = await api<{ id: number }>(`/water-bodies/${wb.id}/surveys`, { method: 'POST', json: body });
      for (const p of photos) {
        const fd = new FormData();
        fd.append('file', await resizeImage(p), p.name.replace(/\.\w+$/, '.jpg'));
        await api(`/surveys/${r.id}/photos`, { method: 'POST', body: fd });
      }
      onSaved();
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };

  const sel = (k: string, lab: string, opts: string[]) => (
    <div><label className="field" htmlFor={`sf-${k}`}>{lab}</label>
      <select id={`sf-${k}`} value={f[k] ?? ''} onChange={e => set(k, e.target.value || null)}>
        <option value="">—</option>{opts.map(o => <option key={o} value={o}>{o}</option>)}
      </select></div>
  );
  const yn = (k: string, lab: string) => (
    <div><label className="field" htmlFor={`sf-${k}`}>{lab}</label>
      <select id={`sf-${k}`} value={f[k] == null ? '' : f[k] ? 'y' : 'n'} onChange={e => set(k, e.target.value === '' ? null : e.target.value === 'y')}>
        <option value="">—</option><option value="y">Yes</option><option value="n">No</option>
      </select></div>
  );

  return (
    <div className="modal-back" role="dialog" aria-modal="true" aria-label="Field survey">
      <div className="modal">
        <div className="hd"><h2>Field survey · water body {wb.id}</h2><span style={{ flex: 1 }} /><button className="ghost" onClick={onClose} aria-label="Close">✕</button></div>
        <div className="bd">
          <p className="hint" style={{ marginTop: 0 }}>{wb.village ?? ''} {wb.block ? `· ${wb.block}` : ''} · {fmtHa(wb.analysis_area_ha)}</p>
          <div className="row">
            <div><label className="field" htmlFor="sf-date">Survey date</label><input id="sf-date" type="date" value={f.survey_date} onChange={e => set('survey_date', e.target.value)} /></div>
            <div><label className="field">GPS location</label>
              <button onClick={locate} style={{ width: '100%' }}>{gps ? `${gps.lat.toFixed(5)}, ${gps.lon.toFixed(5)} (±${Math.round(gps.acc)} m)` : 'Get my location'}</button></div>
          </div>
          <div className="row">
            {sel('water_availability', 'Current water availability', ['perennial', 'seasonal', 'dry', 'unknown'])}
            <div><label className="field" htmlFor="sf-m">Months with water</label>
              <input id="sf-m" type="number" min={0} max={12} value={f.water_availability_months ?? ''} onChange={e => set('water_availability_months', e.target.value)} /></div>
          </div>
          <div className="row">{sel('condition', 'Condition', ['good', 'fair', 'poor', 'degraded'])}{sel('encroachment', 'Encroachment', ['none', 'partial', 'severe'])}</div>
          <div className="row">{yn('desilting_required', 'Desilting required')}{yn('intervention_required', 'Intervention required')}</div>
          <div className="row">{sel('recharge_potential', 'Recharge potential', ['low', 'medium', 'high'])}{sel('irrigation_potential', 'Irrigation potential', ['low', 'medium', 'high'])}</div>
          {f.intervention_required && (
            <>
              <label className="field">Intervention types</label>
              <div className="chips">{INTERVENTION_TYPES.map(t => (
                <span key={t} className="chip" role="button" tabIndex={0} aria-pressed={f.intervention_types.includes(t)}
                      onClick={() => set('intervention_types', f.intervention_types.includes(t) ? f.intervention_types.filter((x: string) => x !== t) : [...f.intervention_types, t])}>{t}</span>
              ))}</div>
            </>
          )}
          <label className="field" htmlFor="sf-rem">Remarks</label>
          <textarea id="sf-rem" value={f.remarks ?? ''} onChange={e => set('remarks', e.target.value)} />
          <label className="field" htmlFor="sf-ph">Photos</label>
          <input id="sf-ph" type="file" accept="image/*" capture="environment" multiple onChange={e => setPhotos([...(e.target.files ?? [])])} />
          {photos.length > 0 && <p className="hint">{photos.length} {photos.length === 1 ? 'photo' : 'photos'} will be resized and uploaded.</p>}
          <label className="check" style={{ marginTop: 10 }}>
            <input type="checkbox" checked={!!f.needs_verification} onChange={e => set('needs_verification', e.target.checked)} />
            Mark as needing verification (unsure about the location or details)
          </label>
          {err && <p className="notice error">{err}</p>}
        </div>
        <div className="ft"><button onClick={onClose}>Cancel</button><button className="primary" disabled={busy} onClick={submit}>{busy ? 'Saving…' : 'Submit survey'}</button></div>
      </div>
    </div>
  );
}

function Interventions({ wbId, items, canEdit, onChange }: { wbId: number; items: any[]; canEdit: boolean; onChange: () => void }) {
  const [kind, setKind] = useState('');
  const add = async () => {
    if (!kind) return;
    await api(`/water-bodies/${wbId}/interventions`, { method: 'POST', json: { kind, status: 'planned' } });
    setKind(''); onChange();
  };
  const setStatus = async (iid: number, status: string) => {
    await api(`/interventions/${iid}`, { method: 'PATCH', json: { status, end_date: status === 'completed' ? new Date().toISOString().slice(0, 10) : null } });
    onChange();
  };
  return (
    <>
      {!items?.length && <p className="hint">No interventions recorded.</p>}
      {items?.length > 0 && (
        <table><tbody>{items.map(i => (
          <tr key={i.id}><td>{i.kind}</td><td className="small muted">{fmtDate(i.created_at)}</td>
            <td>{canEdit ? (
              <select value={i.status} onChange={e => setStatus(i.id, e.target.value)} style={{ width: 'auto' }}>
                {['planned', 'in_progress', 'completed', 'cancelled'].map(s => <option key={s}>{s}</option>)}
              </select>) : i.status}</td></tr>
        ))}</tbody></table>
      )}
      {canEdit && (
        <div className="row" style={{ marginTop: 8 }}>
          <select value={kind} onChange={e => setKind(e.target.value)}>
            <option value="">Plan an intervention…</option>{INTERVENTION_TYPES.map(t => <option key={t}>{t}</option>)}
          </select>
          <button className="auto" disabled={!kind} onClick={add}>Add</button>
        </div>
      )}
    </>
  );
}

function AssignBox({ wbId, onDone }: { wbId: number; onDone: () => void }) {
  const [users, setUsers] = useState<User[]>([]);
  const [uid, setUid] = useState('');
  useEffect(() => { api<User[]>('/users').then(u => setUsers(u.filter(x => x.role === 'field'))).catch(() => undefined); }, []);
  if (!users.length) return <p className="hint">Add field workers in Admin to assign surveys.</p>;
  return (
    <div className="row" style={{ marginTop: 8 }}>
      <select value={uid} onChange={e => setUid(e.target.value)} aria-label="Field worker">
        <option value="">Assign to field worker…</option>{users.map(u => <option key={u.id} value={u.id}>{u.full_name || u.email}</option>)}
      </select>
      <button className="auto" disabled={!uid} onClick={async () => {
        await api('/assignments', { method: 'POST', json: { user_id: Number(uid), waterbody_ids: [wbId] } }); setUid(''); onDone();
      }}>Assign</button>
    </div>
  );
}
