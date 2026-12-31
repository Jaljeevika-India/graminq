import { useEffect, useId, useMemo, useState } from 'react';
import {
  AREA_UNITS, LEVEL_INFO, MODES, convertDraft, criterionWords, draftToParam, paramToDraft,
  type AreaUnit, type Draft, type Kind, type Level, type Mode,
} from '../lib/analytics';
import type { Filters } from '../lib/filters';
import { ACRES_PER_HA } from '../lib/format';
import PanchayatHowTo from './PanchayatHowTo';

const ROAD_OPTIONS: { v: string; l: string }[] = [
  { v: '', l: 'Any distance' }, { v: '250', l: 'within 250 m' }, { v: '500', l: 'within 500 m' }, { v: '1000', l: 'within 1 km' },
  { v: '5000', l: 'within 5 km' },
];
const SURVEY_OPTIONS: { v: string; l: string }[] = [
  { v: '', l: 'Any' }, { v: 'not_surveyed', l: 'Not surveyed yet' }, { v: 'surveyed', l: 'Surveyed' }, { v: 'needs_verification', l: 'Needs verification' },
];
// the most common thing first
const LEVEL_ORDER: Level[] = ['village', 'block', 'district', 'state', 'panchayat'];
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const FIELD_LABELS: Record<Kind, Record<Mode, [string, string?]>> = {
  count: {
    any: ['', ''], min: ['Minimum water bodies'], max: ['Maximum water bodies'], eq: ['Exact number of water bodies'],
    gt: ['More than'], lt: ['Fewer than'], btw: ['From', 'To'],
  },
  area: {
    any: ['', ''], min: ['Minimum total area'], max: ['Maximum total area'], eq: ['Exact total area'],
    gt: ['Greater than'], lt: ['Less than'], btw: ['From', 'To'],
  },
};

/** One criterion in full: a condition (any / minimum / maximum / exactly / greater / less / between) and its numbers. */
function CriterionFields({ id, kind, draft, onChange, error, unitLabel }: {
  id: string; kind: Kind; draft: Draft; onChange: (d: Draft) => void; error: string | null; unitLabel?: string;
}) {
  const [la, lb] = FIELD_LABELS[kind][draft.mode];
  const set = (p: Partial<Draft>) => onChange({ ...draft, ...p });
  return (
    <div className="crit">
      <label className="field" htmlFor={`${id}-mode`}>Condition</label>
      <select id={`${id}-mode`} value={draft.mode} onChange={e => set({ mode: e.target.value as Mode })}>
        {MODES.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
      </select>
      {draft.mode !== 'any' && (
        <div className="row crit-nums">
          <div>
            <label className="field" htmlFor={`${id}-a`}>{la}</label>
            <div className="crit-input">
              <input id={`${id}-a`} type="number" inputMode="decimal" min={0} step={kind === 'count' ? 1 : 'any'} value={draft.a}
                     aria-invalid={!!error} aria-describedby={error ? `${id}-err` : undefined} onChange={e => set({ a: e.target.value })} />
              {unitLabel && <span className="crit-unit">{unitLabel}</span>}
            </div>
          </div>
          {draft.mode === 'btw' && (
            <div>
              <label className="field" htmlFor={`${id}-b`}>{lb}</label>
              <div className="crit-input">
                <input id={`${id}-b`} type="number" inputMode="decimal" min={0} step={kind === 'count' ? 1 : 'any'} value={draft.b}
                       aria-invalid={!!error} onChange={e => set({ b: e.target.value })} />
                {unitLabel && <span className="crit-unit">{unitLabel}</span>}
              </div>
            </div>
          )}
        </div>
      )}
      {error && <p className="hint err" id={`${id}-err`} role="alert">{error}</p>}
    </div>
  );
}

/** A criterion the sentence can show as one box: "at least N" or nothing. */
const simple = (d: Draft) => d.mode === 'any' || d.mode === 'min';

/**
 * What to look for, as one sentence a person can read aloud:
 *   Show [villages] with at least [50] water bodies and at least [50] [acres]   [Search]
 * Everything else (a maximum, a range, an exact number, hectares or km², water-body filters) is under "More options".
 * Typing changes only a draft; "Search" runs it (an expensive query is never fired from a half-typed number).
 */
export default function CriteriaPanel({ filters, level, panchayatsLoaded, onApply, canReset, onReset }: {
  filters: Filters; level: Level; panchayatsLoaded: boolean | null;
  onApply: (patch: Partial<Filters>) => void; canReset: boolean; onReset: () => void;
}) {
  const uid = useId();
  const acres = (ha: number | undefined) => (ha == null ? '' : String(+(ha * ACRES_PER_HA).toPrecision(6)));
  // (primitive dependencies: choosing a district changes the URL but must not wipe criteria typed and not yet applied)
  const survey0 = filters.survey?.[0] ?? '';
  const road0 = filters.road_max != null ? String(filters.road_max) : '';
  const pond0 = acres(filters.area_min);
  const url = useMemo(() => ({
    count: paramToDraft(filters.loc_count, 'count'), area: paramToDraft(filters.loc_area, 'area'),
  }), [filters.loc_count, filters.loc_area]);

  const [levelDraft, setLevelDraft] = useState<Level>(level);
  const [count, setCount] = useState(url.count);
  const [area, setArea] = useState(url.area);
  const [pond, setPond] = useState(pond0);
  const [survey, setSurvey] = useState(survey0);
  const [road, setRoad] = useState(road0);
  const [more, setMore] = useState(() => !simple(url.count) || !simple(url.area) || !!(pond0 || survey0 || road0));
  // The URL changed from elsewhere (reset, a shared link, another page): each box follows ITS OWN value, so taking off an
  // unrelated filter does not wipe what was typed in the other boxes and not applied yet.
  useEffect(() => { setLevelDraft(level); }, [level]);
  useEffect(() => { setCount(paramToDraft(filters.loc_count, 'count')); }, [filters.loc_count]);
  useEffect(() => { setArea(a => paramToDraft(filters.loc_area, 'area', a.unit)); }, [filters.loc_area]);
  useEffect(() => { setPond(pond0); }, [pond0]);
  useEffect(() => { setSurvey(survey0); }, [survey0]);
  useEffect(() => { setRoad(road0); }, [road0]);
  // a shared link with a range, a maximum…: it cannot be shown in the sentence, so the full controls open
  useEffect(() => { if (!simple(count) || !simple(area)) setMore(true); }, [count.mode, area.mode]);   // eslint-disable-line react-hooks/exhaustive-deps

  const c = draftToParam(count, 'count'), a = draftToParam(area, 'area');
  const pondN = pond.trim() === '' ? null : Number(pond);
  const pondError = pondN != null && (!Number.isFinite(pondN) || pondN < 0) ? 'Enter a size of 0 or more acres' : null;
  const invalid = !!(c.error || a.error || pondError);
  const dirty = levelDraft !== level || c.param !== draftToParam(url.count, 'count').param || a.param !== draftToParam(url.area, 'area').param
    || pond !== pond0 || survey !== survey0 || road !== road0;
  const noun = LEVEL_INFO[levelDraft];

  const apply = () => {
    if (invalid) return;
    onApply({
      loc_level: levelDraft, loc_count: c.param ?? undefined, loc_area: a.param ?? undefined,
      area_min: pondN ? +(pondN / ACRES_PER_HA).toPrecision(8) : undefined,
      survey: survey ? [survey] : undefined, road_max: road ? Number(road) : undefined,
    });
  };

  const typed = (d: Draft, set: (d: Draft) => void) => (e: React.ChangeEvent<HTMLInputElement>) =>
    set({ ...d, mode: e.target.value.trim() === '' ? 'any' : 'min', a: e.target.value });
  const countText = c.param ? criterionWords(c.param, 'count') : '';
  const areaText = a.param ? criterionWords(a.param, 'area') : '';

  return (
    <form className="an-find" onSubmit={e => { e.preventDefault(); apply(); }} aria-label="What to look for">
      <div className="an-sentence">
        <span className="an-w">Show</span>
        <select aria-label="What to list" value={levelDraft} onChange={e => setLevelDraft(e.target.value as Level)}>
          {LEVEL_ORDER.map(l => (
            <option key={l} value={l}>{cap(LEVEL_INFO[l].many)}{l === 'panchayat' && panchayatsLoaded === false ? ' (no data yet)' : ''}</option>
          ))}
        </select>
        <span className="an-w">{simple(count) ? 'with at least' : 'with'}</span>
        {simple(count) ? (
          <span className="an-num">
            <input type="number" inputMode="numeric" min={0} step={1} placeholder="any" aria-label="Minimum number of water bodies"
                   aria-invalid={!!c.error} value={count.mode === 'min' ? count.a : ''} onChange={typed(count, setCount)} />
            <span className="an-w">water bodies</span>
          </span>
        ) : <button type="button" className="an-custom" onClick={() => setMore(true)} title="Change it under More options">{countText || 'custom'}</button>}
        <span className="an-w">{simple(area) ? 'and at least' : 'and'}</span>
        {simple(area) ? (
          <span className="an-num">
            <input type="number" inputMode="decimal" min={0} step="any" placeholder="any" aria-label="Minimum total area"
                   aria-invalid={!!a.error} value={area.mode === 'min' ? area.a : ''} onChange={typed(area, setArea)} />
            <select aria-label="Area unit" value={area.unit} onChange={e => setArea(convertDraft(area, e.target.value as AreaUnit))}>
              {(Object.keys(AREA_UNITS) as AreaUnit[]).map(u => <option key={u} value={u}>{AREA_UNITS[u].label}</option>)}
            </select>
          </span>
        ) : <button type="button" className="an-custom" onClick={() => setMore(true)} title="Change it under More options">{areaText || 'custom'}</button>}
        <button type="submit" className="primary an-go" disabled={!dirty || invalid}>Search</button>
      </div>

      {(c.error || a.error) && <p className="hint err" role="alert">{c.error ?? a.error}</p>}
      <div className="an-subrow">
        {dirty && !invalid
          ? <p className="hint an-hint" role="status">Press <b>Search</b> to show the result.</p>
          : <p className="hint an-hint">Each {noun.one} is judged on its <b>own</b> water bodies; the area is the <b>total</b> of all of them in it.
            {levelDraft === 'panchayat' && panchayatsLoaded === false && <> <b>No gram panchayat boundaries are loaded yet</b>, so nothing can be listed at this level. <PanchayatHowTo /></>}</p>}
        <span className="an-subacts">
          <button type="button" className="small ghost an-morebtn" aria-expanded={more} aria-controls={`${uid}-more`} onClick={() => setMore(m => !m)}>
            {more ? 'Fewer options ▴' : 'More options ▾'}
          </button>
          {canReset && <button type="button" className="small ghost" onClick={onReset}>Reset all</button>}
        </span>
      </div>

      {more && (
        <div className="an-morepanel" id={`${uid}-more`}>
          <div>
            <h3>Number of water bodies</h3>
            <CriterionFields id={`${uid}-count`} kind="count" draft={count} onChange={setCount} error={c.error} />
            <p className="hint">Each water body is counted once, in the {noun.one} that holds its centre.</p>
          </div>
          <div>
            <h3>Total area</h3>
            <CriterionFields id={`${uid}-area`} kind="area" draft={area} onChange={setArea} error={a.error} unitLabel={AREA_UNITS[area.unit].label} />
            <p className="hint">The total of the areas of all water bodies in the {noun.one}, not the size of one pond. A pond on a boundary shares its area between both sides.
              1 ha ≈ 2.47105 acres · 1 km² ≈ 247.105 acres.</p>
          </div>
          <div>
            <h3>Only count water bodies…</h3>
            <label className="field" htmlFor={`${uid}-pond`}>of at least (acres each)</label>
            <input id={`${uid}-pond`} type="number" min={0} step="any" inputMode="decimal" placeholder="any size" value={pond}
                   aria-invalid={!!pondError} onChange={e => setPond(e.target.value)} />
            {pondError && <p className="hint err" role="alert">{pondError}</p>}
            <div className="row">
              <div>
                <label className="field" htmlFor={`${uid}-survey`}>Survey status</label>
                <select id={`${uid}-survey`} value={survey} onChange={e => setSurvey(e.target.value)}>
                  {SURVEY_OPTIONS.map(o => <option key={o.v} value={o.v}>{o.l}</option>)}
                </select>
              </div>
              <div>
                <label className="field" htmlFor={`${uid}-road`}>Distance to a road</label>
                <select id={`${uid}-road`} value={road} onChange={e => setRoad(e.target.value)}>
                  {ROAD_OPTIONS.map(o => <option key={o.v} value={o.v}>{o.l}</option>)}
                </select>
              </div>
            </div>
            <p className="hint">These narrow which water bodies are counted <b>before</b> the numbers above are checked.</p>
          </div>
        </div>
      )}
    </form>
  );
}

