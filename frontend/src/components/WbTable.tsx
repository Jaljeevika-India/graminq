import { useNavigate } from 'react-router-dom';
import { fmt, fmtDist, label } from '../lib/format';
import type { WbListItem } from '../lib/types';

const statusBadge = (s: string) =>
  s === 'surveyed' ? 'good' : s === 'needs_verification' ? 'warn' : 'gray';
const intBadge = (s: string) =>
  s === 'required' ? 'plum' : s === 'in_progress' ? 'warn' : s === 'completed' ? 'good' : 'gray';

export default function WbTable({ items, selectable, selected, onToggle }: {
  items: WbListItem[]; selectable?: boolean; selected?: Set<number>; onToggle?: (id: number) => void;
}) {
  const nav = useNavigate();
  const go = (id: number) => nav(`/waterbodies/${id}${window.location.search}`);
  return (
    <div className="tbl-wrap">
      <table>
        <thead>
          <tr>
            {selectable && <th aria-label="Select" />}
            <th>ID</th><th>Type</th><th className="r">Area (ha)</th><th>Village</th><th>Block</th><th>District</th>
            <th className="r">Road</th><th>Survey</th><th>Intervention</th><th />
          </tr>
        </thead>
        <tbody>
          {items.map(w => (
            <tr key={w.id} className={'go' + (selected?.has(w.id) ? ' sel' : '')} tabIndex={0}
                onClick={() => go(w.id)} onKeyDown={e => { if (e.key === 'Enter') go(w.id); }}>
              {selectable && (
                <td onClick={e => e.stopPropagation()}>
                  <input type="checkbox" aria-label={`Select ${w.id}`} checked={!!selected?.has(w.id)} onChange={() => onToggle?.(w.id)} />
                </td>
              )}
              <td className="num">{w.id}<div className="small muted">src {w.source_id}</div></td>
              <td>{w.waterbody_type ?? '—'}</td>
              <td className="r">{fmt(w.area_ha, 2)}</td>
              <td>{w.village ?? <span className="muted">Unassigned</span>}{w.cross_boundary_flag && <span className="badge warn" style={{ marginLeft: 4 }}>cross</span>}</td>
              <td>{w.block ?? '—'}</td>
              <td>{w.district ?? '—'}</td>
              <td className="r">{fmtDist(w.road_dist_m)}</td>
              <td><span className={`badge ${statusBadge(w.survey_status)}`}>{label(w.survey_status)}</span></td>
              <td>{w.intervention_status !== 'none' ? <span className={`badge ${intBadge(w.intervention_status)}`}>{label(w.intervention_status)}</span> : '—'}</td>
              <td onClick={e => e.stopPropagation()}>
                <a className="btn small" target="_blank" rel="noopener"
                   href={`https://www.google.com/maps/dir/?api=1&destination=${w.lat},${w.lon}`}>Navigate</a>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Pager({ total, limit, offset, onChange }: { total: number; limit: number; offset: number; onChange: (o: number) => void }) {
  const page = Math.floor(offset / limit) + 1, pages = Math.max(1, Math.ceil(total / limit));
  return (
    <div className="row" style={{ justifyContent: 'flex-end', marginTop: 10, alignItems: 'center' }}>
      <span className="auto small muted">Page {fmt(page)} of {fmt(pages)}</span>
      <button className="auto small" disabled={offset === 0} onClick={() => onChange(Math.max(0, offset - limit))}>Previous</button>
      <button className="auto small" disabled={offset + limit >= total} onClick={() => onChange(offset + limit)}>Next</button>
    </div>
  );
}
