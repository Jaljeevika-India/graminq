import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobError, runningJob, startJob } from './StateLoader';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function fakeWindow() {
  const events: string[] = [];
  vi.stubGlobal('window', {
    addEventListener: (t: string) => events.push(`+${t}`),
    removeEventListener: (t: string) => events.push(`-${t}`),
    dispatchEvent: (e: Event) => { events.push(`!${e.type}`); return true; },
  });
  return events;
}

describe('loading a state', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('belongs to the page: one run per state, the tab is held while it runs, lists refresh after', async () => {
    const events = fakeWindow();
    let n = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/state-packs')) return json(200, { states: [], db_mb: 1, budget_mb: 2 });
      n += 1;
      return json(200, n < 3 ? { message: `part ${n}`, pct: n * 30 } : { done: true, message: 'Telangana loaded', pct: 100 });
    }));
    const a = startJob(20000001, 'load');
    expect(startJob(20000001, 'load')).toBe(a);           // a second click (or another panel) joins the same run
    expect(runningJob(20000001)).toBe(a);
    await expect(a.done).resolves.toBe('Telangana loaded');
    expect(runningJob(20000001)).toBeUndefined();
    expect(n).toBe(3);
    expect(events.filter(e => e !== '+beforeunload')).toEqual(['!jj:states-changed', '-beforeunload']);
  });

  it('a failure is kept for whoever shows the state next, and the tab is let go', async () => {
    const events = fakeWindow();
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      url.endsWith('/state-packs') ? json(200, { states: [], db_mb: 1, budget_mb: 2 }) : json(500, { detail: 'disk full' })));
    const j = startJob(30000001, 'load');
    await expect(j.done).rejects.toThrow('disk full');
    expect(jobError(30000001)).toBe('disk full');
    expect(runningJob(30000001)).toBeUndefined();
    expect(events).toContain('-beforeunload');
    expect(events).not.toContain('!jj:states-changed');
  });
});
