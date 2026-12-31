// A selection larger than one clustering run (the server's limit, e.g. a whole state) is planned part by part:
// whole districts, or the blocks of a district that is too large (GET /cluster-plans/parts). Clusters never
// cross a block boundary, so the joined parts are exactly the clusters of one run.

export interface Part {
  state_id: number | null; state: string | null; district_id: number; district: string | null;
  block_id: number | null; block: string | null; count: number; too_big?: boolean;
}
export interface Parts { total: number; limit: number; outside: number; parts: Part[] }

interface PreviewLike {
  input_count: number; clustered: number; unclustered: number; cluster_count: number; clustered_area_ha: number;
  unclustered_few: number; unclustered_limit: number; route_m: number; criteria: string[];
  clusters: { seq: number }[]; unclustered_items: { area_ha: number | null }[];
  geojson: { type: string; features: { properties: Record<string, any> | null }[] };
  /** the villages with most water of each part (village charts), and how many villages the part has in all */
  villages?: { area_ha: number | null }[]; villages_total?: number;
}
export interface Summary { input_count: number; cluster_count: number; clustered: number; unclustered: number; route_m: number }

const LOOSE_LISTED = 5000;      // as the server lists them for one run: the largest first
const VILLAGES_LISTED = 1500;   // villages kept for the village charts when parts are joined: the ones with most water

/** The selection's query with one part's district (and block, for a split district) chosen. */
export function partQuery(query: string, p: Part): string {
  const sp = new URLSearchParams(query.replace(/^\?/, ''));
  if (p.state_id != null) sp.set('state', String(p.state_id));
  sp.set('district', String(p.district_id));
  if (p.block_id != null) sp.set('block', String(p.block_id));
  return `?${sp.toString()}`;
}

/** Run `fn` on every item, `n` at a time; results in the items' order. */
export async function inTurns<T, R>(items: T[], n: number, fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

/** One preview from the previews of the parts: clusters numbered on (each part counts from 1), totals added. */
export function mergePreviews<P extends PreviewLike>(parts: P[]): P {
  if (parts.length === 1) return parts[0];
  const clusters: P['clusters'] = [];
  const features: P['geojson']['features'] = [];
  let off = 0;
  for (const p of parts) {
    for (const c of p.clusters) clusters.push({ ...c, seq: c.seq + off });
    for (const f of p.geojson.features) {
      const props = { ...(f.properties ?? {}) };
      if (typeof props.seq === 'number') { props.seq += off; if (props.id === f.properties?.seq) props.id = props.seq; }
      features.push({ ...f, properties: props });
    }
    off += p.clusters.length;
  }
  const sum = (k: keyof PreviewLike) => parts.reduce((a, p) => a + ((p[k] as number) || 0), 0);
  const loose = parts.flatMap(p => p.unclustered_items)
    .sort((a, b) => (b.area_ha ?? 0) - (a.area_ha ?? 0)).slice(0, LOOSE_LISTED);
  const villages = parts.flatMap(p => (p.villages ?? []) as NonNullable<P['villages']>)
    .sort((a, b) => (b.area_ha ?? 0) - (a.area_ha ?? 0)).slice(0, VILLAGES_LISTED);
  return {
    ...parts[0],
    geojson: { ...parts[0].geojson, features },
    input_count: sum('input_count'), clustered: sum('clustered'), unclustered: sum('unclustered'),
    cluster_count: clusters.length, clustered_area_ha: sum('clustered_area_ha'), unclustered_few: sum('unclustered_few'),
    unclustered_limit: sum('unclustered_limit'), route_m: sum('route_m'),
    clusters, unclustered_items: loose,
    villages, villages_total: sum('villages_total'),       // a village is in one district, so the parts' villages never repeat
  };
}

/** "Compare settings" of a selection planned in parts: the parts added up. */
export function sumSummaries<S extends Summary>(parts: S[]): S {
  const out = { ...parts[0] } as S & Record<string, number>;
  for (const k of ['input_count', 'cluster_count', 'clustered', 'unclustered', 'route_m'] as const) {
    (out as any)[k] = parts.reduce((a, p) => a + (p[k] || 0), 0);
  }
  const sizes = parts.map(p => p as unknown as { largest?: number; smallest?: number });
  if (sizes.some(s => s.largest != null)) (out as any).largest = Math.max(...sizes.map(s => s.largest ?? 0));
  const small = sizes.filter(s => s.smallest != null && (s.smallest as number) > 0).map(s => s.smallest as number);
  if (sizes.some(s => s.smallest != null)) (out as any).smallest = small.length ? Math.min(...small) : 0;
  return out;
}
