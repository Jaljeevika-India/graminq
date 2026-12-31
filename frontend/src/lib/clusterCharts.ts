// Numbers behind the Cluster Planning charts: how big the clusters are, how much water they hold, how much was left out.
// Pure functions (no React) so the grouping can be tested.
import type { Bar } from '../components/BarList';
import { fmt, haToAcres } from './format';

/** The part of a cluster row the charts need (a preview row and a saved plan's row both fit). */
export interface ChartCluster {
  seq: number; name: string; wb_count: number; total_area_ha: number | null;
  block?: string | null; district?: string | null;
}

export interface Bucket {
  key: string; label: string; lo: number; hi: number | null;
  /** clusters in this range, their water bodies and their water area in acres */
  count: number; wb: number; acres: number;
}

const acresOf = (c: ChartCluster) => haToAcres(c.total_area_ha ?? 0);

function emptyBucket(label: string, lo: number, hi: number | null): Bucket {
  return { key: `${lo}`, label, lo, hi, count: 0, wb: 0, acres: 0 };
}

function add(b: Bucket, c: ChartCluster) {
  b.count++;
  b.wb += c.wb_count;
  b.acres += acresOf(c);
}

const STEPS = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000];
const MAX_COLUMNS = 8;

/** Clusters grouped by how many water bodies they hold, in even steps (1–5, 6–10, …) of at most MAX_COLUMNS columns. */
export function sizeBuckets(clusters: ChartCluster[]): Bucket[] {
  if (!clusters.length) return [];
  const biggest = Math.max(1, ...clusters.map(c => c.wb_count));
  const w = STEPS.find(s => Math.ceil(biggest / s) <= MAX_COLUMNS) ?? STEPS[STEPS.length - 1];
  const n = Math.ceil(biggest / w);
  const out = Array.from({ length: n }, (_, i) => {
    const lo = i * w + 1, hi = (i + 1) * w;
    return emptyBucket(w === 1 ? `${lo}` : `${lo}–${hi}`, lo, hi);
  });
  for (const c of clusters) add(out[Math.min(n - 1, Math.max(0, Math.floor((c.wb_count - 1) / w)))], c);
  return out;
}

/** The clusters holding the most water, as bars (value in acres, key = the cluster's seq). */
export function topByArea(clusters: ChartCluster[], n = 8): Bar[] {
  return [...clusters]
    .sort((a, b) => (b.total_area_ha ?? 0) - (a.total_area_ha ?? 0))
    .slice(0, n)
    .filter(c => (c.total_area_ha ?? 0) > 0)
    .map(c => ({
      key: String(c.seq), label: c.name, value: Math.round(acresOf(c) * 10) / 10,
      sub: `${fmt(c.wb_count)} water bodies${c.block || c.district ? ` · ${c.block ?? c.district}` : ''}`,
    }));
}

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export interface CoveragePart { key: 'in' | 'few' | 'limit' | 'left'; label: string; n: number }

/**
 * Where the matching water bodies went: into a cluster, or left out. A preview knows why (too few neighbours, or cut off by the
 * limits); a saved plan only knows that they are not in a cluster.
 */
export function coveragePartsOf(inClusters: number, input: number, few?: number, limit?: number): CoveragePart[] {
  const left = Math.max(0, input - inClusters);
  const parts: CoveragePart[] = [{ key: 'in', label: 'In clusters', n: inClusters }];
  if (few != null && limit != null) {
    parts.push({ key: 'few', label: 'Too few neighbours', n: few }, { key: 'limit', label: 'Cut off by the limits', n: limit });
  } else {
    parts.push({ key: 'left', label: 'Not in any cluster', n: left });
  }
  return parts.filter(p => p.n > 0);
}
