import { useEffect, useState } from 'react';
import { LEVEL_INFO, type Level, type LocationRow, type LocationsResponse, type SortKey, type TableQuery } from '../lib/analytics';
import { fmt } from '../lib/format';
import PanchayatHowTo from './PanchayatHowTo';
import { Skeleton } from './Skeleton';

const PAGE_SIZES = [25, 50, 100, 250];

interface Col { key: SortKey | null; label: string; cls?: string; show: (level: Level, oneState: boolean) => boolean }
const COLS: Col[] = [
  { key: 'name', label: 'Location', show: () => true },
  { key: null, label: 'Gram panchayat', show: l => l === 'village' || l === 'panchayat' },
  { key: 'block', label: 'Block / taluka', show: l => l === 'village' || l === 'panchayat' || l === 'block' },
  { key: 'district', label: 'District', show: l => l !== 'state' },
  { key: 'state', label: 'State', show: (l, oneState) => !oneState || l === 'state' },
  { key: 'count', label: 'Water bodies', cls: 'r', show: () => true },
  { key: 'area', label: 'Total area (acres)', cls: 'r', show: () => true },
  { key: 'avg', label: 'Average (acres)', cls: 'r', show: () => true },
  { key: 'villages', label: 'Villages with water', cls: 'r', show: l => l === 'state' || l === 'district' || l === 'block' },
  { key: null, label: 'Blocks with water', cls: 'r', show: l => l === 'state' || l === 'district' },
  { key: null, label: 'Coordinates', show: () => true },
];

/** The locations that meet the criteria: a page of them from the server (sorted, searched and counted there), with the
 *  states a person needs: loading, nothing found (and what to try), failed (and retry). */
export default function LocationsTable({ data, loading, error, level, table, onTable, search, onSearch, selectedId, onSelect,
                                          hasCriteria, onRetry, onExport, exporting, oneState }: {
  data: LocationsResponse | null; loading: boolean; error: string | null; level: Level; table: TableQuery;
  onTable: (p: Partial<TableQuery>) => void; search: string; onSearch: (s: string) => void;
  selectedId: number | null; onSelect: (r: LocationRow) => void; oneState: boolean;
  hasCriteria: boolean; onRetry: () => void;
  onExport: () => void; exporting: { done: number; total: number } | null;
}) {
  const noun = LEVEL_INFO[level];
  const cols = COLS.filter(c => c.show(level, oneState));
  const rows = data?.rows ?? [];
  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / table.limit));
  const page = Math.floor(table.offset / table.limit) + 1;
  const from = total ? table.offset + 1 : 0, to = Math.min(total, table.offset + rows.length);
  // the gram panchayat column is only worth its width when some row has one
  const anyPanchayat = rows.some(r => r.panchayat);
  const shownCols = cols.filter(c => c.label !== 'Gram panchayat' || anyPanchayat);
  const [jump, setJump] = useState('');
  useEffect(() => { setJump(''); }, [table.offset, total]);

  const sortBy = (k: SortKey | null) => {
    if (!k) return;
    onTable(table.sort === k ? { dir: table.dir === 'asc' ? 'desc' : 'asc', offset: 0 } : { sort: k, dir: k === 'name' || k === 'state' || k === 'district' || k === 'block' ? 'asc' : 'desc', offset: 0 });
  };

  const empty = !loading && !error && data && !rows.length;
  let emptyBody: React.ReactNode = null;
  if (empty) {
    if (!data!.level_available) {
      emptyBody = level === 'panchayat'
        ? (<><b>No gram panchayat boundaries are loaded yet</b>, so there is nothing to count water bodies in. <PanchayatHowTo /> Until then, choose Village, Block or District.</>)
        : (<><b>No {noun.many} are loaded.</b> Load the boundaries of a state to count water bodies in them.</>);
    } else if (search.trim()) {
      emptyBody = (<><b>No {noun.one} matches “{search.trim()}”.</b> Search looks at the name of the {noun.one} and of its block and district.</>);
    } else if (hasCriteria && data!.scope.locations > 0) {
      emptyBody = (<><b>None of the {fmt(data!.scope.locations)} {noun.many} meets these criteria.</b> Lower the minimum, widen the range, or choose another aggregation level
        (a district holds more water bodies than a village).</>);
    } else {
      emptyBody = (<><b>No water bodies are counted in this selection.</b> Choose other places, or remove a water-body filter.</>);
    }
  }

  return (
    <div className="an-table">
      <div className="an-table-bar">
        <div className="an-search">
          <label className="sr-only" htmlFor="an-search">Search locations</label>
          <input id="an-search" type="search" placeholder={`Search ${noun.many}, blocks or districts…`} value={search}
                 onChange={e => onSearch(e.target.value)} />
        </div>
        <label className="small muted an-size">Rows <select aria-label="Rows per page" value={table.limit} onChange={e => onTable({ limit: Number(e.target.value), offset: 0 })}>
          {PAGE_SIZES.map(n => <option key={n} value={n}>{n}</option>)}</select></label>
        <button type="button" className="small" onClick={onExport} disabled={!total || !!exporting}
                title="All matching locations as a CSV file (Excel opens it)">
          {exporting ? `Preparing… ${fmt(exporting.done)} / ${fmt(exporting.total)}` : 'Export CSV'}
        </button>
      </div>

      {error && (
        <div className="notice error an-state" role="alert">
          <b>The locations could not be loaded.</b> {error}
          <div style={{ marginTop: 6 }}><button type="button" className="small" onClick={onRetry}>Try again</button></div>
        </div>
      )}

      <div className={'tbl-wrap an-scroll' + (loading && data ? ' loading-dim' : '')} aria-busy={loading}>
        <table>
          <thead>
            <tr>
              {shownCols.map(c => (
                <th key={c.label} className={c.cls} aria-sort={c.key && table.sort === c.key ? (table.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
                  {c.key ? (
                    <button type="button" className="an-th" onClick={() => sortBy(c.key)} title={`Sort by ${c.label.toLowerCase()}`}>
                      {c.label}<span aria-hidden="true" className="an-arrow">{table.sort === c.key ? (table.dir === 'asc' ? '▲' : '▼') : ''}</span>
                    </button>
                  ) : c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {!data && loading && Array.from({ length: 8 }, (_, i) => (
              <tr key={i}>{shownCols.map(c => <td key={c.label} className={c.cls}><Skeleton w={c.cls ? 50 : '70%'} h={13} /></td>)}</tr>
            ))}
            {rows.map(r => (
              <tr key={r.id} className={'go' + (selectedId === r.id ? ' sel' : '')} onClick={() => onSelect(r)} aria-selected={selectedId === r.id}
                  tabIndex={0} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(r); } }}>
                <td><b>{r.name}</b>{r.code && level === 'village' && <span className="muted small"> · {r.code}</span>}</td>
                {anyPanchayat && shownCols.some(c => c.label === 'Gram panchayat') && <td>{r.panchayat ?? '—'}</td>}
                {shownCols.some(c => c.label === 'Block / taluka') && <td>{r.block ?? '—'}</td>}
                {shownCols.some(c => c.label === 'District') && <td>{r.district ?? '—'}</td>}
                {shownCols.some(c => c.label === 'State') && <td>{r.state ?? '—'}</td>}
                <td className="r num"><b>{fmt(r.water_bodies)}</b></td>
                <td className="r num">{fmt(r.area_acres, r.area_acres >= 100 ? 0 : 1)}</td>
                <td className="r num">{r.avg_area_acres == null ? '—' : fmt(r.avg_area_acres, 2)}</td>
                {shownCols.some(c => c.label === 'Villages with water') && <td className="r num">{fmt(r.villages)}</td>}
                {shownCols.some(c => c.label === 'Blocks with water') && <td className="r num">{fmt(r.blocks)}</td>}
                <td className="small muted num">{r.lat != null && r.lon != null ? `${r.lat.toFixed(4)}, ${r.lon.toFixed(4)}` : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {empty && <p className="an-empty">{emptyBody}</p>}
      </div>

      <div className="an-foot">
        <span className="small muted" aria-live="polite">
          {total ? <>Showing <b>{fmt(from)}–{fmt(to)}</b> of <b>{fmt(total)}</b> {total === 1 ? noun.one : noun.many}</> : (loading ? 'Loading…' : '')}
          {data && <span className="an-src" title={data.strategy === 'summary' ? 'Read from the pre-aggregated summary of the water bodies' : data.strategy === 'live' ? 'Counted from the water bodies themselves (a water-body filter is on, or the summary is being rebuilt)' : 'Answered by several databases'}>
            {' '}· {data.strategy === 'summary' ? 'pre-aggregated' : data.strategy === 'live' ? 'counted live' : 'combined'} · {data.ms < 1000 ? `${data.ms} ms` : `${(data.ms / 1000).toFixed(1)} s`}</span>}
        </span>
        <span className="an-pager">
          <button type="button" className="small" disabled={page <= 1} onClick={() => onTable({ offset: Math.max(0, table.offset - table.limit) })} aria-label="Previous page">‹ Prev</button>
          <span className="small">Page <input className="an-jump" type="number" min={1} max={pages} value={jump || page} aria-label="Page number"
            onChange={e => setJump(e.target.value)}
            onBlur={() => { const n = Math.min(pages, Math.max(1, Number(jump) || page)); setJump(''); if (n !== page) onTable({ offset: (n - 1) * table.limit }); }}
            onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} /> of {fmt(pages)}</span>
          <button type="button" className="small" disabled={page >= pages} onClick={() => onTable({ offset: table.offset + table.limit })} aria-label="Next page">Next ›</button>
        </span>
      </div>
    </div>
  );
}

