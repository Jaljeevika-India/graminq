import { useEffect, useState } from 'react';
import ActiveFilters from './ActiveFilters';
import type { Filters } from '../lib/filters';
import { activeFilterCount } from '../lib/filters';
import { fmt, label } from '../lib/format';
import type { Meta, Stats } from '../lib/types';

const ROAD_OPTIONS = [
  { v: undefined, l: 'Any distance' }, { v: 50, l: '< 50 m' }, { v: 100, l: '< 100 m' }, { v: 250, l: '< 250 m' },
  { v: 500, l: '< 500 m' }, { v: 1000, l: '< 1 km' },
];
const QUICK = [{ l: '> 1 ha', min: 1 }, { l: '> 3 ha', min: 3 }, { l: '> 5 ha', min: 5 }];

function useDebounced<T>(value: T, ms: number, cb: (v: T) => void) {
  useEffect(() => {
    const t = window.setTimeout(() => cb(value), ms);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
}

export default function FilterPanel({ filters, update, meta, stats, onClear, drawing, onDraw }: {
  filters: Filters; update: (p: Partial<Filters>) => void; meta: Meta | null; stats: Stats | null;
  onClear: () => void; drawing?: boolean; onDraw?: () => void;
}) {
  const [minS, setMinS] = useState(filters.area_min?.toString() ?? '');
  const [maxS, setMaxS] = useState(filters.area_max?.toString() ?? '');
  const [roadCustom, setRoadCustom] = useState('');
  useEffect(() => { setMinS(filters.area_min?.toString() ?? ''); }, [filters.area_min]);
  useEffect(() => { setMaxS(filters.area_max?.toString() ?? ''); }, [filters.area_max]);

  const num = (s: string) => (s.trim() === '' || Number.isNaN(Number(s)) ? undefined : Number(s));
  useDebounced(minS, 450, v => { if (num(v) !== filters.area_min) update({ area_min: num(v) }); });
  useDebounced(maxS, 450, v => { if (num(v) !== filters.area_max) update({ area_max: num(v) }); });

  const toggle = (key: 'area_class' | 'survey' | 'intervention', v: string) => {
    const cur = filters[key] ?? [];
    update({ [key]: cur.includes(v) ? cur.filter(x => x !== v) : [...cur, v] } as Partial<Filters>);
  };

  const roadPreset = ROAD_OPTIONS.some(o => o.v === filters.road_max);
  const riverLoaded = !!meta?.dataset_counts?.river?.active;
  const nearRiver = filters.near?.match(/river:(\d+)/)?.[1];
  const n = activeFilterCount(filters);

  return (
    <>
      <ActiveFilters filters={filters} update={update} meta={meta} onClear={onClear} />
      {(filters.cluster != null || filters.cluster_plan != null) && (
        <p className="notice info" style={{ margin: '0 0 10px' }}>
          Showing only the water bodies of {filters.cluster != null ? `cluster ${filters.cluster}` : `cluster plan ${filters.cluster_plan}`}.{' '}
          <button className="small ghost" onClick={() => update({ cluster: undefined, cluster_plan: undefined })}>Show all</button>
        </p>
      )}
      <section>
        <h2>Water body area {n > 0 && <button className="small ghost aside" onClick={onClear}>Clear {n} filter{n > 1 ? 's' : ''}</button>}</h2>
        <div className="chips" role="group" aria-label="Area classes">
          {(meta?.area_classes ?? []).map(c => (
            <span key={c.key} className="chip" role="button" tabIndex={0}
                  aria-pressed={!!filters.area_class?.includes(c.key)}
                  onClick={() => toggle('area_class', c.key)}
                  onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle('area_class', c.key); } }}>
              {c.label}
              {stats && <span className="small" style={{ opacity: .75 }}>{fmt(stats.area_classes[c.key])}</span>}
            </span>
          ))}
        </div>
        <div className="row" style={{ marginTop: 6 }}>
          <div>
            <label className="field" htmlFor="amin">Minimum area (ha)</label>
            <input id="amin" type="number" min={0} step="0.1" inputMode="decimal" value={minS} onChange={e => setMinS(e.target.value)} placeholder="e.g. 3" />
          </div>
          <div>
            <label className="field" htmlFor="amax">Maximum area (ha)</label>
            <input id="amax" type="number" min={0} step="0.1" inputMode="decimal" value={maxS} onChange={e => setMaxS(e.target.value)} placeholder="any" />
          </div>
        </div>
        <div className="chips" style={{ marginTop: 8 }}>
          {QUICK.map(q => (
            <span key={q.l} className="chip" role="button" tabIndex={0} aria-pressed={filters.area_min === q.min && filters.area_max == null}
                  onClick={() => update({ area_min: filters.area_min === q.min ? undefined : q.min, area_max: undefined })}
                  onKeyDown={e => { if (e.key === 'Enter') update({ area_min: q.min, area_max: undefined }); }}>{q.l}</span>
          ))}
        </div>
        <p className="hint">Measured by the app from each outline.</p>
      </section>

      <section>
        <h2>Road distance</h2>
        {stats && !stats.roads_loaded && <p className="notice" style={{ margin: '0 0 8px' }}>No road layer yet. An admin can add one under Data Upload.</p>}
        <div className="chips" role="radiogroup" aria-label="Distance from nearest road">
          {ROAD_OPTIONS.map(o => (
            <span key={o.l} className="chip" role="radio" tabIndex={0} aria-checked={filters.road_max === o.v}
                  aria-pressed={filters.road_max === o.v}
                  onClick={() => update({ road_max: o.v })}
                  onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); update({ road_max: o.v }); } }}>{o.l}</span>
          ))}
        </div>
        <div className="row" style={{ marginTop: 6 }}>
          <div>
            <label className="field" htmlFor="rcustom">Custom distance (m)</label>
            <input id="rcustom" type="number" min={1} value={roadCustom || (!roadPreset && filters.road_max ? String(filters.road_max) : '')}
                   onChange={e => setRoadCustom(e.target.value)} placeholder="e.g. 300" />
          </div>
          <button className="auto" onClick={() => { update({ road_max: num(roadCustom) }); setRoadCustom(''); }}>Apply</button>
        </div>
      </section>

      <section>
        <h2>Survey & work status</h2>
        {(meta?.survey_statuses ?? []).map(s => (
          <label key={s} className="check">
            <input type="checkbox" checked={!!filters.survey?.includes(s)} onChange={() => toggle('survey', s)} />
            {label(s)}
            {stats && <span className="count">{fmt((stats.survey as any)[s])}</span>}
          </label>
        ))}
        {(meta?.intervention_statuses ?? []).filter(s => s !== 'none').map(s => (
          <label key={s} className="check">
            <input type="checkbox" checked={!!filters.intervention?.includes(s)} onChange={() => toggle('intervention', s)} />
            {label(s)}
            {stats && <span className="count">{fmt((stats.intervention as any)[s])}</span>}
          </label>
        ))}
      </section>

      <section>
        <h2>More filters</h2>
        {!!meta?.waterbody_types?.length && (
          <>
            <label className="field" htmlFor="wtype">Water body type (from source)</label>
            <select id="wtype" value={filters.type?.[0] ?? ''} onChange={e => update({ type: e.target.value ? [e.target.value] : undefined })}>
              <option value="">All types</option>
              {meta.waterbody_types.map(t => <option key={t.type} value={t.type}>{t.type} ({fmt(t.count)})</option>)}
            </select>
          </>
        )}
        <label className="field" htmlFor="river">Near a river</label>
        <select id="river" disabled={!riverLoaded} value={nearRiver ?? ''}
                onChange={e => update({ near: e.target.value ? `river:${e.target.value}` : undefined })}>
          <option value="">{riverLoaded ? 'Any' : 'No river layer loaded'}</option>
          {[100, 250, 500, 1000, 2000].map(d => <option key={d} value={d}>Within {d >= 1000 ? `${d / 1000} km` : `${d} m`}</option>)}
        </select>
        <label className="check" style={{ marginTop: 8 }}>
          <input type="checkbox" checked={filters.cross_boundary === true}
                 onChange={e => update({ cross_boundary: e.target.checked ? true : undefined })} />
          Only water bodies crossing an admin boundary
        </label>
        {onDraw && (
          <div className="row" style={{ marginTop: 8 }}>
            <button onClick={onDraw} aria-pressed={drawing}>{drawing ? 'Drawing… click the map' : 'Draw an area on the map'}</button>
            {filters.polygon && <button className="auto ghost" onClick={() => update({ polygon: undefined })}>Remove drawn area</button>}
          </div>
        )}
        <label className="field" htmlFor="q">Find by ID</label>
        <input id="q" type="text" defaultValue={filters.q ?? ''} placeholder="Water body ID or source ID"
               onKeyDown={e => { if (e.key === 'Enter') update({ q: (e.target as HTMLInputElement).value.trim() || undefined }); }} />
      </section>
    </>
  );
}
