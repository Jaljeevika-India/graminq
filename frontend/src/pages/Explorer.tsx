import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import AdminSelector from '../components/AdminSelector';
import FilterPanel from '../components/FilterPanel';
import MapView, { type BBox } from '../components/MapView';
import { SkeletonTable } from '../components/Skeleton';
import { Spinner } from '../components/Spinner';
import WbTable, { Pager } from '../components/WbTable';
import { api } from '../lib/api';
import { useFilters } from '../lib/filters';
import { fmt, fmtHa } from '../lib/format';
import type { WbList } from '../lib/types';
import { useApi, useMeta } from '../lib/useApi';

const SORTS = [['area_desc', 'Largest first'], ['area_asc', 'Smallest first'], ['road_asc', 'Nearest to road'], ['village', 'Village name'], ['id', 'ID']];

export default function Explorer() {
  const { filters, update, setRegion, clearAttributeFilters, query } = useFilters();
  const meta = useMeta();
  const [sort, setSort] = useState('area_desc');
  const [offset, setOffset] = useState(0);
  const limit = 50;
  const sep = query ? '&' : '?';
  const list = useApi<WbList>(`/water-bodies${query}${sep}sort=${sort}&limit=${limit}&offset=${offset}`);
  const [showFilters, setShowFilters] = useState(true);
  const [showMap, setShowMap] = useState(true);
  const [fitTo, setFitTo] = useState<{ bbox: BBox; key: number } | null>(null);
  const nav = useNavigate();
  // the map follows the list: zoom to whatever the filters select
  useEffect(() => {
    let live = true;
    api<BBox | null>(`/water-bodies/extent${query}`).then(b => {
      if (live && b) setFitTo({ bbox: b[0] === b[2] ? [b[0] - .01, b[1] - .01, b[2] + .01, b[3] + .01] : b, key: Date.now() });
    }).catch(() => undefined);
    return () => { live = false; };
  }, [query]);

  return (
    <div className="page">
      <div className="page-title">
        <h1>Water Body Explorer</h1>
        <span className="spacer" />
        <button onClick={() => setShowMap(v => !v)} aria-pressed={showMap}>{showMap ? 'Hide map' : 'Show map'}</button>
        <button onClick={() => setShowFilters(v => !v)}>{showFilters ? 'Hide filters' : 'Show filters'}</button>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: showFilters ? 'minmax(0, 340px) minmax(0, 1fr)' : '1fr', gap: 16 }} className="explorer-grid">
        {showFilters && (
          <div className="card side" style={{ position: 'static', borderRadius: 8 }}>
            <section><h2>Area</h2><AdminSelector value={filters} onChange={r => { setRegion(r); setOffset(0); }}
              onZoom={b => b && setFitTo({ bbox: b as BBox, key: Date.now() })} /></section>
            <FilterPanel filters={filters} update={p => { update(p); setOffset(0); }} meta={meta} stats={null} onClear={clearAttributeFilters} />
          </div>
        )}
        <div style={{ display: 'grid', gap: 16, minWidth: 0 }}>
        {showMap && (
          <div className="card" style={{ height: 420, position: 'relative', overflow: 'hidden' }}>
            <MapView tileQuery={query} fitTo={fitTo} onOpenDetails={id => nav(`/waterbodies/${id}${window.location.search}`)} />
          </div>
        )}
        <div className="card">
          <div className="hd" style={{ flexWrap: 'wrap' }}>
            <b>{list.data ? `${fmt(list.data.total)} water bodies` : 'Loading water bodies…'}</b>
            <Spinner show={list.loading} label={list.data ? 'Updating…' : undefined} />
            {list.data && <span className="muted">· {fmtHa(list.data.total_area_ha)} total</span>}
            <span style={{ flex: 1 }} />
            <label className="small muted" htmlFor="sort">Sort</label>
            <select id="sort" style={{ width: 'auto' }} value={sort} onChange={e => { setSort(e.target.value); setOffset(0); }}>
              {SORTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </div>
          <div className="bd">
            {list.error && <p className="notice error">{list.error}</p>}
            <div className={list.loading ? 'loading-dim' : ''}>
              {!list.data && !list.error && <SkeletonTable rows={10} cols={7} />}
              {list.data && (list.data.items.length ? <WbTable items={list.data.items} /> : <p className="hint">No water bodies match these filters.</p>)}
            </div>
            {list.data && <Pager total={list.data.total} limit={limit} offset={offset} onChange={setOffset} />}
          </div>
        </div>
        </div>
      </div>
      <style>{`@media (max-width: 820px){ .explorer-grid{ grid-template-columns: 1fr !important; } }`}</style>
    </div>
  );
}
