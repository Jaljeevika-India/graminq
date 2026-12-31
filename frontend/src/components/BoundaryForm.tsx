import { useMemo, useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { fmt, fmtAcres, fmtDate, fmtDist } from '../lib/format';
import { measure } from '../lib/geo';

/** A boundary drawn on the map (GET /boundaries): a water body missing from the NWIC layer, or a field, with fencing. */
export type Boundary = GeoJSON.Feature<GeoJSON.Polygon, {
  id: number; kind: 'waterbody' | 'field'; name: string | null; notes: string | null; fenced: boolean;
  fence_type: string | null; fence_height_m: number | null; post_spacing_m: number | null; gates: number | null;
  area_ha: number; perimeter_m: number; sides_m: number[] | null; posts: number | null;
  created_at: string; updated_at: string; created_by_name: string | null; updated_by_name: string | null;
}>;

export const KIND_LABEL = { waterbody: 'Water body (not on the map)', field: 'Field' } as const;
export const FENCE_TYPES: Record<string, string> = {
  barbed_wire: 'Barbed wire', chain_link: 'Chain link', wall: 'Wall', bamboo: 'Bamboo', live_hedge: 'Live hedge', other: 'Other',
};

interface Form { kind: 'waterbody' | 'field'; name: string; notes: string; fenced: boolean; fence_type: string;
  fence_height_m: string; post_spacing_m: string; gates: string }
const toForm = (b?: Boundary['properties']): Form => ({
  kind: b?.kind ?? 'waterbody', name: b?.name ?? '', notes: b?.notes ?? '', fenced: b?.fenced ?? false,
  fence_type: b?.fence_type ?? 'barbed_wire', fence_height_m: b?.fence_height_m != null ? String(b.fence_height_m) : '1.5',
  post_spacing_m: b?.post_spacing_m != null ? String(b.post_spacing_m) : '3', gates: b?.gates != null ? String(b.gates) : '1',
});

/**
 * New outline (geometry, just drawn) or a saved boundary (feature). Admins save, change and delete; everyone else
 * only reads it.
 */
export default function BoundaryForm({ geometry, feature, isAdmin, onClose, onSaved, onDeleted }: {
  geometry?: GeoJSON.Polygon; feature?: Boundary; isAdmin: boolean;
  onClose: () => void; onSaved: (f: Boundary) => void; onDeleted: (id: number) => void;
}) {
  const isNew = !feature;
  const [editing, setEditing] = useState(isNew && isAdmin);
  const [form, setForm] = useState<Form>(toForm(feature?.properties));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const p = feature?.properties;

  // the drawn outline's measurements (until the server has worked them out precisely)
  const live = useMemo(() => (geometry ? measure(geometry.coordinates[0].slice(0, -1)) : null), [geometry]);
  const areaHa = p?.area_ha ?? live?.areaHa ?? 0;
  const perimeter = p?.perimeter_m ?? live?.perimeterM ?? 0;
  const sides = p?.sides_m ?? live?.sides ?? [];
  const spacing = Number(form.post_spacing_m);
  const posts = editing ? (form.fenced && spacing > 0 ? Math.ceil(perimeter / spacing) : null) : p?.posts ?? null;
  const set = (k: keyof Form) => (e: { target: { value: string } }) => setForm(f => ({ ...f, [k]: e.target.value }));

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    const body = {
      kind: form.kind, name: form.name, notes: form.notes, fenced: form.fenced,
      fence_type: form.fenced ? form.fence_type : null,
      fence_height_m: form.fenced && form.fence_height_m !== '' ? Number(form.fence_height_m) : null,
      post_spacing_m: form.fenced && form.post_spacing_m !== '' ? Number(form.post_spacing_m) : null,
      gates: form.fenced && form.gates !== '' ? Number(form.gates) : null,
      ...(isNew ? { geometry } : {}),
    };
    try {
      const f = await api<Boundary>(isNew ? '/boundaries' : `/boundaries/${p!.id}`, { method: isNew ? 'POST' : 'PUT', json: body });
      onSaved(f);
    } catch (x: any) {
      setErr(x?.message || 'Could not save the boundary');
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true); setErr(null);
    try { await api(`/boundaries/${p!.id}`, { method: 'DELETE' }); onDeleted(p!.id); }
    catch (x: any) { setErr(x?.message || 'Could not delete the boundary'); setBusy(false); }
  };

  const title = isNew ? 'New boundary' : (p?.name || KIND_LABEL[p!.kind]);
  return (
    <div className="modal-back" role="dialog" aria-modal="true" aria-label={title} onClick={e => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="modal boundary-modal">
        <div className="hd"><b>{title}</b><span style={{ flex: 1 }} /><button className="ghost" onClick={onClose} aria-label="Close" disabled={busy}>✕</button></div>
        <div className="bd">
          <div className="boundary-measures">
            <div><span>Area</span><b>{fmtAcres(areaHa)}</b><small>{fmt(areaHa, areaHa >= 10 ? 1 : 3)} ha</small></div>
            <div><span>Perimeter</span><b>{fmtDist(perimeter)}</b><small>{fmt(perimeter, 0)} m{form.fenced || p?.fenced ? ' of fence' : ''}</small></div>
            <div><span>Sides</span><b>{sides.length}</b><small>{posts != null ? `${fmt(posts)} fence posts` : 'corners'}</small></div>
          </div>
          {sides.length > 0 && (
            <p className="small muted boundary-sides">{sides.map((s, i) => <span key={i}>Side {i + 1}: <b>{fmtDist(s)}</b></span>)}</p>
          )}
          {isNew && <p className="hint">Measured from the corners you drew. The saved area and perimeter are worked out precisely by the server.</p>}

          {editing ? (
            <form onSubmit={save}>
              <fieldset className="boundary-kind">
                <legend className="field">What is it?</legend>
                {(['waterbody', 'field'] as const).map(k => (
                  <label key={k} className="check"><input type="radio" name="kind" checked={form.kind === k}
                    onChange={() => setForm(f => ({ ...f, kind: k }))} /> {KIND_LABEL[k]}</label>
                ))}
              </fieldset>
              <label className="field" htmlFor="b-name">Name</label>
              <input id="b-name" type="text" maxLength={120} value={form.name} onChange={set('name')}
                     placeholder={form.kind === 'field' ? 'e.g. Ram Singh field, plot 12' : 'e.g. Pond behind the school'} />
              <label className="check" style={{ marginTop: 12 }}>
                <input type="checkbox" checked={form.fenced} onChange={e => setForm(f => ({ ...f, fenced: e.target.checked }))} />
                <b>Plan a fence along this boundary</b>
              </label>
              {form.fenced && (
                <div className="farmer-grid">
                  <div><label className="field" htmlFor="b-ftype">Fence type</label>
                    <select id="b-ftype" value={form.fence_type} onChange={set('fence_type')}>
                      {Object.entries(FENCE_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                    </select></div>
                  <div><label className="field" htmlFor="b-height">Height (m)</label>
                    <input id="b-height" type="number" min={0.1} max={10} step="any" value={form.fence_height_m} onChange={set('fence_height_m')} /></div>
                  <div><label className="field" htmlFor="b-spacing">A post every (m)</label>
                    <input id="b-spacing" type="number" min={0.5} max={50} step="any" value={form.post_spacing_m} onChange={set('post_spacing_m')} /></div>
                  <div><label className="field" htmlFor="b-gates">Gates</label>
                    <input id="b-gates" type="number" min={0} max={100} step={1} value={form.gates} onChange={set('gates')} /></div>
                </div>
              )}
              <label className="field" htmlFor="b-notes">Notes</label>
              <textarea id="b-notes" maxLength={1000} value={form.notes} onChange={set('notes')}
                        placeholder="Who reported it, land records, anything useful" />
              {err && <p className="notice error" style={{ marginTop: 10 }}>{err}</p>}
              <div className="row" style={{ marginTop: 14, justifyContent: 'flex-end' }}>
                <button type="button" className="auto" onClick={() => (isNew ? onClose() : setEditing(false))} disabled={busy}>Cancel</button>
                <button type="submit" className="primary auto" disabled={busy}>{busy ? 'Saving…' : 'Save boundary'}</button>
              </div>
            </form>
          ) : p && (
            <>
              <dl className="dl farmer-dl" style={{ marginTop: 6 }}>
                <dt>Type</dt><dd>{KIND_LABEL[p.kind]}</dd>
                <dt>Fence</dt><dd>{p.fenced ? [FENCE_TYPES[p.fence_type ?? ''] ?? 'Fence', p.fence_height_m != null ? `${fmt(p.fence_height_m, 2)} m high` : null,
                  p.post_spacing_m != null ? `a post every ${fmt(p.post_spacing_m, 2)} m` : null,
                  p.gates != null ? `${fmt(p.gates)} ${p.gates === 1 ? 'gate' : 'gates'}` : null].filter(Boolean).join(' · ') : 'None planned'}</dd>
                <dt>Notes</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{p.notes ?? '—'}</dd>
                <dt>Drawn</dt><dd>{fmtDate(p.created_at)}{p.created_by_name ? ` by ${p.created_by_name}` : ''}
                  {p.updated_at !== p.created_at && p.updated_by_name ? ` · changed ${fmtDate(p.updated_at)} by ${p.updated_by_name}` : ''}</dd>
              </dl>
              {err && <p className="notice error" style={{ marginTop: 10 }}>{err}</p>}
              {isAdmin && (
                confirmDelete ? (
                  <div className="notice warn" style={{ marginTop: 14, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <span>Delete this boundary? This can't be undone.</span><span style={{ flex: 1 }} />
                    <button className="small" onClick={() => setConfirmDelete(false)} disabled={busy}>Keep it</button>
                    <button className="small danger" onClick={remove} disabled={busy}>{busy ? 'Deleting…' : 'Delete boundary'}</button>
                  </div>
                ) : (
                  <div className="row" style={{ marginTop: 14, justifyContent: 'flex-end' }}>
                    <button className="auto danger" onClick={() => setConfirmDelete(true)}>Delete</button>
                    <button className="auto primary" onClick={() => { setForm(toForm(p)); setEditing(true); }}>Edit</button>
                  </div>
                )
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
