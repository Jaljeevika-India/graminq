import { useEffect, useRef, useState } from 'react';
import DataSources from '../components/DataSources';
import { Link } from 'react-router-dom';
import { API_BASE, api, getToken } from '../lib/api';
import { fmt, fmtBytes, label } from '../lib/format';
import type { Dataset } from '../lib/types';
import { loadMeta } from '../lib/useApi';

const CATEGORIES = ['waterbody', 'admin', 'road', 'river', 'stream', 'canal', 'dam', 'wetland', 'railway', 'settlement', 'school', 'field_visit', 'other'];
const CRS_OPTIONS = [
  [4326, 'EPSG:4326 — WGS 84 latitude/longitude (GPS, KML)'],
  [7755, 'EPSG:7755 — WGS 84 / India NSF LCC (NWIC, SAC)'],
  [32643, 'EPSG:32643 — UTM zone 43N (west India)'],
  [32644, 'EPSG:32644 — UTM zone 44N (central India)'],
  [32645, 'EPSG:32645 — UTM zone 45N (Bihar, east India)'],
  [24378, 'EPSG:24378 — Kalianpur 1975 / India zone I'],
  [3857, 'EPSG:3857 — Web Mercator'],
] as const;
const AREA_UNITS = [[1, 'hectares'], [0.404686, 'acres'], [0.1011714, 'guntha'], [0.0001, 'square metres'], [0.2529, 'bigha (Bihar, pucca ≈ 0.2529 ha)']] as const;

type Phase = 'choose' | 'inspecting' | 'review' | 'importing' | 'done' | 'error';
type Mode = 'combine' | 'separate' | 'append';
interface FileResult { name: string; status: 'waiting' | 'running' | 'done' | 'failed' | 'cancelled'; totals?: any; error?: string; datasetId?: number }

/** Runs one command in a fresh worker; resolves with the final message. */
function runWorker(msg: any, onProgress: (m: any) => void, register: (w: Worker) => void): Promise<any> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('../workers/importWorker.ts', import.meta.url), { type: 'module' });
    register(w);
    w.onmessage = e => {
      const m = e.data;
      if (m.type === 'progress') onProgress(m);
      else if (m.type === 'error') { w.terminate(); reject(new Error(m.message)); }
      else { w.terminate(); resolve(m); }
    };
    w.onerror = e => { w.terminate(); reject(new Error(e.message || 'worker failed')); };
    w.postMessage(msg);
  });
}

export default function Upload() {
  const [files, setFiles] = useState<File[]>([]);
  const [category, setCategory] = useState('waterbody');
  const [level, setLevel] = useState('panchayat');
  const [phase, setPhase] = useState<Phase>('choose');
  const [prog, setProg] = useState<{ bytes: number; total: number; features: number; totals?: any } | null>(null);
  const [reps, setReps] = useState<any[]>([]);
  const [current, setCurrent] = useState(0);
  const [mapping, setMapping] = useState<Record<string, string | undefined>>({});
  const [srid, setSrid] = useState(4326);
  const [areaFactor, setAreaFactor] = useState(1);
  const [mode, setMode] = useState<Mode>('combine');
  const [appendTo, setAppendTo] = useState('');
  const [skipExisting, setSkipExisting] = useState(true);
  const [existing, setExisting] = useState<Dataset[]>([]);
  const [meta, setMeta] = useState({ name: '', source: '', source_agency: '', source_date: '', license: '', description: '' });
  const [results, setResults] = useState<FileResult[]>([]);
  const [lastReport, setLastReport] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [recompute, setRecompute] = useState<{ done: number; remaining: number } | null>(null);
  const [retryInfo, setRetryInfo] = useState<{ attempt: number; waitS: number; reason: string } | null>(null);
  const [stalled, setStalled] = useState(false);
  const worker = useRef<Worker | null>(null);
  const cancelled = useRef(false);
  const started = useRef(0);
  const watchdogTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const resetWatchdog = () => {
    if (watchdogTimer.current) clearTimeout(watchdogTimer.current);
    setStalled(false);
    watchdogTimer.current = setTimeout(() => {
      setStalled(true);
    }, 90_000);
  };

  const clearWatchdog = () => {
    if (watchdogTimer.current) clearTimeout(watchdogTimer.current);
    watchdogTimer.current = null;
    setStalled(false);
  };

  useEffect(() => () => {
    clearWatchdog();
    worker.current?.terminate();
  }, []);
  useEffect(() => {
    api<Dataset[]>(`/datasets?category=${category}`).then(setExisting).catch(() => setExisting([]));
  }, [category]);

  const register = (w: Worker) => { worker.current = w; };
  const busy = phase === 'inspecting' || phase === 'importing';

  const choose = (list: FileList | File[] | null) => {
    clearWatchdog();
    setRetryInfo(null);
    const fs = [...(list ?? [])];
    setFiles(fs); setReps([]); setResults([]); setError(null); setPhase('choose'); setProg(null); setLastReport(null);
    if (fs.length) setMeta(m => ({ ...m, name: m.name || fs[0].name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ') }));
    if (fs.length > 1 && mode === 'separate') setMode('combine');
  };

  const inspectAll = async () => {
    if (!files.length) return;
    setPhase('inspecting'); setError(null); setReps([]); cancelled.current = false;
    const out: any[] = [];
    try {
      for (let i = 0; i < files.length; i++) {
        if (cancelled.current) throw new Error('Cancelled');
        setCurrent(i); setProg(null);
        const m = await runWorker({ cmd: 'inspect', file: files[i], category }, setProg, register);
        out.push(m.report);
        setReps([...out]);
      }
      setMapping(out[0].mapping); setSrid(out[0].srid);
      setPhase('review');
    } catch (e: any) { setError(e.message); setPhase('error'); }
  };

  const createDataset = async (file: File, rep: any, name: string, fm: any) =>
    api<{ dataset_id: number; job_id: number }>('/datasets/upload', {
      method: 'POST', json: {
        ...meta, name, source_date: meta.source_date || null, category, admin_level: category === 'admin' ? level : null,
        file_name: file.name, file_size_bytes: file.size, file_format: rep.kind, original_crs: `EPSG:${rep.srid}`,
        geometry_types: Object.keys(rep.geometry_types), fields: rep.fields.map((f: any) => ({ name: f.name, numeric: f.numeric })),
        field_mapping: fm, features_detected: rep.features, inspection: { ...rep, fields: undefined, crs_label: rep.crs },
      },
    });

  const importAll = async () => {
    if (!files.length || !reps.length) return;
    setPhase('importing'); setError(null); cancelled.current = false; started.current = Date.now();
    setRetryInfo(null);
    const fm = { ...mapping, area_factor: areaFactor !== 1 ? String(areaFactor) : undefined, skip_existing: skipExisting };
    const res: FileResult[] = files.map(f => ({ name: f.name, status: 'waiting' }));
    setResults([...res]);
    let dsId: number | null = mode === 'append' ? Number(appendTo) : null;
    const apiBase = API_BASE.startsWith('http') ? API_BASE : window.location.origin + API_BASE;
    let failures = 0;
    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i], rep = reps[i];
        const final = mode === 'separate' || i === files.length - 1 || cancelled.current;
        if (cancelled.current) { res[i].status = 'cancelled'; setResults([...res]); continue; }
        res[i].status = 'running'; setResults([...res]); setCurrent(i); setProg(null);
        setRetryInfo(null);
        resetWatchdog();
        let job: { dataset_id: number; job_id: number } | null = null;
        try {
          if (mode === 'separate' || dsId == null) {
            const name = mode === 'separate' && files.length > 1 ? `${meta.name} — ${file.name}` : meta.name;
            job = await createDataset(file, rep, name, fm);
            if (mode !== 'separate' && job) dsId = job.dataset_id;
          } else {
            job = await api(`/datasets/${dsId}/jobs`, { method: 'POST', json: {
              file_name: file.name, file_size_bytes: file.size, features_detected: rep.features, original_crs: `EPSG:${rep.srid}` } });
          }
          const fileSrid = rep.kind === 'geojson' && i === 0 ? srid : rep.srid;
          const m = await runWorker({ cmd: 'import', file, opts: { apiBase, token: getToken(), datasetId: job!.dataset_id, jobId: job!.job_id, srid: fileSrid } },
            p => {
              resetWatchdog();
              if (p.phase === 'retry') {
                setRetryInfo({ attempt: p.attempt, waitS: p.waitS, reason: p.reason });
              } else {
                setRetryInfo(null);
                setProg(p);
              }
            }, register);
          res[i].totals = m.totals; res[i].datasetId = job!.dataset_id;
          res[i].status = m.totals.cancelled ? 'cancelled' : 'done';
          const fin = await api(`/datasets/${job!.dataset_id}/finish`, { method: 'POST', json: {
            job_id: job!.job_id, final: final || m.totals.cancelled, status: m.totals.cancelled ? 'cancelled' : 'complete', client_report: m.totals } });
          setLastReport(fin);
          if (m.totals.cancelled) cancelled.current = true;
        } catch (e: any) {
          failures++;
          res[i].status = 'failed'; res[i].error = e.message;
          if (job) {
            await api(`/datasets/${job.dataset_id}/finish`, { method: 'POST', json: { job_id: job.job_id, final, status: 'failed', message: e.message } })
              .then(setLastReport).catch(() => undefined);
          }
        }
        setResults([...res]);
      }
    } finally {
      clearWatchdog();
      setRetryInfo(null);
    }
    loadMeta(true);
    setPhase(failures === files.length ? 'error' : 'done');
    if (failures) setError(`${failures} of ${files.length} files failed — see the list below.`);
  };

  const runRecompute = async () => {
    let after = 0, done = 0;
    setRecompute({ done: 0, remaining: 1 });
    for (;;) {
      const r = await api<any>('/water-bodies/recompute', { method: 'POST', json: { after_id: after, limit: 1500 } });
      done += r.processed;
      setRecompute({ done, remaining: r.remaining });
      if (r.done) break;
      after = r.next_after_id;
    }
  };

  const rep = reps[0];
  const totalBytes = files.reduce((s, f) => s + f.size, 0);
  const doneBytes = files.slice(0, current).reduce((s, f) => s + f.size, 0) + (prog?.bytes ?? 0);
  const pct = totalBytes ? Math.min(100, (100 * doneBytes) / totalBytes) : 0;
  const elapsed = (Date.now() - started.current) / 1000;
  const eta = phase === 'importing' && pct > 2 ? (elapsed * (100 - pct)) / pct : null;
  const sum = (key: string) => results.reduce((s, r) => s + (r.totals?.[key] ?? 0), 0)
    + (phase === 'importing' && prog?.totals && results[current]?.status === 'running' ? prog.totals[key] ?? 0 : 0);
  const featuresDetected = reps.reduce((s, r) => s + (r?.features ?? 0), 0);

  const fieldSel = (key: string, lab: string, hint?: string) => (
    <div>
      <label className="field" htmlFor={`m-${key}`}>{lab}</label>
      <select id={`m-${key}`} value={mapping[key] ?? ''} disabled={mode === 'append'}
              onChange={e => setMapping(m => ({ ...m, [key]: e.target.value || undefined }))}>
        <option value="">— none —</option>
        {rep.fields.map((f: any) => <option key={f.name} value={f.name}>{f.name}{f.sample?.[0] ? ` (e.g. ${String(f.sample[0]).slice(0, 24)})` : ''}</option>)}
      </select>
      {hint && <p className="hint">{hint}</p>}
    </div>
  );

  return (
    <div className="page" style={{ maxWidth: 1000 }}>
      <div className="page-title"><h1>Data Upload</h1><span className="spacer" /><Link className="btn" to="/admin">Dataset management</Link></div>
      <DataSources />

      <div className="card">
        <div className="hd"><h2>1. Choose one or more files</h2></div>
        <div className="bd">
          <label className={'drop' + (over ? ' over' : '')} style={{ display: 'block' }}
                 onDragOver={e => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
                 onDrop={e => { e.preventDefault(); setOver(false); if (!busy) choose(e.dataTransfer.files); }}>
            <input type="file" hidden multiple accept=".kml,.kmz,.geojson,.json,.zip,.csv,.xlsx,.xls" disabled={busy}
                   onChange={e => choose(e.target.files)} data-testid="file-input" />
            {files.length ? <><b>{files.length === 1 ? files[0].name : `${files.length} files`}</b> · {fmtBytes(totalBytes)}</>
              : <><b>Drop files here or click to choose</b><br />
                <span className="muted">KML, KMZ, GeoJSON, zipped Shapefile, CSV or Excel. Select many at once (e.g. one KML per state). No size or feature limit.</span></>}
          </label>
          {files.length > 1 && (
            <table style={{ marginTop: 10 }}><tbody>
              {files.map((f, i) => (
                <tr key={f.name + i}><td>{f.name}</td><td className="r muted">{fmtBytes(f.size)}</td>
                  <td className="r">{reps[i] ? `${fmt(reps[i].features)} features` : phase === 'inspecting' && i === current ? 'reading…' : ''}</td>
                  <td className="small muted">{reps[i]?.crs ?? ''}</td></tr>
              ))}
            </tbody></table>
          )}
          <div className="row" style={{ marginTop: 12 }}>
            <div>
              <label className="field" htmlFor="cat">What do these files contain?</label>
              <select id="cat" value={category} disabled={busy} onChange={e => { setCategory(e.target.value); setReps([]); setPhase('choose'); }}>
                {CATEGORIES.map(c => <option key={c} value={c}>{c === 'admin' ? 'Administrative boundaries' : label(c)}</option>)}
              </select>
            </div>
            {category === 'admin' && (
              <div>
                <label className="field" htmlFor="lvl">Boundary level</label>
                <select id="lvl" value={level} onChange={e => setLevel(e.target.value)}>
                  {['state', 'district', 'block', 'panchayat', 'village'].map(l => <option key={l} value={l}>{label(l)}</option>)}
                </select>
              </div>
            )}
            <button className="primary auto" disabled={!files.length || busy} onClick={inspectAll}>
              Inspect {files.length > 1 ? `${files.length} files` : 'file'}</button>
          </div>
          {phase === 'inspecting' && (
            <div style={{ marginTop: 12 }}>
              <div className="progress"><i style={{ width: `${pct}%` }} /></div>
              <p className="hint">File {current + 1} of {files.length}: reading {fmtBytes(prog?.bytes)} of {fmtBytes(files[current]?.size)} · {fmt(prog?.features ?? 0)} features found…</p>
            </div>
          )}
        </div>
      </div>

      {rep && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="hd"><h2>2. Inspection report{reps.length > 1 ? ` (${reps.length} files)` : ''}</h2></div>
          <div className="bd">
            <div className="report-grid">
              <div className="kpi"><div className="k">Features detected</div><div className="v">{fmt(featuresDetected)}</div></div>
              <div className="kpi"><div className="k">Geometry</div><div className="v" style={{ fontSize: 15 }}>{Object.entries(rep.geometry_types).map(([k, v]) => `${k}: ${fmt(v as number)}`).join(', ')}</div></div>
              <div className="kpi"><div className="k">CRS</div><div className="v" style={{ fontSize: 15 }}>{rep.crs}</div></div>
              <div className="kpi"><div className="k">Total size</div><div className="v">{fmtBytes(totalBytes)}</div></div>
              <div className="kpi"><div className="k">Multipart</div><div className="v">{fmt(reps.reduce((s, r) => s + r.multipart_features, 0))}</div></div>
              <div className="kpi"><div className="k">Polygon holes</div><div className="v">{fmt(reps.reduce((s, r) => s + r.polygon_holes, 0))}</div></div>
              <div className="kpi"><div className="k">No geometry</div><div className="v">{fmt(reps.reduce((s, r) => s + r.no_geometry, 0))}</div></div>
              <div className="kpi"><div className="k">Vertices</div><div className="v">{fmt(reps.reduce((s, r) => s + r.vertices, 0))}</div></div>
            </div>
            {reps.length > 1 && <p className="hint">The field mapping below comes from the first file. All files should have the same columns.</p>}
            {rep.notes?.map((n: string) => <p key={n} className="hint">• {n}</p>)}
            {rep.projected_coordinates && srid === 4326 && (
              <p className="notice" style={{ marginTop: 10 }}>This file's coordinates are in metres, not degrees. Choose its coordinate system below (NWIC files usually use EPSG:7755).</p>
            )}
            {reps.some(r => r.id_field_has_duplicates) && <p className="notice" style={{ marginTop: 10 }}>Some IDs repeat inside a file. Repeats at another location are kept and noted in the import log.</p>}
            <p className="hint">Broken shapes are repaired during import, and every repair is noted in the import log. Nothing is dropped.</p>

            <div className="grid2" style={{ marginTop: 8 }}>
              <div>
                <label className="field" htmlFor="crs">Coordinate reference system of the file</label>
                <select id="crs" value={srid} disabled={rep.kind !== 'geojson'} onChange={e => setSrid(Number(e.target.value))}>
                  {CRS_OPTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  {!CRS_OPTIONS.some(([v]) => v === srid) && <option value={srid}>EPSG:{srid} (from file)</option>}
                </select>
                <p className="hint">Stored as latitude and longitude. Areas and distances are measured in metres.</p>
              </div>
              {fieldSel('id_field', 'Source ID field', 'The original ID is preserved as source_id.')}
              {category === 'waterbody' && fieldSel('type_field', 'Water body type field')}
              {category === 'waterbody' && (
                <div>
                  {fieldSel('area_field', 'Source area field (kept as source value)')}
                  <label className="field" htmlFor="unit">Source area unit</label>
                  <select id="unit" value={areaFactor} onChange={e => setAreaFactor(Number(e.target.value))}>
                    {AREA_UNITS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                </div>
              )}
              {fieldSel('name_field', category === 'admin' ? 'Name field' : 'Name field (optional)')}
              {category === 'admin' && fieldSel('code_field', 'Code field (LGD / census)')}
              {!['waterbody', 'admin'].includes(category) && fieldSel('class_field', 'Class field (e.g. highway, waterway)')}
            </div>

            <details style={{ marginTop: 12 }}>
              <summary>Attributes ({rep.fields.length})</summary>
              <div className="tbl-wrap" style={{ maxHeight: 300, overflowY: 'auto' }}>
                <table><thead><tr><th>Field</th><th className="r">Filled</th><th>Type</th><th>Examples</th></tr></thead>
                  <tbody>{rep.fields.map((f: any) => (
                    <tr key={f.name}><td>{f.name}{rep.area_fields.includes(f.name) && <span className="badge" style={{ marginLeft: 4 }}>area</span>}</td>
                      <td className="r">{fmt(f.nonNull)}</td><td>{f.numeric ? 'number' : 'text'}{f.unique ? ', unique' : ''}</td>
                      <td className="small">{f.sample.join(', ').slice(0, 90)}</td></tr>))}</tbody></table>
              </div>
            </details>
          </div>
        </div>
      )}

      {rep && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="hd"><h2>3. Where should the data go?</h2></div>
          <div className="bd">
            <div className="chips" role="radiogroup" aria-label="Import mode">
              {([['combine', files.length > 1 ? 'Combine all files into one new dataset' : 'New dataset'],
                 ...(files.length > 1 ? [['separate', 'One new dataset per file']] : []),
                 ['append', 'Add to an existing dataset']] as [Mode, string][]).map(([k, l]) => (
                <span key={k} className="chip" role="radio" tabIndex={0} aria-checked={mode === k} aria-pressed={mode === k}
                      onClick={() => setMode(k)} onKeyDown={e => { if (e.key === 'Enter') setMode(k); }}>{l}</span>
              ))}
            </div>
            {mode === 'append' ? (
              <>
                <label className="field" htmlFor="append">Existing dataset</label>
                <select id="append" value={appendTo} onChange={e => setAppendTo(e.target.value)}>
                  <option value="">Choose…</option>
                  {existing.filter(d => d.status !== 'deleted').map(d => <option key={d.id} value={d.id}>{d.name} ({fmt(d.feature_count)} features)</option>)}
                </select>
                <p className="hint">Uses the dataset's field mapping and source details, so all states stay in one consistent layer.</p>
              </>
            ) : (
              <div className="grid2" style={{ marginTop: 6 }}>
                <div><label className="field" htmlFor="dn">Dataset name</label><input id="dn" type="text" value={meta.name} onChange={e => setMeta({ ...meta, name: e.target.value })} placeholder="NWIC India Water Bodies" /></div>
                <div><label className="field" htmlFor="ds">Source</label><input id="ds" type="text" value={meta.source} onChange={e => setMeta({ ...meta, source: e.target.value })} placeholder="NWIC / SAC Hydrological Layer" /></div>
                <div><label className="field" htmlFor="da">Source agency</label><input id="da" type="text" value={meta.source_agency} onChange={e => setMeta({ ...meta, source_agency: e.target.value })} placeholder="Space Applications Centre, ISRO" /></div>
                <div><label className="field" htmlFor="dd">Source date</label><input id="dd" type="date" value={meta.source_date} onChange={e => setMeta({ ...meta, source_date: e.target.value })} /></div>
                <div><label className="field" htmlFor="dl">Licence</label><input id="dl" type="text" value={meta.license} onChange={e => setMeta({ ...meta, license: e.target.value })} placeholder="e.g. GODL-India, ODbL" /></div>
                <div><label className="field" htmlFor="de">Notes</label><input id="de" type="text" value={meta.description} onChange={e => setMeta({ ...meta, description: e.target.value })} /></div>
              </div>
            )}
            <label className="check" style={{ marginTop: 10 }}>
              <input type="checkbox" checked={skipExisting} disabled={mode === 'append'} onChange={e => setSkipExisting(e.target.checked)} />
              Skip features that are already imported (same source ID at the same location) — prevents double counting when files overlap or are uploaded twice
            </label>
            <div className="row" style={{ marginTop: 14 }}>
              <button className="primary auto" disabled={busy || (mode === 'append' ? !appendTo : !meta.name)} onClick={importAll}>
                Import {fmt(featuresDetected)} features{files.length > 1 ? ` from ${files.length} files` : ''}
              </button>
              {phase === 'importing' && <button className="auto danger" onClick={() => { cancelled.current = true; clearWatchdog(); setRetryInfo(null); worker.current?.postMessage({ cmd: 'cancel' }); }}>Cancel</button>}
            </div>
          </div>
        </div>
      )}

      {results.length > 0 && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="hd"><h2>4. Import</h2></div>
          <div className="bd">
            <div className="progress"><i style={{ width: `${phase === 'done' ? 100 : pct}%` }} /></div>
            {phase === 'importing' && retryInfo && (
              <p className="notice" style={{ marginTop: 8 }}>
                Server busy (attempt {retryInfo.attempt} of 4), retrying in {retryInfo.waitS} s: {retryInfo.reason}
              </p>
            )}
            {phase === 'importing' && stalled && (
              <p className="notice" style={{ marginTop: 8 }}>
                No answer from the server for 90 s. Keep this tab open; if it continues, use tools/import_dataset.py for very large files.
              </p>
            )}
            <p className="hint">{phase === 'importing'
              ? <>File {current + 1} of {files.length} · {fmtBytes(doneBytes)} of {fmtBytes(totalBytes)} · {fmt(prog?.features ?? 0)} features parsed in this file{eta != null ? ` · about ${Math.max(1, Math.ceil(eta / 60))} min left` : ''}. The page stays usable; parsing runs in a background worker.</>
              : phase === 'done' ? 'Import complete.' : ''}</p>
            <div className="report-grid" style={{ marginTop: 10 }}>
              <div className="kpi"><div className="k">Features detected</div><div className="v">{fmt(featuresDetected)}</div></div>
              <div className="kpi"><div className="k">Inserted</div><div className="v">{fmt(sum('inserted'))}</div></div>
              <div className="kpi"><div className="k">Skipped (already imported)</div><div className="v">{fmt(sum('skipped'))}</div></div>
              <div className="kpi"><div className="k">Valid geometries</div><div className="v">{fmt(sum('valid'))}</div></div>
              <div className="kpi"><div className="k">Repaired</div><div className="v">{fmt(sum('repaired'))}</div></div>
              <div className="kpi"><div className="k">Failed / empty</div><div className="v">{fmt(sum('failed') + sum('empty'))}</div></div>
            </div>
            <table style={{ marginTop: 12 }}>
              <thead><tr><th>File</th><th>Status</th><th className="r">Inserted</th><th className="r">Skipped</th><th className="r">Repaired</th></tr></thead>
              <tbody>{results.map((r, i) => (
                <tr key={r.name + i}>
                  <td>{r.name}{r.error && <div className="small err">{r.error}</div>}</td>
                  <td><span className={`badge ${r.status === 'done' ? 'good' : r.status === 'failed' ? 'bad' : r.status === 'running' ? 'warn' : 'gray'}`}>{r.status}</span></td>
                  <td className="r">{fmt(r.totals?.inserted ?? (r.status === 'running' ? prog?.totals?.inserted : null))}</td>
                  <td className="r">{fmt(r.totals?.skipped ?? (r.status === 'running' ? prog?.totals?.skipped : null))}</td>
                  <td className="r">{fmt(r.totals?.repaired ?? (r.status === 'running' ? prog?.totals?.repaired : null))}</td>
                </tr>))}</tbody>
            </table>
            {error && <p className="notice error" style={{ marginTop: 10 }}>{error}</p>}
            {phase === 'done' && lastReport && (
              <div className="notice info" style={{ marginTop: 12 }}>
                <b>Import complete.</b> “{lastReport.dataset_name}” now has {fmt(lastReport.feature_count)} features.
                See the <Link to={`/admin?dataset=${lastReport.dataset_id}`}>import log</Link> for every repair and skipped feature.
                {lastReport.next_step && (
                  <div style={{ marginTop: 8 }}>
                    {lastReport.next_step}{' '}
                    <button className="small primary" disabled={!!recompute && recompute.remaining > 0} onClick={runRecompute}>Recompute now</button>
                    {recompute && <span className="small"> {fmt(recompute.done)} done{recompute.remaining ? `, ${fmt(recompute.remaining)} remaining…` : ' — finished.'}</span>}
                  </div>
                )}
                <div style={{ marginTop: 8 }}><Link className="btn small" to="/">Open the map</Link></div>
              </div>
            )}
          </div>
        </div>
      )}
      {phase === 'error' && !results.length && error && <p className="notice error" style={{ marginTop: 16 }}>{error}</p>}
    </div>
  );
}
