import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';

/**
 * Fetch JSON when `path` changes, after `debounceMs`. A newer request cancels the one before it (the browser stops
 * waiting for it, and its answer can never overwrite a newer one), so typing in a search box or moving a slider does
 * not queue requests. The last answer stays on screen while the next one loads (`loading`), so a table does not blink.
 */
export function useAbortableApi<T>(path: string | null, debounceMs = 0) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const seq = useRef(0);

  useEffect(() => {
    if (!path) { setData(null); setLoading(false); return; }
    const n = ++seq.current;
    const ctrl = new AbortController();
    setLoading(true);
    const timer = window.setTimeout(() => {
      api<T>(path, { signal: ctrl.signal })
        .then(d => { if (n === seq.current) { setData(d); setError(null); } })
        .catch(e => { if (n === seq.current && e?.name !== 'AbortError') setError(e?.message ?? String(e)); })
        .finally(() => { if (n === seq.current) setLoading(false); });
    }, debounceMs);
    return () => { window.clearTimeout(timer); ctrl.abort(); };
  }, [path, tick, debounceMs]);

  const reload = useCallback(() => setTick(t => t + 1), []);
  return { data, error, loading, reload };
}
