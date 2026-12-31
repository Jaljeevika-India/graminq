import { useEffect, useMemo, useRef, useState } from 'react';
import { Spinner } from './Spinner';

export interface MultiOption { id: number; name: string; hint?: string | null }

const MAX_CHIPS = 6;
const ROW_H = 32;               // px: every option is this tall, so only the rows in view need to exist
const LIST_H = 264;             // px: the most the list shows at once
const OVERSCAN = 6;             // rows kept above and below the view, so a quick scroll shows no gaps

/** Only the options in view are in the page (a state has tens of thousands of villages): the list scrolls like any
 *  other, but its height is that of all the options and the rows are placed where they belong. */
function Windowed<T>({ items, render, label }: { items: T[]; render: (item: T, index: number, count: number) => React.ReactNode; label: string }) {
  const [top, setTop] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.scrollTo({ top: 0 }); setTop(0); }, [items]);     // a new search starts at the top (`items` must be stable between renders)
  const height = Math.min(LIST_H, items.length * ROW_H);
  const first = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN);
  const last = Math.min(items.length, Math.ceil((top + height) / ROW_H) + OVERSCAN);

  // Arrow keys move between options even though only the ones in view exist: the list scrolls to the next one, which is
  // then drawn and focused (Tab alone could only reach the rows that happen to be in the page).
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const el = box.current;
    const row = (document.activeElement as HTMLElement | null)?.closest('[data-ms-idx]');
    if (!el || !row) return;
    const i = Number(row.getAttribute('data-ms-idx')), page = Math.max(1, Math.floor(height / ROW_H) - 1);
    const to: Record<string, number> = { ArrowDown: i + 1, ArrowUp: i - 1, PageDown: i + page, PageUp: i - page, Home: 0, End: items.length - 1 };
    if (!(e.key in to)) return;
    e.preventDefault();
    const idx = Math.max(0, Math.min(items.length - 1, to[e.key]));
    if (idx * ROW_H < el.scrollTop) el.scrollTop = idx * ROW_H;
    else if ((idx + 1) * ROW_H > el.scrollTop + height) el.scrollTop = (idx + 1) * ROW_H - height;
    setTop(el.scrollTop);
    window.setTimeout(() => el.querySelector<HTMLInputElement>(`[data-ms-idx="${idx}"] input`)?.focus(), 0);    // after the row is drawn
  };

  return (
    <div ref={box} className="ms-list" role="listbox" aria-multiselectable="true" aria-label={label}
         style={{ height, maxHeight: LIST_H }} onScroll={e => setTop((e.target as HTMLDivElement).scrollTop)} onKeyDown={onKeyDown}>
      <div style={{ height: items.length * ROW_H, position: 'relative' }}>
        {items.slice(first, last).map((it, i) => (
          <div key={first + i} data-ms-idx={first + i} style={{ position: 'absolute', top: (first + i) * ROW_H, left: 0, right: 0, height: ROW_H }}>
            {render(it, first + i, items.length)}
          </div>
        ))}
      </div>
    </div>
  );
}

/** A dropdown with a checkbox per option: choose one, several or none (= all).
 *  Ticks are a draft until "Done" (or a click outside), so the page reloads once, not on every tick;
 *  Esc / Cancel drops the draft. Chosen names show as chips under it, each removable with one click. */
export function MultiSelect({ id, label, noun, options, value, onChange, disabled, loading, allLabel, chips = true }: {
  id: string; label: string; noun: string; options: MultiOption[]; value: number[];
  onChange: (ids: number[]) => void; disabled?: boolean; loading?: boolean; allLabel: string; chips?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<number[]>(value);
  const [q, setQ] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const byId = useMemo(() => new Map(options.map(o => [o.id, o])), [options]);
  const chosen = useMemo(() => new Set(draft), [draft]);
  const same = (a: number[], b: number[]) => a.length === b.length && a.every(x => b.includes(x));

  const commit = () => { setOpen(false); if (!same(draft, value)) onChange(draft); };
  const cancel = () => { setOpen(false); setDraft(value); };
  const latest = useRef({ commit, cancel });
  latest.current = { commit, cancel };

  useEffect(() => { if (!open) setDraft(value); }, [value, open]);
  useEffect(() => {
    if (!open) { setQ(''); return; }
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) latest.current.commit(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') latest.current.cancel(); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', key);
    setTimeout(() => search.current?.focus(), 0);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', key); };
  }, [open]);

  const needle = q.trim().toLowerCase();
  const shown = useMemo(() => (needle ? options.filter(o => o.name.toLowerCase().includes(needle) || o.hint?.toLowerCase().includes(needle)) : options),
                        [options, needle]);
  const toggle = (oid: number) => setDraft(d => (d.includes(oid) ? d.filter(v => v !== oid) : [...d, oid]));
  const plural = (n: number) => `${n} ${noun}${n === 1 ? '' : 's'}`;
  const summary = loading ? `Loading ${noun}s…`
    : !value.length ? allLabel
    : value.length === 1 ? (byId.get(value[0])?.name ?? plural(1))
    : `${plural(value.length)} selected`;
  const names = value.map(v => ({ id: v, name: byId.get(v)?.name })).filter(x => x.name);

  return (
    <div className="ms" ref={box}>
      <label className="field" htmlFor={id}>{label}<Spinner show={!!loading} /></label>
      <button id={id} type="button" className={'ms-btn' + (value.length ? ' has' : '')} disabled={disabled || loading}
              aria-haspopup="listbox" aria-expanded={open} aria-busy={loading}
              onClick={() => (open ? commit() : (setDraft(value), setOpen(true)))}>
        <span className="ms-text">{summary}</span><span className="ms-caret" aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="ms-pop card" role="dialog" aria-label={`Choose ${noun}s`}>
          {options.length > 8 && (
            <input ref={search} type="search" placeholder={`Search ${options.length} ${noun}s…`} value={q}
                   onChange={e => setQ(e.target.value)} aria-label={`Search ${noun}s`} />
          )}
          <div className="ms-actions">
            <button type="button" className="small ghost" onClick={() => setDraft(d => [...new Set([...d, ...shown.map(o => o.id)])])}>
              Select {needle ? 'shown' : 'all'}</button>
            <button type="button" className="small ghost" disabled={!draft.length} onClick={() => setDraft([])}>Clear</button>
            <span className="small muted">{draft.length ? `${draft.length} ticked` : allLabel}</span>
          </div>
          {shown.length > 0 && (
            <Windowed items={shown} label={`${noun}s`} render={(o, i, n) => (
              <label className="ms-opt" role="option" aria-selected={chosen.has(o.id)} aria-posinset={i + 1} aria-setsize={n}>
                <input type="checkbox" checked={chosen.has(o.id)} onChange={() => toggle(o.id)} />
                <span className="ms-name">{o.name}</span>{o.hint && <span className="muted small">{o.hint}</span>}
              </label>
            )} />
          )}
          {!shown.length && <p className="small muted" style={{ margin: 8 }}>{options.length ? `No ${noun} matches “${q}”.` : `No ${noun}s to choose from.`}</p>}
          {needle && shown.length > 0 && <p className="small muted" style={{ margin: '4px 6px 0' }} aria-live="polite">{shown.length} of {options.length} {noun}s match</p>}
          <div className="ms-foot">
            <button type="button" className="small ghost" onClick={cancel}>Cancel</button>
            <button type="button" className="small primary" onClick={commit}>
              {draft.length ? `Show ${plural(draft.length)}` : `Show all ${noun}s`}</button>
          </div>
        </div>
      )}
      {chips && names.length > 1 && (
        <div className="ms-chips" aria-label={`Chosen ${noun}s`}>
          {names.slice(0, MAX_CHIPS).map(x => (
            <span key={x.id} className="ms-chip">{x.name}
              <button type="button" aria-label={`Remove ${x.name}`} onClick={() => onChange(value.filter(v => v !== x.id))}>×</button></span>
          ))}
          {names.length > MAX_CHIPS && <span className="small muted">+{names.length - MAX_CHIPS} more</span>}
        </div>
      )}
    </div>
  );
}
