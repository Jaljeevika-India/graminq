import { useMemo, useState } from 'react';
import { fmt } from '../lib/format';
import { arcPath, findSlice, OTHER, pctText, sliceAngles, sliceColour, type Metric, type Slice } from '../lib/shareRing';
import { filterVillages, keyOf, summarise, topVillages, acresOf, type VillageRow } from '../lib/villageCharts';
import BarList from './BarList';

const SIZE = 224;
const C = SIZE / 2;
const R1 = 104;          // outer radius
const R0 = 66;           // inner radius (the hole holds the number)
const POP = 7;           // how far a picked slice slides out, in pixels

const acresText = (n: number) => `${fmt(n, n >= 100 ? 0 : 1)} acres`;
const short = (s: string, n = 17) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * A ring that shows how the water is shared between blocks (or, inside one block, between villages). Click a slice, or a name in the list
 * beside it, and the panel next to it shows what is inside: the numbers, the villages with most water, and a button to look at it alone.
 * The list is also the table of the numbers.
 */
export default function ShareRing({ slices, level, metric, selectedKey, onSelect, rows, selectedVillage, onPickVillage, onLookAlone, note }: {
  slices: Slice[];
  level: 'block' | 'village';
  metric: Metric;
  /** key of the picked slice (or of a place inside "Other") */
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
  /** the villages being charted (for the numbers of a picked block) */
  rows: VillageRow[];
  selectedVillage: string | null;
  onPickVillage: (key: string | null) => void;
  onLookAlone: (block: string) => void;
  note?: string;
}) {
  const [hot, setHot] = useState<string | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number; s: Slice } | null>(null);
  const angles = useMemo(() => sliceAngles(slices), [slices]);
  const total = useMemo(() => slices.reduce((t, s) => t + s.value, 0), [slices]);
  const noun = level === 'block' ? 'block' : 'village';
  const valueText = (s: { ponds: number; acres: number }) => (metric === 'ponds' ? fmt(s.ponds) : acresText(s.acres));
  const otherText = (s: { ponds: number; acres: number }) => (metric === 'ponds' ? acresText(s.acres) : `${fmt(s.ponds)} water bodies`);

  const picked = findSlice(slices, selectedKey);
  const drawnKey = picked?.drawnIn.key ?? null;                  // the slice that stands out: the picked one, or "Other" when a small place is picked
  const hover = findSlice(slices, hot);
  const centre = hover ?? picked;

  const press = (key: string) => (e: React.KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(key); } };

  return (
    <div className="ring">
      <div className="ring-fig">
        <svg className="ring-svg" viewBox={`0 0 ${SIZE} ${SIZE}`} role="group" aria-label={`Share of the water by ${noun}`}>
          {slices.map((s, i) => {
            const a = angles[i];
            const on = drawnKey === s.key;
            const dx = on ? Math.sin(a.mid) * POP : 0;
            const dy = on ? -Math.cos(a.mid) * POP : 0;
            const dim = (hot ?? drawnKey) != null && (hot ?? drawnKey) !== s.key;
            return (
              <path key={s.key} d={arcPath(C, C, R1 - POP, R0, a.a0, a.a1)} fill={sliceColour(slices, i)} className="ring-slice"
                    style={{ transform: `translate(${dx}px, ${dy}px)`, opacity: dim ? 0.45 : 1 }}
                    tabIndex={0} role="button" aria-pressed={on}
                    aria-label={`${s.name}: ${valueText(s)}, ${pctText(s.share)}. Click to see what is inside.`}
                    onClick={() => onSelect(s.key)} onKeyDown={press(s.key)}
                    onMouseEnter={() => setHot(s.key)} onMouseLeave={() => { setHot(null); setTip(null); }}
                    onFocus={() => setHot(s.key)} onBlur={() => setHot(null)}
                    onMouseMove={e => setTip({ x: e.clientX, y: e.clientY, s })} />
            );
          })}
          <g className="ring-centre" pointerEvents="none" textAnchor="middle">
            {centre ? (
              <>
                <text x={C} y={C + 4} className="rc-big">{pctText(centre.slice.share)}</text>
                <text x={C} y={C + 24} className="rc-small">{short(centre.slice.name)}</text>
              </>
            ) : (
              <>
                <text x={C} y={C + 4} className="rc-big">{metric === 'ponds' ? fmt(total) : fmt(total, 0)}</text>
                <text x={C} y={C + 24} className="rc-small">{metric === 'ponds' ? 'water bodies' : 'acres of water'}</text>
              </>
            )}
          </g>
        </svg>
        {tip && (
          <div className="chart-tip" style={{ left: tip.x + 14, top: tip.y + 10 }}>
            <b>{tip.s.name}</b><br />{valueText(tip.s)} · {pctText(tip.s.share)}<br />{otherText(tip.s)}
            <br /><span style={{ opacity: .75 }}>Click to see what is inside</span>
          </div>
        )}
      </div>

      <div className="ring-list" role="group" aria-label={`The ${noun}s, with their numbers`}>
        {slices.map((s, i) => (
          <button key={s.key} type="button" className={'ring-row' + (drawnKey === s.key ? ' on' : '')} aria-pressed={drawnKey === s.key}
                  onClick={() => onSelect(s.key)} onMouseEnter={() => setHot(s.key)} onMouseLeave={() => setHot(null)}>
            <i className="rdot" style={{ background: sliceColour(slices, i) }} aria-hidden="true" />
            <span className="nm" title={s.name}>{s.name}</span>
            <span className="vl">{valueText(s)}</span>
            <span className="pc">{pctText(s.share)}</span>
          </button>
        ))}
        {note && <p className="hint" style={{ margin: '6px 0 0' }}>{note}</p>}
      </div>

      <div className="ring-detail" aria-live="polite">
        {!picked ? (
          <div className="rd-empty">
            <b>Click a slice to see what is inside</b>
            <span>The biggest {noun} is <b>{slices[0]?.name}</b>, with {pctText(slices[0]?.share ?? 0)} of the {metric === 'ponds' ? 'water bodies' : 'water'}.</span>
          </div>
        ) : (
          <Detail picked={picked} level={level} metric={metric} rows={rows} selectedVillage={selectedVillage}
                  onPickVillage={onPickVillage} onLookAlone={onLookAlone} onSelect={onSelect} />
        )}
      </div>
    </div>
  );
}

function Detail({ picked, level, metric, rows, selectedVillage, onPickVillage, onLookAlone, onSelect }: {
  picked: NonNullable<ReturnType<typeof findSlice>>; level: 'block' | 'village'; metric: Metric; rows: VillageRow[]; selectedVillage: string | null;
  onPickVillage: (key: string | null) => void; onLookAlone: (block: string) => void; onSelect: (key: string | null) => void;
}) {
  const s = picked.slice;
  const isGroup = s.key === OTHER;
  const place = level === 'block' ? 'block' : 'village';
  const inBlock = useMemo(() => (level === 'block' && !isGroup ? filterVillages(rows, { block: s.name, search: '' }) : []), [rows, level, isGroup, s.name]);
  const sum = useMemo(() => summarise(inBlock), [inBlock]);
  const top = useMemo(() => topVillages(inBlock, metric, 5), [inBlock, metric]);
  const village = level === 'village' && !isGroup ? rows.find(r => keyOf(r) === s.key) ?? null : null;
  const what = metric === 'ponds' ? 'water bodies' : 'water';

  return (
    <div className="rd">
      <div className="rd-head">
        <i className="rdot big" style={{ background: picked.colour }} aria-hidden="true" />
        <div className="rd-title">
          <b>{s.name}</b>
          {village?.block && <span className="muted small">{village.block}</span>}
          {isGroup && <span className="muted small">together</span>}
        </div>
        <button type="button" className="small auto rd-x" onClick={() => onSelect(null)} aria-label="Close the details">×</button>
      </div>
      <p className="rd-share"><b>{pctText(s.share)}</b> of all the {what} shown</p>

      <div className="rd-figs">
        {level === 'block' && !isGroup && <div><span>Villages</span><b>{fmt(sum.villages)}</b></div>}
        <div><span>Water bodies</span><b>{fmt(s.ponds)}</b></div>
        <div><span>Water</span><b>{fmt(s.acres, s.acres >= 100 ? 0 : 1)}</b><small>acres</small></div>
      </div>

      {isGroup && (
        <>
          <div className="chart-title">What is inside</div>
          <BarList bars={s.members.slice(0, 8).map(m => ({ key: m.key, label: m.name, value: metric === 'ponds' ? m.ponds : Math.round(m.acres * 10) / 10, sub: metric === 'ponds' ? `${fmt(m.acres, 1)} acres` : `${fmt(m.ponds)} water bodies` }))}
                   unit={metric === 'acres' ? ' acres' : ''} onSelect={onSelect} hint={`Click to see this ${place}`} />
          {s.members.length > 8 && <p className="hint">The 8 biggest out of {fmt(s.members.length)}.</p>}
        </>
      )}

      {level === 'block' && !isGroup && (
        <>
          <div className="chart-title">Villages with the most {what} here</div>
          <BarList bars={top.map(r => ({ key: keyOf(r), label: r.name, value: metric === 'ponds' ? r.ponds : Math.round(acresOf(r) * 10) / 10, sub: metric === 'ponds' ? acresText(acresOf(r)) : `${fmt(r.ponds)} water bodies` }))}
                   unit={metric === 'acres' ? ' acres' : ''} activeKeys={selectedVillage ? [selectedVillage] : []} onSelect={onPickVillage} hint="Click to find it on the map" emptyText="No village here has water." />
        </>
      )}

      {village && <p className="hint" style={{ margin: '4px 0 0' }}>This village is marked on the map and in the bars.</p>}

      {level === 'block' && !isGroup && (
        <div className="rd-acts">
          <button type="button" className="small primary" onClick={() => onLookAlone(s.name)}>Look at this block alone</button>
        </div>
      )}
    </div>
  );
}
