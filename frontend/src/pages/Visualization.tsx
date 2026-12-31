import { useMemo, useState } from 'react';
import AdminSelector from '../components/AdminSelector';
import BarList from '../components/BarList';
import VillageCharts from '../components/VillageCharts';
import { locationsPath, rowRegion, type LocationRow, type LocationsResponse } from '../lib/analytics';
import { useFilters } from '../lib/filters';
import { fmt } from '../lib/format';
import { useAbortableApi } from '../lib/useAbortableApi';
import { fromLocations } from '../lib/villageCharts';
import { drillLevel } from '../lib/visualization';

const CHART_VILLAGES = 600;      // villages in the charts: the ones with most water (the server keeps answers up to about 500 KB)
const PLACES_LISTED = 100;       // places asked for; the biggest 12 are drawn
const PLACES_SHOWN = 12;
const PLACE_WORDS = { state: { one: 'state', many: 'states' }, district: { one: 'district', many: 'districts' }, block: { one: 'block', many: 'blocks' } };

/**
 * Visualization: the water of a chosen place in pictures. The person chooses a state, a district or a block; the page shows which
 * places inside it hold the most water (click one to look at it alone), then its villages as bars, a map and a table.
 */
export default function Visualization() {
  const { filters, setRegion } = useFilters();
  // the Dashboard's number criteria (at least 50 water bodies ...) are not part of this page
  const scope = useMemo(() => ({ ...filters, loc_level: undefined, loc_count: undefined, loc_area: undefined }), [filters]);
  const next = drillLevel(filters);
  const [metric, setMetric] = useState<'ponds' | 'acres'>('ponds');

  const placesPath = next ? locationsPath(scope, { level: next, search: '', sort: 'area', dir: 'desc', limit: PLACES_LISTED, offset: 0 }) : null;
  const places = useAbortableApi<LocationsResponse>(placesPath, 0);
  const placeRows = useMemo<LocationRow[]>(() => {
    const d = places.data;
    if (!next || !d || d.level !== next || !d.level_available) return [];
    const val = (r: LocationRow) => (metric === 'ponds' ? r.water_bodies : r.area_acres);
    return [...d.rows].sort((a, b) => val(b) - val(a) || a.name.localeCompare(b.name)).slice(0, PLACES_SHOWN);
  }, [places.data, next, metric]);

  const villagesPath = locationsPath(scope, { level: 'village', search: '', sort: 'area', dir: 'desc', limit: CHART_VILLAGES, offset: 0 });
  const villages = useAbortableApi<LocationsResponse>(villagesPath, 0);
  const v = villages.data && villages.data.level === 'village' ? villages.data : null;
  const rows = useMemo(() => fromLocations(v?.level_available ? v.rows : []), [v]);

  const noun = next ? PLACE_WORDS[next] : null;
  const pick = (key: string) => { const r = placeRows.find(x => String(x.id) === key); if (r) setRegion(rowRegion(r)); };
  const acres = (n: number) => `${fmt(n, n >= 100 ? 0 : 1)} acres`;

  return (
    <div className="an-page">
      <header className="an-head">
        <div>
          <h1>Visualization</h1>
          <p className="muted">See where the water is. Choose a state, a district or a block, then look at the bars, the map and the table.</p>
        </div>
      </header>

      <section className="an-filterbar" aria-label="Choose a place">
        <div className="an-fb-body">
          <div className="an-fb-row">
            <span className="an-fb-label">Where</span>
            <AdminSelector layout="bar" value={filters} onChange={setRegion} />
          </div>
        </div>
      </section>

      {noun && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="hd"><b>Which {noun.many} have the most water?</b>
            <span className="muted small">Click one to look at it alone</span></div>
          <div className="bd">
            <div className="chart-sub">
              <span className="seg small" role="group" aria-label="Count by">
                <button type="button" aria-pressed={metric === 'ponds'} onClick={() => setMetric('ponds')}>Water bodies</button>
                <button type="button" aria-pressed={metric === 'acres'} onClick={() => setMetric('acres')}>Water (acres)</button>
              </span>
            </div>
            {places.error && <p className="notice error">{places.error} <button type="button" className="small auto" onClick={places.reload}>Try again</button></p>}
            <BarList
              bars={placeRows.map(r => ({
                key: String(r.id), label: r.name, value: metric === 'ponds' ? r.water_bodies : Math.round(r.area_acres * 10) / 10,
                sub: metric === 'ponds' ? acres(r.area_acres) : `${fmt(r.water_bodies)} water bodies`,
              }))}
              unit={metric === 'acres' ? ' acres' : ''} onSelect={pick} hint={`Click to look at this ${noun.one}`}
              loading={places.loading} emptyText={places.error ? '' : `No ${noun.one} with water bodies here.`} />
          </div>
        </div>
      )}

      {villages.error && <p className="notice error" style={{ marginTop: 16 }}>{villages.error} <button type="button" className="small auto" onClick={villages.reload}>Try again</button></p>}
      {v && !v.level_available && <p className="notice info" style={{ marginTop: 16 }}>No village boundaries are loaded for this place yet, so there are no village graphs.</p>}
      {v?.level_available && !rows.length && <p className="notice info" style={{ marginTop: 16 }}>No village here has water bodies.</p>}
      <VillageCharts rows={rows} totalVillages={v?.total ?? null} loading={villages.loading}
                     totals={v ? { ponds: v.totals.water_bodies, acres: v.totals.area_acres } : undefined} />
    </div>
  );
}
