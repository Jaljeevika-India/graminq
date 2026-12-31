import { useEffect, useState } from 'react';
import { sites } from '../lib/sites';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmt, fmtDate } from '../lib/format';

/**
 * State packs: a state's data is loaded into the database on demand (free-plan friendly).
 * Shown under the State selector; drives the step-by-step load with a progress bar.
 */
export interface PackState {
  id: number; name: string; status: 'loaded' | 'unloaded' | 'loading' | 'unloading'; has_pack: boolean;
  pack_built_at: string | null; pack_bytes: number | null; est_db_mb: number | null; loaded_at: string | null;
  last_used: string; waterbodies_in_db: number; waterbodies_in_pack: number; datasets: string[]; error: string | null;
}
export interface PackList { states: PackState[]; db_mb: number; budget_mb: number }

let listPromise: Promise<PackList> | null = null;
export function loadPackList(force = false): Promise<PackList> {
  if (!listPromise || force) listPromise = api<PackList>('/state-packs').catch(e => { listPromise = null; throw e; });
  return listPromise;
}

/** Load a state step by step. If the only way to make room is to unload a state used in the last minutes, the server
 *  answers 409; an admin or analyst is asked and the load goes on with force (field work always stays). */
export async function loadState(id: number, canForce: boolean, onStep: (msg: string, pct?: number) => void): Promise<string> {
  try {
    return await runSteps(`/state-packs/${id}/load`, onStep);
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 409) throw e;
    if (!canForce) throw new Error(`${e.message.split(' Unload ')[0]} Ask an admin or analyst, or try again later.`);
    if (!confirm(e.message)) throw new Error('Not loaded: the state that would make room for it is in use.');
    return runSteps(`/state-packs/${id}/load?force=true`, onStep);
  }
}

/** A load / unload / pack build that is running. It belongs to the page, not to the panel showing it: moving to
 *  another part of the app keeps it going. Closing or reloading the tab pauses it (the browser asks first); it
 *  continues from where it stopped. */
export interface Job { id: number; action: 'load' | 'unload' | 'build'; msg: string | null; pct: number; done: Promise<string> }
const jobs = new Map<number, Job>();
const lastError = new Map<number, string>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach(f => f());
const guard = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };

export function runningJob(id?: number): Job | undefined { return id == null ? undefined : jobs.get(id); }
export function jobError(id?: number): string | undefined { return id == null ? undefined : lastError.get(id); }

export function startJob(id: number, action: Job['action'], canForce = false): Job {
  const running = jobs.get(id);
  if (running) return running;
  lastError.delete(id);
  const job = { id, action, msg: null, pct: 1 } as Job;
  const step = (m: string, p?: number) => { job.msg = m; if (p != null) job.pct = p; changed(); };
  job.done = (action === 'load' ? loadState(id, canForce, step) : runSteps(`/state-packs/${id}/${action}`, step))
    .then(async m => {
      await loadPackList(true).catch(() => undefined);
      window.dispatchEvent(new CustomEvent('jj:states-changed', { detail: id }));   // lists of boundaries changed
      return m;
    }, async e => {
      lastError.set(id, e.message);
      await loadPackList(true).catch(() => undefined);
      throw e;
    })
    .finally(() => {
      jobs.delete(id);
      if (!jobs.size) window.removeEventListener('beforeunload', guard);
      changed();
    });
  job.done.catch(() => undefined);           // shown through jobError(); nobody has to be waiting
  jobs.set(id, job);
  window.addEventListener('beforeunload', guard);
  changed();
  return job;
}

/** Re-render when a job moves on or ends. */
export function useJobs(): void {
  const [, tick] = useState(0);
  useEffect(() => {
    const f = () => tick(n => n + 1);
    listeners.add(f);
    return () => { listeners.delete(f); };
  }, []);
}

/** Run a step endpoint until it reports done. */
export async function runSteps(path: string, onStep: (msg: string, pct?: number) => void): Promise<string> {
  for (let i = 0; i < 2000; i++) {
    const r = await api<{ done?: boolean; busy?: boolean; message: string; pct?: number }>(path, { method: 'POST' });
    onStep(r.message, r.pct);
    if (r.done) return r.message;
    if (r.busy) await new Promise(res => setTimeout(res, 2500));
  }
  throw new Error('Stopped after too many steps');
}

export default function StateLoader({ stateId, onLoaded }: { stateId?: number; onLoaded: () => void }) {
  const [st, setSt] = useState<PackState | null>(null);
  const { can } = useAuth();
  useJobs();
  const job = runningJob(stateId);
  const busy = !!job;
  const err = jobError(stateId) ?? null;

  const read = (sid: number) => loadPackList().then(l => {
    const s = l.states.find(x => x.id === sid) ?? null;
    setSt(s);
    return s;
  });
  useEffect(() => {
    setSt(null);
    if (!stateId) return;
    read(stateId).then(s => {
      if (s?.status === 'loaded') api(`/state-packs/${stateId}/touch`, { method: 'POST' }).catch(() => undefined);
    }).catch(() => undefined);
  }, [stateId]);  // eslint-disable-line react-hooks/exhaustive-deps

  // the job of this state ends while it is shown (also one started before this page was opened again)
  useEffect(() => {
    if (!job) return;
    let live = true;
    job.done.then(() => { if (live) onLoaded(); }, () => { if (live && stateId) read(stateId).catch(() => undefined); });
    return () => { live = false; };
  }, [job]);  // eslint-disable-line react-hooks/exhaustive-deps

  if (!st || st.status === 'loaded') return null;
  const other = sites.elsewhere(st.id);
  if (other) {
    // kept here from before the states were split over several sites: it is loaded on its own site
    return <p className="notice info" style={{ marginTop: 8 }}>{st.name} is on its own site: <a href={`${other.url.replace(/\/+$/, '')}/?state=${st.id}`}>open {other.label} ↗</a></p>;
  }

  const load = () => { startJob(st.id, 'load', can('admin', 'analyst')); };
  const pct = job?.pct ?? 0;
  const paused = st.status === 'loading' && !busy;     // stopped part-way (the tab was closed or reloaded)

  return (
    <div className="notice info" style={{ marginTop: 8 }} aria-busy={busy}>
      {st.has_pack ? (busy ? (
        <div className="state-loading" role="status">
          <div><b>Loading {st.name}…</b> <span className="pct">{pct}%</span></div>
          <div className="progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}
               aria-label={`Loading ${st.name}`}>
            <i style={{ width: `${Math.max(pct, 3)}%` }} />
          </div>
          <div className="small">{job?.msg ?? 'Starting…'}</div>
          <div className="small muted">
            Takes a few minutes{st.waterbodies_in_pack ? ` for ${fmt(st.waterbodies_in_pack)} water bodies` : ''}. You can
            keep using the app meanwhile; closing or reloading this tab pauses it.
          </div>
        </div>
      ) : paused ? (
        <>
          Loading <b>{st.name}</b> stopped part-way{err ? '' : ' (the page was closed or reloaded)'}.{' '}
          <button className="small primary" onClick={load}>Continue loading</button>
          <div className="small muted" style={{ marginTop: 4 }}>It goes on from where it stopped; nothing is lost.</div>
        </>
      ) : st.status === 'unloading' ? (
        <><b>{st.name}</b> is being removed to make room for another state.</>
      ) : (
        <>
          <b>{st.name}</b> is available but not loaded right now
          {st.waterbodies_in_pack ? ` (${fmt(st.waterbodies_in_pack)} water bodies)` : ''}.{' '}
          <button className="small primary" onClick={load}>Load now</button>
          <div className="small muted" style={{ marginTop: 4 }}>
            Takes a few minutes. To stay within the free database, the state used least recently may be unloaded
            (its surveys and plans are always kept).{st.pack_built_at ? ` Data packed ${fmtDate(st.pack_built_at)}.` : ''}
          </div>
        </>
      )) : (
        <><b>{st.name}</b> has no data pack yet. An admin can build one under Admin → State data.</>
      )}
      {err && <div className="small err" style={{ marginTop: 4 }}>{err}</div>}
    </div>
  );
}
