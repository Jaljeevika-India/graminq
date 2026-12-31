import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from './api';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

describe('a busy database', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('gets one more try for a read, after the pause the server asks for (at most 5 s)', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn()
      .mockResolvedValueOnce(json(503, { detail: 'The database is busy right now.' }, { 'Retry-After': '30' }))
      .mockResolvedValueOnce(json(200, { total: 7 }));
    vi.stubGlobal('fetch', fetch);
    const p = api<{ total: number }>('/water-bodies/stats');
    await vi.advanceTimersByTimeAsync(4900);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    await expect(p).resolves.toEqual({ total: 7 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('gives up after the second busy answer, with the server\'s message', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockImplementation(async () => json(503, { detail: 'The database is busy right now.' }));
    vi.stubGlobal('fetch', fetch);
    const p = api('/water-bodies/stats');
    const done = expect(p).rejects.toEqual(new ApiError(503, 'The database is busy right now.'));
    await vi.advanceTimersByTimeAsync(3000);
    await done;
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('never repeats a change, and never repeats a timeout', async () => {
    const fetch = vi.fn().mockImplementation(async (_url: string, init: RequestInit) =>
      init.method === 'PATCH' ? json(503, { detail: 'busy' }) : json(504, { detail: 'took too long' }));
    vi.stubGlobal('fetch', fetch);
    await expect(api('/water-bodies/1/status', { method: 'PATCH', json: { survey_status: 'surveyed' } })).rejects.toBeInstanceOf(ApiError);
    await expect(api('/water-bodies/stats')).rejects.toEqual(new ApiError(504, 'took too long'));
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
