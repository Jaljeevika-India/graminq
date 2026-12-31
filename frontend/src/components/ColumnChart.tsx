import { useState } from 'react';
import { fmt } from '../lib/format';

export interface Column { key: string; label: string; value: number; sub?: string }

/**
 * Column chart for a spread of values (how many clusters of each size): one series, one hue, the value above each column.
 * Hovering or focusing a column shows a tooltip with its detail.
 */
export default function ColumnChart({ cols, unit = '', ariaLabel }: { cols: Column[]; unit?: string; ariaLabel: string }) {
  const [tip, setTip] = useState<{ x: number; y: number; c: Column } | null>(null);
  const max = Math.max(1, ...cols.map(c => c.value));
  const total = cols.reduce((s, c) => s + c.value, 0);
  if (!cols.length) return <p className="hint">No data</p>;
  const show = (e: { clientX: number; clientY: number }, c: Column) => setTip({ x: e.clientX, y: e.clientY, c });
  return (
    <>
      <div className="cols" role="img" aria-label={`${ariaLabel}: ${cols.map(c => `${c.label}: ${fmt(c.value)}${unit}`).join(', ')}`}>
        {cols.map(c => (
          <div
            key={c.key}
            className="col"
            tabIndex={0}
            onMouseMove={e => show(e, c)}
            onMouseLeave={() => setTip(null)}
            onFocus={e => { const r = e.currentTarget.getBoundingClientRect(); setTip({ x: r.left + r.width / 2, y: r.top, c }); }}
            onBlur={() => setTip(null)}
          >
            <span className="plot"><i style={{ height: `${(100 * c.value) / max}%` }}>{c.value > 0 && <b>{fmt(c.value)}</b>}</i></span>
            <span className="lab">{c.label}</span>
          </div>
        ))}
      </div>
      {tip && (
        <div className="chart-tip" style={{ left: tip.x + 14, top: tip.y + 10 }}>
          <b>{tip.c.label}</b><br />
          {fmt(tip.c.value)}{unit}{total > 0 ? ` · ${fmt((100 * tip.c.value) / total, 1)}%` : ''}
          {tip.c.sub && <><br />{tip.c.sub}</>}
        </div>
      )}
    </>
  );
}
