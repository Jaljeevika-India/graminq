// "How are water bodies grouped into clusters?" — the grouping rules in plain words, with presets, a
// picture of how linking works and a live one-sentence summary. Used by Cluster planning and Quick view.
import { useEffect, useState } from 'react';

export interface GroupingValue {
  radius_m: number; min_size: number; max_size: number | null; max_span_m: number | null; within: string;
  attach_m: number | null;              // add left-overs to a cluster within this distance that has room
}
export interface WithinOption { value: string; label: string }

export const PRESETS: { key: string; label: string; hint: string; v: Pick<GroupingValue, 'radius_m' | 'min_size' | 'max_size'> }[] = [
  { key: 'close', label: 'Close together', hint: 'villages with many ponds', v: { radius_m: 500, min_size: 3, max_size: 20 } },
  { key: 'standard', label: 'Standard', hint: 'recommended', v: { radius_m: 1000, min_size: 3, max_size: 25 } },
  { key: 'spread', label: 'Spread out', hint: 'few, scattered ponds', v: { radius_m: 2000, min_size: 3, max_size: 30 } },
];

const dist = (m: number) => (m >= 1000 ? `${+(m / 1000).toFixed(1)} km` : `${m} m`);

export interface NumberRule { min: number; max: number; integer?: boolean; optional?: boolean }

/** What a number box's text means: a number in range, empty (only where the box may be left empty), or not yet
 *  usable (half typed, out of range). */
export function readNumber(text: string, r: NumberRule): { ok: true; value: number | null } | { ok: false } {
  const t = text.trim();
  if (t === '') return r.optional ? { ok: true, value: null } : { ok: false };
  const n = Number(t);
  if (!Number.isFinite(n) || n < r.min || n > r.max || (r.integer && !Number.isInteger(n))) return { ok: false };
  return { ok: true, value: n };
}

const shown = (n: number | null) => (n == null ? '' : String(+n.toFixed(3)));
const plain = (n: number) => n.toLocaleString('en-IN');

/** A number box people can type in freely: the text stays as typed, a usable number counts at once, and a half-typed
 *  or out-of-range one leaves the last good value in use (said under the box) until the box is left, when the box
 *  shows that value again. Values set from outside (a ready-made rule) appear at once. */
function NumberField({ id, value, onValue, rule, unit, step, placeholder, label }: {
  id: string; value: number | null; onValue: (v: number | null) => void; rule: NumberRule; unit: string;
  step?: number; placeholder?: string; label?: string;
}) {
  const [text, setText] = useState(shown(value));
  useEffect(() => {
    const r = readNumber(text, rule);
    if (!(r.ok && r.value === value)) setText(shown(value));
  }, [value]);   // eslint-disable-line react-hooks/exhaustive-deps
  const read = readNumber(text, rule);
  return (
    <>
      <input id={id} type="number" min={rule.min} max={rule.max} step={step ?? (rule.integer ? 1 : 'any')} value={text}
             placeholder={placeholder} aria-label={label} aria-invalid={!read.ok} aria-describedby={read.ok ? undefined : `${id}-why`}
             onChange={e => {
               setText(e.target.value);
               const r = readNumber(e.target.value, rule);
               if (r.ok && r.value !== value) onValue(r.value);
             }}
             onBlur={() => { if (!readNumber(text, rule).ok) setText(shown(value)); }} />
      {!read.ok && (
        <span className="hint err" id={`${id}-why`} style={{ flexBasis: '100%', margin: 0 }}>
          Type a {rule.integer ? 'whole number' : 'number'} from {plain(rule.min)} to {plain(rule.max)}{unit}
          {rule.optional ? ', or leave it empty for no limit' : ''}. Until then {value == null ? 'no limit' : `${shown(value)}${unit}`} is used.
        </span>
      )}
    </>
  );
}

/** The rules as one sentence, so a planner can check them before previewing. */
export function rulesSentence(v: GroupingValue, withinLabel?: string): string {
  const size = v.max_size ? `${v.min_size} to ${v.max_size}` : `at least ${v.min_size}`;
  const each = [`has ${size} water bodies`];
  if (v.max_span_m) each.push(`is at most ${dist(v.max_span_m)} across`);
  if (v.within && v.within !== 'none') each.push(`stays inside one ${withinLabel ?? v.within}`);
  const joined = each.length > 1 ? `${each.slice(0, -1).join(', ')} and ${each[each.length - 1]}` : each[0];
  return `Water bodies within ${dist(v.radius_m)} of each other are grouped, also when linked through others. `
    + `Each cluster ${joined}. Water bodies that can't form a cluster of ${v.min_size} are listed as not clustered`
    + (v.attach_m ? `, unless a cluster with room is within ${dist(v.attach_m)}.` : '.');
}

export default function GroupingRules({ value, onChange, withinOptions, id = 'gr' }: {
  value: GroupingValue; onChange: (v: GroupingValue) => void; withinOptions: WithinOption[]; id?: string;
}) {
  const set = (p: Partial<GroupingValue>) => onChange({ ...value, ...p });
  const preset = PRESETS.find(p => p.v.radius_m === value.radius_m && p.v.min_size === value.min_size && p.v.max_size === value.max_size);
  const withinLabel = withinOptions.find(o => o.value === value.within)?.label.replace(/\s*\(.*$/, '').toLowerCase();
  const sizeBad = value.max_size != null && value.max_size < value.min_size;
  // a big group can always be cut into parts of min..max only when max >= 2 * min - 1
  const cutTight = !sizeBad && value.max_size != null && value.max_size < 2 * value.min_size - 1;

  return (
    <div className="rules">
      <div className="rules-presets" role="group" aria-label="Ready-made rules">
        <span className="small muted">Start from:</span>
        {PRESETS.map(p => (
          <button key={p.key} type="button" className={'chip' + (preset?.key === p.key ? ' on' : '')} aria-pressed={preset?.key === p.key}
                  onClick={() => set(p.v)} title={`${dist(p.v.radius_m)}, ${p.v.min_size}–${p.v.max_size} per cluster`}>
            {p.label} <span className="muted small">· {p.hint}</span>
          </button>
        ))}
      </div>

      <figure className="rules-fig">
        <svg viewBox="0 0 340 118" role="img" aria-label="How linking works: A, B and C are linked through B and form one cluster; D is too far and stays not clustered.">
          <g className="rules-reach">
            <circle cx="52" cy="62" r="34" /><circle cx="104" cy="44" r="34" /><circle cx="156" cy="66" r="34" />
            <circle cx="286" cy="52" r="34" />
          </g>
          <path className="rules-link" d="M52 62 L104 44 L156 66" />
          <g className="rules-in"><circle cx="52" cy="62" r="7" /><circle cx="104" cy="44" r="7" /><circle cx="156" cy="66" r="7" /></g>
          <circle className="rules-out" cx="286" cy="52" r="7" />
          <g className="rules-txt">
            <text x="52" y="66">A</text><text x="104" y="48">B</text><text x="156" y="70">C</text><text x="286" y="56">D</text>
          </g>
          <path className="rules-dim" d="M104 100 L138 100" /><text className="rules-cap" x="121" y="113">{dist(value.radius_m)}</text>
          <text className="rules-cap" x="104" y="16">one cluster</text><text className="rules-cap" x="286" y="16">not clustered</text>
        </svg>
        <figcaption className="small muted">A, B and C form <b>one cluster</b> because each is close to the next. D is too far from
          all of them, so it is <b>not clustered</b>.</figcaption>
      </figure>

      <div className="rule">
        <label className="field" htmlFor={`${id}-rad`}>1. How close must water bodies be to go together?</label>
        <div className="rule-input">Within <NumberField id={`${id}-rad`} value={value.radius_m} step={50} unit=" m"
          rule={{ min: 50, max: 20_000, integer: true }} onValue={v => set({ radius_m: v! })} /> metres of each other</div>
        <p className="hint">A larger distance makes fewer, bigger clusters. Try 500 m where ponds are close together and 2,000 m where they are scattered.</p>
      </div>

      <div className="row" style={{ alignItems: 'flex-start' }}>
        <div className="rule">
          <label className="field" htmlFor={`${id}-min`}>2. Smallest cluster</label>
          <div className="rule-input">At least <NumberField id={`${id}-min`} value={value.min_size} unit=""
            rule={{ min: 2, max: 200, integer: true }} onValue={v => set({ min_size: v! })} /> water bodies</div>
          <p className="hint">Smaller groups don't become clusters. Their water bodies are listed separately.</p>
        </div>
        <div className="rule">
          <label className="field" htmlFor={`${id}-max`}>3. Largest cluster</label>
          <div className="rule-input">At most <NumberField id={`${id}-max`} value={value.max_size} placeholder="no limit" unit=""
            rule={{ min: 2, max: 2000, integer: true, optional: true }} onValue={v => set({ max_size: v })} /> water bodies</div>
          <p className="hint">What one team can cover. Bigger groups are split.</p>
        </div>
      </div>
      {sizeBad && <p className="hint err">Largest must be at least as big as smallest.</p>}
      {cutTight && <p className="hint warn">With these sizes some big groups can't be split evenly, and a few water bodies may be left
        out. Set the largest to {2 * value.min_size - 1} or more to avoid this.</p>}

      <div className="row" style={{ alignItems: 'flex-start' }}>
        <div className="rule">
          <label className="field" htmlFor={`${id}-span`}>4. Widest cluster <span className="muted">(optional)</span></label>
          <div className="rule-input">At most <NumberField id={`${id}-span`} step={0.5} placeholder="no limit" unit=" km"
            value={value.max_span_m ? value.max_span_m / 1000 : null} rule={{ min: 0.2, max: 100, optional: true }}
            onValue={v => set({ max_span_m: v == null ? null : Math.round(v * 1000) })} /> km across</div>
          <p className="hint">Keeps travel inside a cluster short. Wider groups are split.</p>
        </div>
        <div className="rule">
          <label className="field" htmlFor={`${id}-within`}>5. Keep each cluster inside one…</label>
          <select id={`${id}-within`} value={value.within} onChange={e => set({ within: e.target.value })}>
            {withinOptions.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <p className="hint">Clusters stay inside this boundary, so each belongs to one team.</p>
        </div>
      </div>

      <div className="rule">
        <label className="check" htmlFor={`${id}-att`}>
          <input id={`${id}-att`} type="checkbox" checked={value.attach_m != null}
                 onChange={e => set({ attach_m: e.target.checked ? Math.min(10_000, 2 * value.radius_m) : null })} />
          <b>6. Add left-over water bodies to a nearby cluster</b> <span className="muted">(optional)</span>
        </label>
        {value.attach_m != null && (
          <div className="rule-input">If within <NumberField id={`${id}-attm`} step={0.1} unit=" km" label="Distance to a cluster, km"
            value={value.attach_m / 1000} rule={{ min: 0.05, max: 10 }}
            onValue={v => set({ attach_m: Math.round(v! * 1000) })} /> km
            of a cluster that still has room</div>
        )}
        {value.attach_m != null && value.attach_m <= value.radius_m && (
          <p className="hint warn">Use more than the distance in rule 1, for example {dist(Math.min(10_000, 2 * value.radius_m))}. Closer
            water bodies are already in their cluster.</p>)}
        <p className="hint">A left-over water body joins the nearest cluster in the same boundary, if that cluster still has room.</p>
      </div>

      <p className="notice info rules-sum" aria-live="polite"><b>In short:</b> {rulesSentence(value, withinLabel)}</p>
    </div>
  );
}
