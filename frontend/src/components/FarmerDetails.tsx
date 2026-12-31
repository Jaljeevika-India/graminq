import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { fmt, fmtDate } from '../lib/format';

/** Farmer and owner details of a water body, typed in on its page (PUT /water-bodies/{id}/details). */
export interface WbDetails {
  farmer_name: string | null; owner_type: string | null; owner_name: string | null;
  production_amount: number | null; production_unit: string | null; status: string | null;
  phone: string | null; other_info: string | null; updated_at?: string | null; updated_by_name?: string | null;
}

export const OWNER_TYPES: Record<string, string> = {
  gram_panchayat: 'Gram Panchayat', government: 'Government department', private: 'Private', community: 'Community', other: 'Other',
};
export const DETAIL_STATUSES: Record<string, string> = {
  active: 'Active', leased: 'Leased', not_in_use: 'Not in use', under_repair: 'Under repair', disputed: 'Disputed', other: 'Other',
};
const UNITS: Record<string, string> = { kg: 'kg', quintal: 'quintal', tonne: 'tonne' };
const STATUS_BADGE: Record<string, string> = { active: 'good', leased: 'info', not_in_use: 'gray', under_repair: 'warn', disputed: 'bad', other: 'gray' };

type Form = Record<keyof Omit<WbDetails, 'updated_at' | 'updated_by_name'>, string>;
const toForm = (d: WbDetails | null): Form => ({
  farmer_name: d?.farmer_name ?? '', owner_type: d?.owner_type ?? '', owner_name: d?.owner_name ?? '',
  production_amount: d?.production_amount != null ? String(d.production_amount) : '', production_unit: d?.production_unit ?? 'quintal',
  status: d?.status ?? '', phone: d?.phone ?? '', other_info: d?.other_info ?? '',
});
const filled = (d: WbDetails | null) => !!d && ['farmer_name', 'owner_type', 'owner_name', 'production_amount', 'status', 'phone', 'other_info']
  .some(k => d[k as keyof WbDetails] != null && d[k as keyof WbDetails] !== '');

export default function FarmerDetails({ wbId, value, onSaved }: { wbId: number; value: WbDetails | null; onSaved: (d: WbDetails) => void }) {
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<Form>(toForm(value));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof Form) => (e: { target: { value: string } }) => setForm(f => ({ ...f, [k]: e.target.value }));

  const start = () => { setForm(toForm(value)); setErr(null); setEditing(true); };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      const d = await api<WbDetails>(`/water-bodies/${wbId}/details`, { method: 'PUT', json: {
        ...form, production_amount: form.production_amount === '' ? null : Number(form.production_amount),
        production_unit: form.production_amount === '' ? null : form.production_unit,
        owner_type: form.owner_type || null, status: form.status || null,
      } });
      onSaved(d);
      setEditing(false);
    } catch (x: any) {
      setErr(x?.message || 'Could not save the details');
    } finally {
      setBusy(false);
    }
  };

  const owner = value?.owner_type ? [OWNER_TYPES[value.owner_type] ?? value.owner_type, value.owner_name].filter(Boolean).join(' · ') : value?.owner_name;
  return (
    <div className="card farmer-card">
      <div className="hd">
        <h2>Farmer and owner</h2>
        {value?.status && !editing && <span className={`badge ${STATUS_BADGE[value.status] ?? 'gray'}`}>{DETAIL_STATUSES[value.status] ?? value.status}</span>}
        <span className="spacer" style={{ flex: 1 }} />
        {!editing && <button className="small" onClick={start}>{filled(value) ? 'Edit' : 'Add details'}</button>}
      </div>
      <div className="bd">
        {!editing && (filled(value) ? (
          <>
            <dl className="dl farmer-dl">
              <dt>Farmer</dt><dd>{value?.farmer_name ?? '—'}</dd>
              <dt>Owner</dt><dd>{owner || '—'}</dd>
              <dt>Production</dt><dd>{value?.production_amount != null
                ? `${fmt(value.production_amount, 2)} ${UNITS[value.production_unit ?? 'quintal'] ?? value.production_unit} per year` : '—'}</dd>
              <dt>Status</dt><dd>{value?.status ? DETAIL_STATUSES[value.status] ?? value.status : '—'}</dd>
              <dt>Phone</dt><dd>{value?.phone ? <a href={`tel:${value.phone.replace(/[\s-]/g, '')}`}>{value.phone}</a> : '—'}</dd>
              <dt>Other information</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{value?.other_info ?? '—'}</dd>
            </dl>
            {value?.updated_at && <p className="hint">Updated {fmtDate(value.updated_at)}{value.updated_by_name ? ` by ${value.updated_by_name}` : ''}.</p>}
          </>
        ) : <p className="hint" style={{ marginTop: 0 }}>No farmer or owner details yet. Add the farmer's name, the owner, production, status and phone number.</p>)}

        {editing && (
          <form className="farmer-form" onSubmit={save}>
            <div className="farmer-grid">
              <div><label className="field" htmlFor="fd-farmer">Farmer name</label>
                <input id="fd-farmer" type="text" maxLength={120} value={form.farmer_name} onChange={set('farmer_name')} /></div>
              <div><label className="field" htmlFor="fd-phone">Phone number</label>
                <input id="fd-phone" type="tel" inputMode="tel" maxLength={24} placeholder="+91 98765 43210" value={form.phone} onChange={set('phone')} /></div>
              <div><label className="field" htmlFor="fd-owner-type">Owner</label>
                <select id="fd-owner-type" value={form.owner_type} onChange={set('owner_type')}>
                  <option value="">Not known</option>
                  {Object.entries(OWNER_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select></div>
              <div><label className="field" htmlFor="fd-owner-name">Owner name</label>
                <input id="fd-owner-name" type="text" maxLength={120} placeholder="e.g. Gram Panchayat Rahika" value={form.owner_name} onChange={set('owner_name')} /></div>
              <div><label className="field" htmlFor="fd-prod">Production per year</label>
                <div className="row" style={{ alignItems: 'stretch' }}>
                  <input id="fd-prod" type="number" min={0} step="any" value={form.production_amount} onChange={set('production_amount')} />
                  <select className="auto" aria-label="Unit" value={form.production_unit} onChange={set('production_unit')} style={{ width: 'auto' }}>
                    {Object.entries(UNITS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                  </select>
                </div></div>
              <div><label className="field" htmlFor="fd-status">Status</label>
                <select id="fd-status" value={form.status} onChange={set('status')}>
                  <option value="">Not set</option>
                  {Object.entries(DETAIL_STATUSES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select></div>
              <div className="wide"><label className="field" htmlFor="fd-other">Other information</label>
                <textarea id="fd-other" maxLength={1000} placeholder="Lease period, crop or fish grown, members, anything else useful"
                          value={form.other_info} onChange={set('other_info')} /></div>
            </div>
            {err && <p className="notice error" style={{ marginTop: 10 }}>{err}</p>}
            <div className="row" style={{ marginTop: 12, justifyContent: 'flex-end' }}>
              <button type="button" className="auto" onClick={() => setEditing(false)} disabled={busy}>Cancel</button>
              <button type="submit" className="primary auto" disabled={busy}>{busy ? 'Saving…' : 'Save details'}</button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
