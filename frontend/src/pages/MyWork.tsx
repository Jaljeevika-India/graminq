import { useEffect, useMemo, useState } from 'react';
import { Skeleton, SkeletonLines } from '../components/Skeleton';
import { Link } from 'react-router-dom';
import MapView, { type BBox } from '../components/MapView';
import { api } from '../lib/api';
import { fmt, fmtDate, fmtDist, fmtHa, label } from '../lib/format';
import { googleLegs, safeName, saveText, toGpx, type Stop } from '../lib/route';
import { useApi } from '../lib/useApi';
import { villagesInOrder } from '../lib/clusterVillages';

/** Field worker home: the water bodies assigned to me, nearest-first navigation. */
export default function MyWork() {
  const [status, setStatus] = useState('open');
  const [showAllPonds, setShowAllPonds] = useState(false);
  const list = useApi<any[]>(`/assignments?status=${status}`);
  const [fitTo, setFitTo] = useState<{ bbox: BBox; key: number } | null>(null);
  const rows = list.data ?? [];

  // Automatically zoom to the assigned water bodies
  useEffect(() => {
    if (!rows.length) return;
    const lons = rows.map(r => r.lon).filter((x): x is number => x != null);
    const lats = rows.map(r => r.lat).filter((x): x is number => x != null);
    if (lons.length && lats.length) {
      const minX = Math.min(...lons), maxX = Math.max(...lons);
      const minY = Math.min(...lats), maxY = Math.max(...lats);
      setFitTo({
        bbox: [minX - 0.015, minY - 0.015, maxX + 0.015, maxY + 0.015],
        key: Date.now(),
      });
    }
  }, [rows.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // each cluster's stops in visit order: directions in parts, or a GPX file for offline map apps
  const routes = useMemo(() => {
    const by = new Map<number, { id: number; name: string; stops: (Stop & { order: number; village: string | null })[] }>();
    for (const a of rows) {
      if (a.cluster_id == null || a.lat == null) continue;
      let r = by.get(a.cluster_id);
      if (!r) by.set(a.cluster_id, r = { id: a.cluster_id, name: a.cluster_name, stops: [] });
      r.stops.push({ lat: a.lat, lon: a.lon, order: a.visit_order ?? 0, village: a.village ?? null, name: `${a.cluster_name} · stop ${a.visit_order}`,
                     desc: [`Water body ${a.id}`, a.village, a.area_ha != null ? fmtHa(a.area_ha) : null].filter(Boolean).join(' · ') });
    }
    return [...by.values()].map(r => {
      const stops = r.stops.sort((x, y) => x.order - y.order);
      return { ...r, stops, villages: villagesInOrder(stops.map(x => x.village)) };   // where the team goes, in visit order
    });
  }, [rows]);

  return (
    <div className="page">
      <div className="page-title">
        <div>
          <h1>My assigned water bodies</h1>
          <p className="muted small" style={{ margin: '2px 0 0' }}>Field work queue, visit route orders and GPS navigation.</p>
        </div>
        <span className="spacer" />
        <div className="row" style={{ alignItems: 'center', gap: 8 }}>
          <button
            type="button"
            className={`small ${showAllPonds ? 'primary' : 'ghost'}`}
            onClick={() => setShowAllPonds(v => !v)}
            title="Toggle between only your assigned work or all water bodies"
          >
            {showAllPonds ? 'Viewing: All Water Bodies' : 'Viewing: My Assigned Only'}
          </button>
          <div className="seg">
            {['open', 'done', 'all'].map(s => (
              <button key={s} aria-pressed={status === s} onClick={() => setStatus(s)}>
                {s === 'open' ? 'To do' : s === 'done' ? 'Done' : 'All'}
              </button>
            ))}
          </div>
          <Link className="btn small auto" to="/?all=1">Full Map</Link>
        </div>
      </div>

      <div className="card" style={{ height: 380, position: 'relative', overflow: 'hidden', marginBottom: 16 }}>
        <MapView
          tileQuery={showAllPonds ? '?all=1' : '?assigned=me'}
          fitTo={fitTo}
          onOpenDetails={id => window.location.assign(`/waterbodies/${id}`)}
        />
      </div>

      {routes.length > 0 && (
        <div className="card" style={{ marginBottom: 16 }}><div className="bd">
          <b>Routes</b> <span className="small muted">each cluster in its visit order{status === 'open' ? ', only the stops still to do' : ''}</span>
          {routes.map(r => (
            <div key={r.id} className="route-bar">
              <span><b>{r.name}</b> · {r.villages.length ? <>{r.villages.length === 1 ? 'village' : 'villages'} <b>{r.villages.join(', ')}</b></> : 'no mapped village'}
                {' '}· {fmt(r.stops.length)} stop{r.stops.length === 1 ? '' : 's'}</span>
              {googleLegs(r.stops).map((l, k, all) => (
                <a key={l.from} className="btn small auto" href={l.url} target="_blank" rel="noopener">
                  {all.length > 1 ? `Part ${k + 1} (${l.from}–${l.to})` : 'Directions'}</a>
              ))}
              <button className="small auto" title="Open in Organic Maps, OsmAnd or Google Earth. Works without mobile data."
                      onClick={() => saveText(toGpx(r.name, r.stops), `${safeName(r.name)}.gpx`, 'application/gpx+xml')}>GPX</button>
            </div>
          ))}
        </div></div>
      )}

      {list.error && <p className="notice error">{list.error}</p>}
      {!list.data && !list.error && (
        <div className="stack">{[0, 1, 2].map(i => (
          <div className="card" key={i}><div className="bd"><Skeleton w="45%" h={16} style={{ marginBottom: 10 }} /><SkeletonLines n={2} /></div></div>
        ))}</div>
      )}
      {!rows.length && list.data && (
        <p className="notice info">
          No work assigned yet. Your coordinator assigns water bodies to you from Cluster Planning. You can also click <strong>Full Map</strong> above to explore all water bodies across the state.
        </p>
      )}
      <div className="stack">
        {rows.map(a => (
          <div className="card" key={a.id}>
            <div className="bd">
              <div className="row" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
                <div style={{ flex: '1 1 240px', minWidth: 0 }}>
                  {a.cluster_name && <span className="badge info" style={{ marginRight: 6 }}>{a.cluster_name} · stop {a.visit_order}</span>}
                  <b>Water body {a.id}</b> · {a.waterbody_type ?? ''} · {fmtHa(a.area_ha)}
                  <div className="small muted">{a.village ?? '—'}, {a.block ?? '—'}, {a.district ?? '—'} · road {fmtDist(a.road_dist_m)}
                    {a.due_date ? ` · due ${fmtDate(a.due_date)}` : ''}</div>
                  {a.note && <div className="small">{a.note}</div>}
                </div>
                <span className={`badge auto ${a.survey_status === 'surveyed' ? 'good' : 'gray'}`}>{label(a.survey_status)}</span>
                <button className="small auto" onClick={() => setFitTo({ bbox: [a.lon - .004, a.lat - .004, a.lon + .004, a.lat + .004], key: Date.now() })}>Show on map</button>
                <a className="btn small auto" target="_blank" rel="noopener" href={`https://www.google.com/maps/dir/?api=1&destination=${a.lat},${a.lon}`}>Navigate</a>
                <Link className="btn small primary auto" to={`/waterbodies/${a.id}`}>Survey</Link>
                {a.status === 'open' && (
                  <button className="small auto" onClick={async () => { await api(`/assignments/${a.id}`, { method: 'PATCH', json: { status: 'done' } }); list.reload(); }}>
                    Mark done
                  </button>
                )}
              </div>
            </div>
          </div>
        ))}
      </div>
      {rows.length > 0 && <p className="hint">{fmt(rows.length)} water bodies in your assigned work queue.</p>}
    </div>
  );
}
