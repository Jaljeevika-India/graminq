// Thin fetch wrapper: adds the bearer token, turns API errors into readable messages.
export const API_BASE = (import.meta.env.VITE_API_BASE as string | undefined) ?? '/api';

const TOKEN_KEY = 'jj_token';

export function getToken(): string | null {
  try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
}
export function setToken(t: string | null) {
  try { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); } catch { /* private mode */ }
}

// requests in flight, for the top progress bar (components/TopProgress.tsx)
let inFlight = 0;
const busyListeners = new Set<(n: number) => void>();
export function onBusyChange(fn: (n: number) => void): () => void {
  busyListeners.add(fn);
  fn(inFlight);
  return () => { busyListeners.delete(fn); };
}
function tracked(p: Promise<Response>): Promise<Response> {
  inFlight++;
  busyListeners.forEach(f => f(inFlight));
  return p.finally(() => { inFlight--; busyListeners.forEach(f => f(inFlight)); });
}

// The server answers 503 when every database connection stayed busy (the free-plan database is slow while
// it counts a big state) or the database could not be reached: a GET is worth one more try after a pause.
async function fetchRetry(url: string, init: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  const isGet = !init.method || init.method.toUpperCase() === 'GET';
  if (!isGet || res.status !== 503 || init.signal?.aborted) return res;
  const wait = Math.min(Number(res.headers.get('Retry-After')) || 3, 5) * 1000;
  await new Promise(r => setTimeout(r, wait));
  return init.signal?.aborted ? res : fetch(url, init);
}

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void) { onUnauthorized = fn; }

export async function api<T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const token = getToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(init.json);
  }
  const res = await tracked(fetchRetry(API_BASE + path, { ...init, headers, body }));
  if (res.status === 401 && onUnauthorized) onUnauthorized();
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      const j = await res.json();
      msg = typeof j.detail === 'string' ? j.detail
        : Array.isArray(j.detail) ? j.detail.map((d: any) => `${(d.loc || []).slice(1).join('.')}: ${d.msg}`).join('; ')
        : msg;
    } catch { /* not json */ }
    throw new ApiError(res.status, msg);
  }
  if (res.status === 204) return undefined as T;
  const ct = res.headers.get('content-type') || '';
  return (ct.includes('json') ? res.json() : res.text()) as Promise<T>;
}

export async function apiRaw(path: string): Promise<Response> {
  const headers = new Headers();
  const token = getToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const res = await tracked(fetchRetry(API_BASE + path, { headers }));
  if (!res.ok) {
    let msg = `${res.status}`;
    try { msg = (await res.json()).detail ?? msg; } catch { /* ignore */ }
    throw new ApiError(res.status, msg);
  }
  return res;
}

/** Absolute URL for MapLibre tile templates. */
export function absoluteApi(path: string): string {
  const base = API_BASE.startsWith('http') ? API_BASE : window.location.origin + API_BASE;
  return base + path;
}
