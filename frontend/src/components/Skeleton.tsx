import type { CSSProperties } from 'react';

/**
 * Skeleton placeholders: grey shapes in the layout of the content that is still loading, so the page does not
 * jump and it is clear something is coming. Hidden from screen readers; each block announces "Loading" once.
 */
export function Skeleton({ w = '100%', h = 14, r = 6, style }: { w?: number | string; h?: number; r?: number; style?: CSSProperties }) {
  return <span className="skel" aria-hidden="true" style={{ width: w, height: h, borderRadius: r, ...style }} />;
}

function Busy({ label = 'Loading' }: { label?: string }) {
  return <span className="sr-only" role="status">{label}</span>;
}

/** Lines of text. */
export function SkeletonLines({ n = 3, last = '60%' }: { n?: number; last?: string }) {
  return (
    <div className="skel-lines">
      <Busy />
      {Array.from({ length: n }, (_, i) => <Skeleton key={i} w={i === n - 1 ? last : '100%'} />)}
    </div>
  );
}

/** Statistic cards (the .kpis grid). */
export function SkeletonKpis({ n = 4, hero = true }: { n?: number; hero?: boolean }) {
  return (
    <div className="kpis" aria-busy="true">
      <Busy label="Loading statistics" />
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className={'kpi' + (hero && i === 0 ? ' hero skel-hero' : '')}>
          <Skeleton w="55%" h={10} />
          <Skeleton w="70%" h={22} style={{ margin: '8px 0 6px' }} />
          <Skeleton w="85%" h={10} />
        </div>
      ))}
    </div>
  );
}

/** Horizontal bars (BarList). */
export function SkeletonBars({ n = 5 }: { n?: number }) {
  const widths = [92, 70, 54, 38, 26, 18, 12];
  return (
    <div className="bars" aria-busy="true">
      <Busy />
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className="rowc skel-row">
          <Skeleton w="80%" h={11} />
          <span className="track"><Skeleton w={`${widths[i % widths.length]}%`} h={10} r={3} /></span>
          <Skeleton w={36} h={11} />
        </div>
      ))}
    </div>
  );
}

/** A table: header and rows. */
export function SkeletonTable({ rows = 8, cols = 5 }: { rows?: number; cols?: number }) {
  return (
    <div className="tbl-wrap" aria-busy="true">
      <Busy label="Loading table" />
      <table>
        <thead><tr>{Array.from({ length: cols }, (_, c) => <th key={c}><Skeleton w={c === 0 ? 90 : 60} h={10} /></th>)}</tr></thead>
        <tbody>
          {Array.from({ length: rows }, (_, r) => (
            <tr key={r}>{Array.from({ length: cols }, (_, c) => (
              <td key={c}><Skeleton w={c === 0 ? '80%' : `${45 + ((r * 7 + c * 13) % 40)}%`} h={12} /></td>
            ))}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A whole page while its first data loads: title, a large panel (map) and detail cards. */
export function SkeletonPage({ map = true, cards = 2 }: { map?: boolean; cards?: number }) {
  return (
    <div className="page" aria-busy="true">
      <Busy label="Loading page" />
      <div className="page-title"><Skeleton w={220} h={26} /><Skeleton w={80} h={20} r={10} /></div>
      <div className="grid2" style={{ marginTop: 8 }}>
        {map && <div className="card skel-panel"><Skeleton w="100%" h={300} r={8} /></div>}
        {Array.from({ length: cards }, (_, i) => (
          <div key={i} className="card"><div className="bd"><Skeleton w="40%" h={16} style={{ marginBottom: 14 }} /><SkeletonLines n={6} /></div></div>
        ))}
      </div>
    </div>
  );
}
