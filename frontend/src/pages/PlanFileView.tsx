import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import MapView, { type BBox } from '../components/MapView';
import { api } from '../lib/api';
import { fmt, fmtDate, fmtDist, fmtHa, label } from '../lib/format';

/**
 * Opens a plan package (.jjplan.geojson exported from a saved cluster plan) entirely in the browser:
 * clusters, water bodies and the context layers exactly as exported. Optionally imports it as a plan.
 */
export interface PlanPackage {
  type: 'FeatureCollection';
  jaljeevika_plan: { format: string; version: number; exported_at: string; counts: Record<string, number>;
    plan: { name: string; status: string; note: string | null; params: any; created_at: string; created_by: string | null } };
  features: GeoJSON.Feature[];
}

export function parsePlanFile(text: string): PlanPackage {
  let j: any;
  try { j = JSON.parse(text); } catch { throw new Error('This file is not valid JSON.'); }
  if (j?.type !== 'FeatureCollection' || j?.jaljeevika_plan?.format !== 'jaljeevika-plan')
    throw new Error('This is not a Jaljeevika plan file. Export one from a saved plan (Plan file button).');
  return j as PlanPackage;
}

const LAYER_LABEL: Record<string, string> = {
  cluster: 'Clusters', waterbody: 'Water bodies', river: 'Rivers', canal: 'Canals', stream: 'Streams', dam: 'Dams',
  road: 'Roads', railway: 'Railways', wetland: 'Wetlands', settlement: 'Settlements', school: 'Schools',
};

function bboxOf(fs: GeoJSON.Feature[]): BBox | null {
  let b: BBox = [180, 90, -180, -90]; let any = false;
  const walk = (c: any) => {
    if (typeof c[0] === 'number') { any = true; b = [Math.min(b[0], c[0]), Math.min(b[1], c[1]), Math.max(b[2], c[0]), Math.max(b[3], c[1])]; }
    else c.forEach(walk);
  };
  for (const f of fs) if (f.geometry && 'coordinates' in f.geometry) walk(f.geometry.coordinates);
  return any ? b : null;
}

export default function PlanFileView({ pkg, fileName, onClose }: { pkg: PlanPackage; fileName: string; onClose: () => void }) {
  const nav = useNavigate();
  const h = pkg.jaljeevika_plan;
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [sel, setSel] = useState<number | null>(null);
  const [fitTo, setFitTo] = useState<{ bbox: BBox; key: number } | null>(() => {
    const b = bboxOf(pkg.features.filter(f => f.properties?.layer === 'cluster'));
    return b ? { bbox: b, key: 1 } : null;
  });
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const byLayer = useMemo(() => {
    const m = new Map<string, GeoJSON.Feature[]>();
    for (const f of pkg.features) {
      const l = String(f.properties?.layer ?? 'other');
      if (!m.has(l)) m.set(l, []);
      m.get(l)!.push(f);
    }
    return m;
  }, [pkg]);
  const clusters = byLayer.get('cluster') ?? [];
  const wbs = byLayer.get('waterbody') ?? [];

  // the file's layers -> map overlay (same source as saved plans)
  const overlay = useMemo<GeoJSON.FeatureCollection>(() => {
    const out: GeoJSON.Feature[] = [];
    for (const [layer, fs] of byLayer) {
      if (hidden.has(layer)) continue;
      for (const f of fs) {
        const p = f.properties ?? {};
        if (layer === 'cluster') {
          const props = { id: p.seq, seq: p.seq, name: p.name, n: p.wb_count, status: p.status };
          if (f.geometry?.type !== 'Point') out.push({ ...f, properties: { ...props, kind: 'hull' } });
          if (p.centroid) out.push({ type: 'Feature', properties: { ...props, kind: 'label' }, geometry: p.centroid });
        } else if (layer === 'waterbody') {
          if (f.geometry) out.push({ ...f, properties: { kind: 'wb', id: p.waterbody_id } });
          if (p.lon != null) out.push({ type: 'Feature', properties: { kind: 'wbpt' }, geometry: { type: 'Point', coordinates: [p.lon, p.lat] } });
        } else if (f.geometry) {
          out.push({ ...f, properties: { kind: 'ctx', cat: layer, name: p.name } });
        }
      }
    }
    return { type: 'FeatureCollection', features: out };
  }, [byLayer, hidden]);

  const members = sel == null ? [] : wbs.filter(f => f.properties?.cluster_seq === sel)
    .sort((a, b) => (a.properties!.visit_order ?? 0) - (b.properties!.visit_order ?? 0));
  const pick = (seq: number) => {
    setSel(seq);
    const f = clusters.find(c => c.properties?.seq === seq);
    const b = f && bboxOf([f]);
    if (b) setFitTo({ bbox: b[0] === b[2] ? [b[0] - .01, b[1] - .01, b[2] + .01, b[3] + .01] : b, key: Date.now() });
  };

  const importIt = async () => {
    setBusy(true); setMsg(null);
    try {
      // the server only needs the clusters and the water-body keys: send those (small request)
      const slim = { ...pkg, features: pkg.features.filter(f => ['cluster', 'waterbody'].includes(f.properties?.layer))
        .map(f => (f.properties?.layer === 'waterbody' ? { ...f, geometry: null } : f)) };
      const r = await api<{ id: number; matched: number; not_found: number }>('/cluster-plans/import', { method: 'POST', json: { package: slim } });
      if (r.not_found) alert(`${fmt(r.matched)} water bodies matched; ${fmt(r.not_found)} are not in this app's data (load that dataset first to include them).`);
      nav(`/clusters?plan=${r.id}`);
    } catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  };

  return (
    <div className="page">
      <div className="page-title">
        <button className="small auto" onClick={onClose}>← Back</button>
        <h1 style={{ marginLeft: 8 }}>{h.plan.name}</h1>
        <span className="badge info" style={{ marginLeft: 8 }}>plan file · view only</span><span className="spacer" />
        <button className="primary auto" onClick={importIt} disabled={busy}>{busy ? 'Importing…' : 'Import into app as a plan'}</button>
      </div>
      <p className="hint" style={{ marginTop: -6 }}>{fileName} · exported {fmtDate(h.exported_at)}
        {h.plan.created_by ? ` · planned by ${h.plan.created_by}` : ''} · shown exactly as exported (nothing is uploaded until you import).</p>
      {msg && <p className="notice error">{msg}</p>}

      <div className="card"><div className="bd">
        <div className="chips" role="group" aria-label="Layers in this file">
          {[...byLayer.entries()].map(([l, fs]) => (
            <span key={l} className="chip" role="button" tabIndex={0} aria-pressed={!hidden.has(l)}
                  onClick={() => setHidden(s => { const n = new Set(s); n.has(l) ? n.delete(l) : n.add(l); return n; })}>
              {hidden.has(l) ? '☐' : '☑'} {LAYER_LABEL[l] ?? l} ({fmt(fs.length)})
            </span>
          ))}
        </div>
      </div></div>

      <div className="grid2" style={{ marginTop: 16, gridTemplateColumns: sel != null ? '1.4fr 1fr' : '1fr' }}>
        <div className="card" style={{ height: 520, position: 'relative', overflow: 'hidden' }}>
          {/* ids=0 hides the database's own water bodies: the map shows only the file's content */}
          <MapView tileQuery="?ids=0" fitTo={fitTo} overlay={overlay} overlayHighlight={sel} onOverlayClick={pick} />
        </div>
        {sel != null && (
          <div className="card" style={{ maxHeight: 520, display: 'flex', flexDirection: 'column' }}>
            <div className="hd"><h2>{clusters.find(c => c.properties?.seq === sel)?.properties?.name}</h2><span className="spacer" />
              <button className="small ghost" aria-label="Close" onClick={() => setSel(null)}>×</button></div>
            <div className="bd" style={{ overflow: 'auto' }}>
              <ol style={{ paddingLeft: 22, margin: 0 }}>
                {members.map(f => {
                  const p = f.properties!;
                  return (
                    <li key={p.waterbody_id} style={{ marginBottom: 4 }}>
                      Water body {p.waterbody_id} · {fmtHa(p.area_ha)} · {p.village ?? '—'}
                      <span className="small muted"> · road {fmtDist(p.road_dist_m)} · river {fmtDist(p.river_dist_m)} · canal {fmtDist(p.canal_dist_m)} · {label(p.survey_status)}</span>
                    </li>
                  );
                })}
              </ol>
            </div>
          </div>
        )}
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="hd"><b>{fmt(clusters.length)} clusters</b></div>
        <div className="bd"><div className="tbl-wrap"><table>
          <thead><tr><th>Cluster</th><th>Block</th><th className="r">Water bodies</th><th className="r">Area</th>
            <th className="r">Visit route</th><th>Status</th><th>Assigned to</th><th>Due</th></tr></thead>
          <tbody>{clusters.map(f => {
            const p = f.properties!;
            return (
              <tr key={p.seq} className={'go' + (sel === p.seq ? ' sel' : '')} tabIndex={0} onClick={() => pick(p.seq)}
                  onKeyDown={e => { if (e.key === 'Enter') pick(p.seq); }}>
                <td><b>{p.name}</b></td><td>{p.block ?? '—'}</td><td className="r">{fmt(p.wb_count)}</td>
                <td className="r">{fmtHa(p.total_area_ha)}</td><td className="r">{fmtDist(p.route_m)}</td>
                <td>{label(p.status)}</td><td>{p.assigned_to ?? '—'}</td><td>{p.due_date ? fmtDate(p.due_date) : '—'}</td>
              </tr>
            );
          })}</tbody>
        </table></div></div>
      </div>
    </div>
  );
}
