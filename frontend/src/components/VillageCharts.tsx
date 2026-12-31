import { useMemo, useState } from 'react';
import { fmt } from '../lib/format';
import { blockItems, findSlice, OTHER, toSlices, villageItems, type Metric } from '../lib/shareRing';
import { acresOf, blocksOf, filterVillages, keyOf, NO_FILTER, summarise, topVillages, type VillageFilter, type VillageRow } from '../lib/villageCharts';
import BarList from './BarList';
import BubbleMap from './BubbleMap';
import ShareRing from './ShareRing';

const TOP = 10;            // villages in the bar chart
const TABLE_ROWS = 50;

const acres = (n: number) => `${fmt(n, n >= 100 ? 0 : 1)} acres`;

/**
 * Water village by village, in plain words: four numbers, a ring showing how the water is shared between blocks (click a slice to see what
 * is inside), the villages with the most water bodies (or the most water), where they are on a map. Block and village name narrow everything.
 * Picking a village in the bars or on the map picks it in both. The same numbers are in a table below.
 */
export default function VillageCharts({ rows, totalVillages, totals, title = 'Water by village', subtitle = 'Which blocks and villages have the most water', loading, village, onVillage }: {
  rows: VillageRow[];
  /** villages in all, when `rows` holds only the ones with most water */
  totalVillages?: number | null;
  /** the figures of all of them (blocks, water bodies, acres), shown in the numbers while nothing is narrowed */
  totals?: { blocks?: number; ponds: number; acres: number };
  title?: string; subtitle?: string; loading?: boolean;
  /** given with onVillage: the village name is the page's (Cluster Planning), kept the same in every view */
  village?: string; onVillage?: (v: string) => void;
}) {
  const [own, setOwn] = useState<VillageFilter>(NO_FILTER);
  const f = useMemo<VillageFilter>(() => (onVillage ? { ...own, search: village ?? '' } : own), [own, village, onVillage]);
  const setF = (n: VillageFilter) => { setOwn(n); if (onVillage && n.search !== (village ?? '')) onVillage(n.search); };
  const [sel, setSel] = useState<string | null>(null);        // the picked village (bars, map and ring follow)
  const [pick, setPick] = useState<string | null>(null);      // the picked slice of the ring (a block, or "Other")
  const [metric, setMetric] = useState<Metric>('ponds');
  const blocks = useMemo(() => blocksOf(rows), [rows]);
  const shown = useMemo(() => filterVillages(rows, f), [rows, f]);
  const sum = useMemo(() => summarise(shown), [shown]);
  const selected = sel && shown.some(r => keyOf(r) === sel) ? sel : null;
  const filtered = f.block !== '' || f.search.trim() !== '';
  const cut = totalVillages != null && totalVillages > rows.length;        // the list holds only the villages with most water
  const all = !filtered && cut ? totals : undefined;

  // the ring: the blocks, or, inside one block, the villages
  const level: 'block' | 'village' = f.block || blocks.length <= 1 ? 'village' : 'block';
  const slices = useMemo(
    () => toSlices(level === 'block' ? blockItems(shown) : villageItems(shown), metric, n => `${n} other ${level === 'block' ? 'blocks' : 'villages'}`),
    [shown, level, metric],
  );
  const ringKey = level === 'block' ? pick : pick === OTHER ? OTHER : selected;
  const ring = findSlice(slices, ringKey);
  const focus = level === 'block' && ring && ring.slice.key !== OTHER ? { block: ring.slice.name, colour: ring.colour } : null;

  const toggle = (k: string | null) => { setSel(s => (k == null || s === k ? null : k)); if (level === 'village') setPick(null); };
  const onRing = (key: string | null) => {
    if (key == null) { setPick(null); setSel(null); return; }
    if (level === 'block' || key === OTHER) { setPick(p => (p === key ? null : key)); if (level === 'village') setSel(null); return; }
    toggle(key);
  };
  const narrow = (next: VillageFilter) => { setF(next); setSel(null); setPick(null); };

  const top = useMemo(() => topVillages(shown, metric, TOP), [shown, metric]);
  const topPonds = top.length ? topVillages(shown, 'ponds', 1)[0] : null;
  const topAcres = top.length ? topVillages(shown, 'acres', 1)[0] : null;

  if (!rows.length) return loading
    ? <div className="card" style={{ marginTop: 16 }}><div className="hd"><b>{title}</b></div><div className="bd"><p className="hint" style={{ margin: 0 }}>Loading the villages…</p></div></div>
    : null;

  const other = (r: VillageRow) => (metric === 'ponds' ? acres(acresOf(r)) : `${fmt(r.ponds)} water bodies`);
  return (
    <div className="card vc" style={{ marginTop: 16 }} aria-busy={loading}>
      <div className="hd"><b>{title}</b><span className="muted small">{subtitle}</span></div>
      <div className="bd">
        <div className="vc-kpis">
          <div className="kpi"><div className="k">Villages</div><div className="v">{fmt(!filtered && cut ? totalVillages! : sum.villages)}</div>
            {!filtered && cut && <div className="s">charts show the {fmt(rows.length)} with most water</div>}</div>
          <div className="kpi"><div className="k">Water bodies</div><div className="v">{fmt(all?.ponds ?? sum.ponds)}</div></div>
          <div className="kpi"><div className="k">Water</div><div className="v">{fmt(all?.acres ?? sum.acres, 0)} <small>acres</small></div></div>
          <div className="kpi"><div className="k">Blocks</div><div className="v">{all && all.blocks == null ? '—' : fmt(all?.blocks ?? sum.blocks)}</div>
            {all && all.blocks == null && <div className="s">not counted for all villages</div>}</div>
        </div>
        {topPonds && topAcres && (
          <p className="vc-hi">
            Most water bodies: <b>{topPonds.name}</b> ({fmt(topPonds.ponds)}). Most water: <b>{topAcres.name}</b> ({acres(acresOf(topAcres))}).
          </p>
        )}

        <div className="vc-filters" role="group" aria-label="Show only">
          <div className="f">
            <label className="field" htmlFor="vc-block" style={{ marginTop: 0 }}>Block</label>
            <select id="vc-block" value={f.block} onChange={e => narrow({ ...f, block: e.target.value })}>
              <option value="">All blocks ({fmt(blocks.length)})</option>
              {blocks.map(b => <option key={b} value={b}>{b}</option>)}
            </select>
          </div>
          <div className="f grow">
            <label className="field" htmlFor="vc-search" style={{ marginTop: 0 }}>Village</label>
            <input id="vc-search" type="search" placeholder="Type a village name" value={f.search} onChange={e => setF({ ...f, search: e.target.value })} />
          </div>
          <div className="f">
            <span className="field" id="vc-by" style={{ marginTop: 0 }}>Count by</span>
            <span className="seg" role="group" aria-labelledby="vc-by">
              <button type="button" aria-pressed={metric === 'ponds'} onClick={() => setMetric('ponds')}>Water bodies</button>
              <button type="button" aria-pressed={metric === 'acres'} onClick={() => setMetric('acres')}>Water (acres)</button>
            </span>
          </div>
          {filtered && <button type="button" className="small auto" onClick={() => narrow(NO_FILTER)}>Show all</button>}
        </div>

        {!shown.length ? <p className="notice info">No village matches. <button type="button" className="link" onClick={() => narrow(NO_FILTER)}>Show all villages</button></p> : (
          <>
            {slices.length > 0 && (
              <section className="vc-ring" aria-label={level === 'block' ? 'Which blocks hold the water' : 'Which villages hold the water'}>
                <div className="chart-title">{level === 'block' ? 'Which blocks hold the water?' : f.block ? `Which villages in ${f.block} hold the water?` : 'Which villages hold the water?'}</div>
                <div className="chart-sub">Each slice is a {level}. A bigger slice means more water. Click one to see what is inside.</div>
                <ShareRing slices={slices} level={level} metric={metric} selectedKey={ring ? ringKey : null} onSelect={onRing}
                           rows={shown} selectedVillage={selected} onPickVillage={toggle} onLookAlone={block => narrow({ ...f, block })}
                           note={cut ? `Shares among the ${fmt(rows.length)} villages with the most water.` : undefined} />
              </section>
            )}

            <div className="vc-grid">
              <section aria-label="Villages with the most water">
                <div className="chart-title">Which villages have the most?</div>
                <div className="chart-sub">{metric === 'ponds' ? 'Counted in water bodies.' : 'Counted in acres of water.'} Click one to find it on the map.</div>
                <BarList
                  bars={top.map(r => ({ key: keyOf(r), label: r.name, value: metric === 'ponds' ? r.ponds : Math.round(acresOf(r) * 10) / 10, sub: `${r.block ? `${r.block} · ` : ''}${other(r)}` }))}
                  unit={metric === 'acres' ? ' acres' : ''} activeKeys={selected ? [selected] : []} onSelect={toggle} hint="Click to find it on the map" emptyText="Nothing to show." />
                {shown.length > TOP && <p className="hint">The {TOP} villages with the most, out of {fmt(shown.length)}.</p>}
              </section>
              <section aria-label="Map of the villages">
                <div className="chart-title">Where are they?</div>
                <div className="chart-sub">Each circle is a village. A bigger circle means more water.{focus ? ` The villages of ${focus.block} are coloured.` : ''}</div>
                <BubbleMap rows={shown} selectedKey={selected} onSelect={toggle} focus={focus} />
              </section>
            </div>
          </>
        )}

        <details className="vc-table">
          <summary>See the numbers in a table</summary>
          <div className="tablewrap" style={{ maxHeight: 320, overflow: 'auto', marginTop: 8 }}>
            <table>
              <thead><tr><th>Village</th><th>Block</th><th className="r">Water bodies</th><th className="r">Water (acres)</th></tr></thead>
              <tbody>
                {topVillages(shown, 'acres', TABLE_ROWS).map(r => (
                  <tr key={keyOf(r)} className={selected === keyOf(r) ? 'row-active' : undefined}>
                    <td>{r.name}</td><td>{r.block ?? '—'}</td><td className="r">{fmt(r.ponds)}</td><td className="r">{fmt(acresOf(r), acresOf(r) >= 100 ? 0 : 1)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {shown.length > TABLE_ROWS && <p className="hint">The {TABLE_ROWS} villages with the most water, out of {fmt(shown.length)}.</p>}
        </details>

        <details className="vc-table vc-help">
          <summary>How to read these charts</summary>
          <ul>
            <li><b>The ring</b> shows how the water is shared. A bigger slice means that block (or village) holds more. Click a slice, or a name beside it, and the panel shows what is inside. “Look at this block alone” narrows every chart to it.</li>
            <li><b>The bars</b> list the villages with the most water, longest bar first. Click one to find it on the map.</li>
            <li><b>The map</b> has one circle per village. A bigger circle means more water. When you click a slice of the ring, the villages of that block are coloured.</li>
            <li><b>The table</b> has the same numbers in rows.</li>
          </ul>
        </details>
      </div>
    </div>
  );
}
