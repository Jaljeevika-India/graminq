import { criteriaWords } from '../lib/analytics';
import type { Filters } from '../lib/filters';
import { fmtDist, label } from '../lib/format';
import type { Meta } from '../lib/types';

/** Every filter in force as a chip with ×, plus "Clear all": what is applied is visible at a glance and
 *  one click takes any of it off. (Areas are shown by the area selector's own chips.) */
export default function ActiveFilters({ filters: f, update, meta, onClear }: {
  filters: Filters; update: (p: Partial<Filters>) => void; meta: Meta | null; onClear: () => void;
}) {
  const chips: { key: string; text: string; off: () => void }[] = [];
  const add = (key: string, text: string, off: Partial<Filters>) => chips.push({ key, text, off: () => update(off) });
  if (f.area_min != null) add('amin', `Area ≥ ${f.area_min} ha`, { area_min: undefined });
  if (f.area_max != null) add('amax', `Area ≤ ${f.area_max} ha`, { area_max: undefined });
  for (const c of f.area_class ?? []) {
    add(`ac-${c}`, meta?.area_classes.find(x => x.key === c)?.label ?? c, { area_class: f.area_class!.filter(x => x !== c) });
  }
  if (f.road_max != null) add('rmax', `Road ≤ ${fmtDist(f.road_max)}`, { road_max: undefined });
  if (f.road_min != null) add('rmin', `Road ≥ ${fmtDist(f.road_min)}`, { road_min: undefined });
  for (const s of f.survey ?? []) add(`s-${s}`, label(s), { survey: f.survey!.filter(x => x !== s) });
  for (const s of f.intervention ?? []) add(`i-${s}`, `Work: ${label(s)}`, { intervention: f.intervention!.filter(x => x !== s) });
  for (const t of f.type ?? []) add(`t-${t}`, `Type: ${t}`, { type: f.type!.filter(x => x !== t) });
  if (f.near) {
    const txt = f.near.split(',').map(p => { const [c, m] = p.split(':'); return `${c} ≤ ${fmtDist(Number(m))}`; }).join(', ');
    add('near', `Near ${txt}`, { near: undefined });
  }
  if (f.cross_boundary != null) add('xb', f.cross_boundary ? 'Crosses a boundary' : 'Does not cross', { cross_boundary: undefined });
  if (f.polygon) add('poly', 'Drawn area', { polygon: undefined });
  if (f.q) add('q', `Search: “${f.q}”`, { q: undefined });
  if (f.loc_count || f.loc_area) add('loc', `Only in ${criteriaWords(f)}`, { loc_level: undefined, loc_count: undefined, loc_area: undefined });
  if (!chips.length) return null;
  return (
    <div className="af" aria-label="Active filters">
      <span className="af-title">Filters on:</span>
      {chips.map(c => (
        <span key={c.key} className="af-chip">{c.text}
          <button type="button" aria-label={`Remove filter ${c.text}`} onClick={c.off}>×</button></span>
      ))}
      <button type="button" className="small ghost af-clear" onClick={onClear}>Clear all</button>
    </div>
  );
}
