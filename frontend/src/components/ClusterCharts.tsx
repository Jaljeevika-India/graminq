import { useMemo } from 'react';
import { coveragePartsOf, median, sizeBuckets, topByArea, type Bucket, type ChartCluster } from '../lib/clusterCharts';
import { fmt, haToAcres } from '../lib/format';
import BarList from './BarList';
import ColumnChart from './ColumnChart';

const PART_COLOUR: Record<string, string> = { in: 'var(--water-deep)', few: '#D9A21B', limit: 'var(--plum)', left: '#D9A21B' };

const acres = (n: number) => `${fmt(Math.round(n))} acres`;
const cols = (b: Bucket[]) => b.map(x => ({ key: x.key, label: x.label, value: x.count, sub: `${fmt(x.wb)} water bodies · ${acres(x.acres)}` }));

/**
 * Three plain charts for a set of clusters (a preview, or a saved plan): how many water bodies each cluster holds, which clusters
 * hold the most water, and whether every water body found its way into a cluster.
 */
export default function ClusterCharts<T extends ChartCluster>({ clusters, inputCount, few, limit, onZoom, village }: {
  clusters: T[]; inputCount: number; few?: number; limit?: number; onZoom?: (c: T) => void;
  /** set: only the clusters in villages with this name are given (the coverage chart, about all of them, is left out) */
  village?: string;
}) {
  const sizes = useMemo(() => sizeBuckets(clusters), [clusters]);
  const top = useMemo(() => topByArea(clusters, 8), [clusters]);
  const totals = useMemo(() => {
    const wb = clusters.reduce((s, c) => s + c.wb_count, 0);
    const ha = clusters.reduce((s, c) => s + (c.total_area_ha ?? 0), 0);
    return { wb, acres: haToAcres(ha), medWb: median(clusters.map(c => c.wb_count)), medAcres: median(clusters.map(c => haToAcres(c.total_area_ha ?? 0))) };
  }, [clusters]);
  const parts = coveragePartsOf(totals.wb, inputCount, few, limit);
  const whole = parts.reduce((s, p) => s + p.n, 0);
  const q = village?.trim() ?? '';
  if (!clusters.length) return q ? (
    <div className="card" style={{ marginTop: 16 }}><div className="bd"><p className="notice info" style={{ margin: 0 }}>No cluster in a village named “{q}”.</p></div></div>
  ) : null;
  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="hd"><b>{q ? <>Clusters in villages named “{q}”</> : 'Your clusters at a glance'}</b></div>
      <div className="bd">
        <p className="hint" style={{ marginTop: 0, fontSize: 14, color: 'var(--ink)' }}>
          <b>{fmt(clusters.length)}</b> clusters hold <b>{fmt(totals.wb)}</b> water bodies and <b>{acres(totals.acres)}</b> of water.
          A typical cluster has about <b>{fmt(totals.medWb ?? 0, 0)}</b> water bodies and <b>{acres(totals.medAcres ?? 0)}</b>.
        </p>
        <div className="grid2" style={{ marginTop: 14, gap: 24 }}>
          <div>
            <div className="chart-title">How many water bodies are in each cluster?</div>
            <div className="chart-sub">Each bar is a group of clusters of about the same size. The number on top is how many clusters are in the group.</div>
            <ColumnChart cols={cols(sizes)} unit=" clusters" ariaLabel="Clusters by number of water bodies" />
          </div>
          <div>
            <div className="chart-title">Which clusters have the most water?</div>
            <div className="chart-sub">{onZoom ? 'Click a bar to see the cluster on the map.' : 'The biggest first.'}</div>
            <BarList bars={top} unit=" acres" onSelect={onZoom ? k => { const c = clusters.find(x => String(x.seq) === k); if (c) onZoom(c); } : undefined}
                     hint="Click to see it on the map" emptyText="No water to show." />
          </div>
          {!q && <div style={{ gridColumn: '1 / -1' }}>
            <div className="chart-title">Did every water body get into a cluster?</div>
            <div className="chart-sub"><b>{fmt(totals.wb)}</b> of the {fmt(whole)} water bodies that matched are in a cluster.</div>
            <div className="stackbar" role="img" aria-label={`Matching water bodies: ${parts.map(p => `${p.label} ${fmt(p.n)}`).join(', ')}`}>
              {parts.map(p => <i key={p.key} title={`${p.label}: ${fmt(p.n)}`} style={{ width: `${(100 * p.n) / Math.max(1, whole)}%`, background: PART_COLOUR[p.key] }} />)}
            </div>
            <div className="stack-legend">
              {parts.map(p => (
                <span key={p.key} style={{ ['--c' as string]: PART_COLOUR[p.key] }}>
                  {p.label} <b>{fmt(p.n)}</b> ({fmt((100 * p.n) / Math.max(1, whole), 1)}%)
                </span>
              ))}
            </div>
            {parts.some(p => p.key !== 'in') && <p className="hint">The water bodies left out can still be visited. Change the rules (the distance, the smallest cluster) and press Preview again.</p>}
          </div>}
        </div>
      </div>
    </div>
  );
}
