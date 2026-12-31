import { useState } from 'react';
import { fmt } from '../lib/format';
import { SkeletonBars } from './Skeleton';

export interface Bar { key: string; label: string; value: number; sub?: string }

/**
 * Horizontal bar list: one series, one hue, values in ink beside each bar.
 * Hovering a row shows a tooltip; clicking a row calls onSelect (e.g. filter the map).
 */
export default function BarList({ bars, activeKeys = [], onSelect, unit = '', emptyText = 'No data', max, loading, hint = 'Click to filter' }: {
  bars: Bar[]; activeKeys?: string[]; onSelect?: (key: string) => void; unit?: string; emptyText?: string; max?: number;
  loading?: boolean; hint?: string;
}) {
  const [tip, setTip] = useState<{ x: number; y: number; b: Bar } | null>(null);
  const m = Math.max(1, max ?? 0, ...bars.map(b => b.value));
  const total = bars.reduce((s, b) => s + b.value, 0);
  if (!bars.length) return loading ? <SkeletonBars n={5} /> : <p className="hint">{emptyText}</p>;
  return (
    <>
      <div className="bars" role="list">
        {bars.map(b => (
          <div
            key={b.key}
            role="listitem"
            className={'rowc' + (activeKeys.includes(b.key) ? ' row-active' : '')}
            tabIndex={onSelect ? 0 : -1}
            aria-label={`${b.label}: ${fmt(b.value)}${unit}`}
            onClick={() => onSelect?.(b.key)}
            onKeyDown={e => { if (onSelect && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onSelect(b.key); } }}
            onMouseMove={e => setTip({ x: e.clientX, y: e.clientY, b })}
            onMouseLeave={() => setTip(null)}
          >
            <span className="lab" title={b.label}>{b.label}</span>
            <span className="track"><i style={{ width: `${(100 * b.value) / m}%` }} /></span>
            <span className="n">{fmt(b.value)}{unit}</span>
          </div>
        ))}
      </div>
      {tip && (
        <div className="chart-tip" style={{ left: tip.x + 14, top: tip.y + 10 }}>
          <b>{tip.b.label}</b><br />
          {fmt(tip.b.value)}{unit}{total > 0 && !unit ? ` · ${fmt((100 * tip.b.value) / total, 1)}%` : ''}
          {tip.b.sub && <><br />{tip.b.sub}</>}
          {onSelect && <><br /><span style={{ opacity: .75 }}>{hint}</span></>}
        </div>
      )}
    </>
  );
}
