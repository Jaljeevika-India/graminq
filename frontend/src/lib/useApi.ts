import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import type { Meta } from './types';

/** Fetch JSON whenever `path` changes; stale responses are ignored. */
export function useApi<T>(path: string | null, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!path) { setData(null); return; }
    const n = ++seq.current;
    setLoading(true); setError(null);
    api<T>(path)
      .then(d => { if (n === seq.current) setData(d); })
      .catch(e => { if (n === seq.current) setError(e.message); })
      .finally(() => { if (n === seq.current) setLoading(false); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, tick, ...deps]);
  return { data, error, loading, reload: () => setTick(t => t + 1), setData };
}

let metaPromise: Promise<Meta> | null = null;
export function loadMeta(force = false): Promise<Meta> {
  if (!metaPromise || force) metaPromise = api<Meta>('/meta').catch(e => { metaPromise = null; throw e; });
  return metaPromise;
}
export function useMeta() {
  const [meta, setMeta] = useState<Meta | null>(null);
  useEffect(() => { loadMeta().then(setMeta).catch(() => undefined); }, []);
  return meta;
}
