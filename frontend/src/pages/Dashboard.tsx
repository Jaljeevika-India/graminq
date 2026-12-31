import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import AdminSelector from '../components/AdminSelector';
import BoundaryForm, { type Boundary } from '../components/BoundaryForm';
import { Skeleton } from '../components/Skeleton';
import BarList from '../components/BarList';
import FilterPanel from '../components/FilterPanel';
import MapView, { type BBox, type RefLayer } from '../components/MapView';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useFilters } from '../lib/filters';
import { fmt, fmtHa } from '../lib/format';
import type { Breakdown, Stats } from '../lib/types';
import { useApi, useMeta } from '../lib/useApi';

const STATE_SHORTCUTS: { id: number; name: string; count: string; bbox: [number, number, number, number] }[] = [
  { id: 70000001, name: 'West Bengal', count: '3.96L', bbox: [85.82, 21.53, 89.87, 27.22] },
  { id: 10000001, name: 'Maharashtra', count: '1.82L', bbox: [72.64, 15.61, 80.90, 22.03] },
  { id: 1, name: 'Bihar', count: '1.52L', bbox: [83.33, 24.26, 88.29, 27.45] },
  { id: 30000001, name: 'Madhya Pradesh', count: '1.42L', bbox: [74.03, 21.07, 82.81, 26.87] },
  { id: 60000001, name: 'Andhra Pradesh', count: '76K', bbox: [76.76, 12.62, 84.77, 19.17] },
  { id: 20000001, name: 'Telangana', count: '48K', bbox: [77.24, 15.84, 81.32, 19.92] },
];

export default function Dashboard() {
  const { filters, update, setRegion, clearAttributeFilters, query } = useFilters();
  const { can, user } = useAuth();
  const meta = useMeta();
  const nav = useNavigate();
  const stats = useApi<Stats>(`/water-bodies/stats${query}`);
  const brk = useApi<Breakdown>(`/water-bodies/breakdown${query}`);
  const [fitTo, setFitTo] = useState<{ bbox: BBox; key: number } | null>(null);
  const [regionGeom, setRegionGeom] = useState<GeoJSON.Geometry | null>(null);
  const [regionName, setRegionName] = useState<string[]>([]);
  const [drawing, setDrawing] = useState(false);
  // boundaries drawn on the map: everyone sees them, admins draw / change / delete them
  const bounds = useApi<GeoJSON.FeatureCollection>('/boundaries');
  const [drawingBoundary, setDrawingBoundary] = useState(false);
  const [newOutline, setNewOutline] = useState<GeoJSON.Polygon | null>(null);
  const [openBoundary, setOpenBoundary] = useState<Boundary | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [refLayers, setRefLayers] = useState<RefLayer[]>([]);

  useEffect(() => {
    if (!can('admin', 'analyst')) return;
    api<RefLayer[]>('/layers').then(ls => setRefLayers(ls.filter(l => !['waterbody', 'admin'].includes(l.category)))).catch(() => undefined);
  }, [can]);

  // deepest chosen level and its ids (several may be chosen: outline them all, name them as a count)
  const deepLevel = (['village', 'panchayat', 'block', 'district', 'state'] as const).find(l => filters[l]?.length);
  const deepIds = deepLevel ? filters[deepLevel]! : [];
  const deepKey = deepIds.join(',');
  const zoomedOnce = useRef(false);
  useEffect(() => {
    if (!deepIds.length) { setRegionGeom(null); setRegionName([]); return; }
    let live = true;
    // every chosen unit's outline in one request (one request per unit used to queue up behind each other)
    api<any[]>(`/admin-units/outlines?ids=${deepIds.slice(0, 60).join(',')}`).catch(() => [] as any[]).then(all => {
      const us = all.filter(Boolean);
      if (!live || !us.length) return;
      setRegionGeom(us.length === 1 ? us[0].geometry : { type: 'GeometryCollection', geometries: us.map(u => u.geometry).filter(Boolean) });
      // opening a shared/bookmarked link: zoom to the selected area once
      const b = us.reduce((a: number[] | null, u) => (!u.bbox ? a : !a ? [...u.bbox]
        : [Math.min(a[0], u.bbox[0]), Math.min(a[1], u.bbox[1]), Math.max(a[2], u.bbox[2]), Math.max(a[3], u.bbox[3])]), null);
      if (!zoomedOnce.current && b) setFitTo({ bbox: b as BBox, key: Date.now() });
      zoomedOnce.current = true;
      const u = us[0];
      if (deepIds.length === 1) {
        setRegionName([u.state_name, u.district_name, u.block_name, ['panchayat', 'village'].includes(u.level) ? u.name : null].filter(Boolean));
      } else {
        // several chosen: name a parent only when all of them share it (two blocks of two districts: no district)
        const same = (k: string) => (us.every(x => x[k] === u[k]) ? u[k] : null);
        const parents = [same('state_name'), deepLevel !== 'district' ? same('district_name') : null,
                         ['panchayat', 'village'].includes(deepLevel!) ? same('block_name') : null];
        const cut = parents.indexOf(null);
        setRegionName([...(cut < 0 ? parents : parents.slice(0, cut)), `${deepIds.length} ${deepLevel}s`]);
      }
    });
    return () => { live = false; };
  }, [deepKey]);  // eslint-disable-line react-hooks/exhaustive-deps

  const zoom = (bbox: AdminUnitBBox) => { if (bbox) setFitTo({ bbox: bbox as BBox, key: Date.now() }); };
  const s = stats.data;
  const openWb = (id: number) => nav(`/waterbodies/${id}${window.location.search}`);

  const areaBars = useMemo(() => (meta?.area_classes ?? []).map(c => ({ key: c.key, label: c.label, value: s?.area_classes[c.key] ?? 0 })), [meta, s]);
  const roadBars = useMemo(() => (meta?.road_buckets ?? []).map(b => ({ key: b.key, label: b.label, value: s?.road_buckets[b.key] ?? 0 })), [meta, s]);
  const surveyBars = s ? [
    { key: 'not_surveyed', label: 'Not surveyed', value: s.survey.not_surveyed },
    { key: 'surveyed', label: 'Surveyed', value: s.survey.surveyed },
    { key: 'needs_verification', label: 'Needs verification', value: s.survey.needs_verification },
    { key: 'i:required', label: 'Intervention required', value: s.intervention.required },
    { key: 'i:completed', label: 'Work completed', value: s.intervention.completed },
  ] : [];
  const childLevel = brk.data?.level;
  const unitBars = (brk.data?.rows ?? []).filter(r => r.count > 0).slice(0, 15)
    .map(r => ({ key: String(r.id), label: r.name, value: r.count, sub: `${fmtHa(r.area_ha)} of water` }));
  const areaByUnit = [...(brk.data?.rows ?? [])].sort((a, b) => b.area_ha - a.area_ha).slice(0, 15)
    .filter(r => r.area_ha > 0).map(r => ({ key: String(r.id), label: r.name, value: Math.round(r.area_ha), sub: `${fmt(r.count)} water bodies` }));

  const drill = (id: string) => {
    const n = Number(id);
    if (childLevel === 'district') setRegion({ state: filters.state, district: [n] });
    else if (childLevel === 'block') setRegion({ state: filters.state, district: filters.district, block: [n] });
    else if (childLevel === 'village') setRegion({ state: filters.state, district: filters.district, block: filters.block, village: [n] });
    api<any>(`/admin-units/${n}`).then(u => u.bbox && zoom(u.bbox)).catch(() => undefined);
  };
  const roadClick = (k: string) => {
    const b = meta?.road_buckets.find(x => x.key === k);
    if (b) update({ road_max: filters.road_max === (b.hi ?? undefined) ? undefined : b.hi ?? undefined, road_min: b.hi == null ? b.lo ?? undefined : undefined });
  };
  const surveyClick = (k: string) => {
    if (k.startsWith('i:')) { const v = k.slice(2); update({ intervention: filters.intervention?.includes(v) ? undefined : [v] }); }
    else update({ survey: filters.survey?.includes(k) ? undefined : [k] });
  };

  const dim = stats.loading ? 'loading-dim' : '';
  const areaShown = s ? (s.region_area_ha ?? s.total_area_ha) : null;

  return (
    <div className="dash">
      <aside className={'side' + (collapsed ? ' collapsed' : '')}>
        <button className="panel-toggle" onClick={() => setCollapsed(c => !c)} aria-expanded={!collapsed}>
          {s ? <b>{fmt(s.total)} water bodies</b> : 'Filters & statistics'} &nbsp;{collapsed ? '▲' : '▼'}
        </button>
        <section>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
            <h2 style={{ margin: 0 }}>Select area {regionName.length > 0 && <span className="aside crumb">{regionName.join(' › ')}</span>}</h2>
            {filters.state?.length ? (
              <button className="small ghost" style={{ fontSize: 11, padding: '1px 6px', height: 'auto' }} onClick={() => setRegion({})}>Clear</button>
            ) : null}
          </div>
          <div className="state-quick-chips" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, margin: '8px 0 10px' }}>
            {STATE_SHORTCUTS.map(sc => {
              const active = filters.state?.length === 1 && filters.state[0] === sc.id;
              return (
                <button
                  key={sc.id}
                  type="button"
                  className={`small ${active ? 'primary' : 'ghost'}`}
                  style={{
                    fontSize: 11,
                    padding: '2px 8px',
                    borderRadius: 12,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                  }}
                  onClick={() => {
                    if (active) {
                      setRegion({});
                    } else {
                      setRegion({ state: [sc.id] });
                      zoom(sc.bbox);
                    }
                  }}
                  title={`Focus on ${sc.name} (${sc.count} water bodies)`}
                >
                  <span>{sc.name}</span>
                  <span style={{ opacity: 0.7, fontSize: 10, fontWeight: 600 }}>{sc.count}</span>
                </button>
              );
            })}
          </div>
          <AdminSelector value={filters} onChange={setRegion} onZoom={zoom} />
        </section>

        <section className={dim}>
          {user?.role === 'field' && (
            <div className="notice info" style={{ marginBottom: 12, display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 12px' }}>
              <span className="small">Field Mode: Viewing all water bodies.</span>
              <Link to="/my-work" className="btn small primary" style={{ marginLeft: 8 }}>My Assigned Work</Link>
            </div>
          )}
          {stats.error && <p className="notice error">{stats.error}</p>}
          <div className="kpis">
            <div className="kpi hero">
              <div className="k">Water bodies{regionName.length ? ` in ${regionName[regionName.length - 1]}` : ''}</div>
              <div className="v">{s ? fmt(s.total) : <Skeleton w={64} h={20} />}</div>
              <div className="s">{s && s.total ? `${fmt(s.cross_boundary)} cross a boundary · ${fmt(s.unassigned_admin)} outside mapped villages` : ' '}</div>
            </div>
            <div className="kpi"><div className="k">Total area</div><div className="v">{s ? fmtHa(areaShown) : <Skeleton w={64} h={20} />}</div>
              <div className="s">{s?.region_area_ha != null ? 'inside selected area' : 'mapped water area'}</div></div>
            <div className="kpi"><div className="k">Average size</div><div className="v">{s ? fmtHa(s.avg_area_ha) : <Skeleton w={64} h={20} />}</div><div className="s">per water body</div></div>
            <div className="kpi click" onClick={() => s?.largest && openWb(s.largest.id)} title="Open largest">
              <div className="k">Largest</div><div className="v">{s ? fmtHa(s.largest?.area_ha) : <Skeleton w={64} h={20} />}</div><div className="s">{s?.largest?.village ?? ' '}</div></div>
            <div className="kpi click" onClick={() => s?.smallest && openWb(s.smallest.id)} title="Open smallest">
              <div className="k">Smallest</div><div className="v">{s ? fmtHa(s.smallest?.area_ha) : <Skeleton w={64} h={20} />}</div><div className="s">{s?.smallest?.village ?? ' '}</div></div>
            <div className="kpi click" onClick={() => update({ area_min: filters.area_min === 1 ? undefined : 1, area_max: undefined })}>
              <div className="k">&gt; 1 ha</div><div className="v">{s ? fmt(s.gt1) : <Skeleton w={64} h={20} />}</div><div className="s">click to filter</div></div>
            <div className="kpi click" onClick={() => update({ area_min: filters.area_min === 3 ? undefined : 3, area_max: undefined })}>
              <div className="k">&gt; 3 ha</div><div className="v">{s ? fmt(s.gt3) : <Skeleton w={64} h={20} />}</div><div className="s">click to filter</div></div>
            <div className="kpi click" onClick={() => update({ road_max: filters.road_max === 500 ? undefined : 500 })}>
              <div className="k">&lt; 500 m road</div><div className="v">{s ? (s.roads_loaded ? fmt(s.road.lt500) : '—') : <Skeleton w={64} h={20} />}</div>
              <div className="s">{s?.roads_loaded ? `${fmt(s.road.lt100)} within 100 m` : 'no road layer'}</div></div>
            <div className="kpi click" onClick={() => update({ survey: filters.survey?.[0] === 'not_surveyed' ? undefined : ['not_surveyed'] })}>
              <div className="k">Not surveyed</div><div className="v">{s ? fmt(s.survey.not_surveyed) : <Skeleton w={64} h={20} />}</div><div className="s">{s ? `${fmt(s.survey.surveyed)} surveyed` : ' '}</div></div>
          </div>
          <div className="side-actions">
            <Link className="btn small" to={`/explorer${window.location.search}`}>Open as table</Link>
            {can('admin', 'analyst') && <Link className="btn small primary" to={`/clusters${window.location.search}`}>Plan clusters</Link>}
          </div>
        </section>

        <FilterPanel filters={filters} update={update} meta={meta} stats={s} onClear={clearAttributeFilters}
                     drawing={drawing} onDraw={() => setDrawing(d => !d)} />

        <section className={dim}>
          <h2>Water bodies by area</h2>
          <BarList loading={!s} bars={areaBars} activeKeys={filters.area_class} onSelect={k => {
            const cur = filters.area_class ?? [];
            update({ area_class: cur.includes(k) ? cur.filter(x => x !== k) : [...cur, k] });
          }} />
        </section>

        {childLevel && (
          <section className={brk.loading ? 'loading-dim' : ''}>
            <h2>Water bodies by {childLevel} <span className="aside muted">top {Math.min(15, unitBars.length)}</span></h2>
            <BarList loading={!brk.data} bars={unitBars} onSelect={drill} emptyText="No water bodies in this selection." />
            {!!brk.data?.unassigned && <p className="hint">{fmt(brk.data.unassigned)} are outside the mapped {childLevel}s.</p>}
            <h3 style={{ margin: '14px 0 8px' }}>Water area by {childLevel} (ha)</h3>
            <BarList loading={!brk.data} bars={areaByUnit} onSelect={drill} unit=" ha" emptyText="No area to show." />
            <p className="hint">A water body on a boundary shares its area between both sides.</p>
          </section>
        )}

        <section className={dim}>
          <h2>Distance to nearest road</h2>
          {s && !s.roads_loaded ? <p className="hint">Road distances appear once a road layer is uploaded.</p> :
            <BarList loading={!s} bars={roadBars} onSelect={roadClick} />}
          {s?.roads_loaded && <p className="hint">{fmt(s.road.lt100)} within 100 m · {fmt(s.road.lt500)} within 500 m · {fmt(s.road.lt1000)} within 1 km</p>}
        </section>

        <section className={dim}>
          <h2>Survey & intervention status</h2>
          <BarList loading={!s} bars={surveyBars} onSelect={surveyClick}
                   activeKeys={[...(filters.survey ?? []), ...(filters.intervention ?? []).map(x => 'i:' + x)]} />
        </section>

        <section>
          <p className="hint">
            Numbers update with your filters. A water body on a boundary is counted once, where its centre lies.
            Areas and distances are measured by the app.
            {s && s.area_unknown > 0 && ` ${fmt(s.area_unknown)} records are points without an area.`}
          </p>
        </section>
      </aside>

      <MapView
        tileQuery={query}
        fitTo={fitTo}
        selectionGeom={regionGeom}
        onOpenDetails={openWb}
        drawing={drawing || drawingBoundary}
        boundaryDrawing={drawingBoundary}
        polygon={filters.polygon}
        onDrawDone={poly => {
          if (drawingBoundary) { setDrawingBoundary(false); if (poly) setNewOutline(poly); return; }
          setDrawing(false); if (poly) update({ polygon: poly });
        }}
        boundaries={bounds.data}
        onBoundaryClick={id => setOpenBoundary((bounds.data?.features.find(f => f.properties?.id === id) as Boundary) ?? null)}
        onStartBoundary={can('admin') ? () => { setDrawing(false); setDrawingBoundary(v => !v); } : undefined}
        refLayers={refLayers}
      />
      {newOutline && (
        <BoundaryForm geometry={newOutline} isAdmin={can('admin')} onClose={() => setNewOutline(null)}
                      onSaved={f => { setNewOutline(null); bounds.reload(); setOpenBoundary(f); }} onDeleted={() => undefined} />
      )}
      {openBoundary && (
        <BoundaryForm key={openBoundary.properties.id} feature={openBoundary} isAdmin={can('admin')} onClose={() => setOpenBoundary(null)}
                      onSaved={f => { bounds.reload(); setOpenBoundary(f); }}
                      onDeleted={() => { setOpenBoundary(null); bounds.reload(); }} />
      )}
    </div>
  );
}

type AdminUnitBBox = [number, number, number, number] | null;
