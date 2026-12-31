// The villages of a cluster (GET /cluster-plans/preview and /cluster-plans/{id}: village_names, the one with most of
// its water bodies first) and finding clusters by village.
import { fmt } from './format';

export interface HasVillages { village_names?: string[] | null; villages?: number | null }

export const NO_VILLAGE = 'Outside mapped villages';

/** The village with most of the cluster's water bodies. */
export const mainVillage = (c: HasVillages) => c.village_names?.[0] ?? NO_VILLAGE;

/** "Rahika", "Rahika, Sundarpur" or "Rahika, Sundarpur +3 more" (a plan saved before names were listed: "4 villages"). */
export function villageText(c: HasVillages): string {
  const v = c.village_names ?? [];
  if (!v.length) return c.villages ? `${fmt(c.villages)} ${c.villages === 1 ? 'village' : 'villages'}` : '—';
  return v.slice(0, 2).join(', ') + (v.length > 2 ? ` +${v.length - 2} more` : '');
}

/** Clusters with a village whose name contains the search text (any case, spaces around it ignored). */
export function byVillage<T extends HasVillages>(rows: T[], text: string): T[] {
  const q = text.trim().toLowerCase();
  return q ? rows.filter(c => c.village_names?.some(v => v.toLowerCase().includes(q))) : rows;
}

/** The villages of stops in visit order, each once (first visit decides the place). */
export function villagesInOrder(villages: (string | null | undefined)[]): string[] {
  return [...new Set(villages.filter((v): v is string => !!v))];
}

export interface TeamStop { id: number; village?: string | null; area_ha?: number | null; lat?: number | null; lon?: number | null }

/**
 * A plain-text message for the team a cluster is sent to (WhatsApp, SMS, email): where to go (villages, block,
 * district), how much, by when, and every stop in visit order with its village and a map link.
 */
export function teamMessage(c: { name: string; plan?: string | null; block?: string | null; district?: string | null;
  wb_count: number; area: string; due?: string | null; worker?: string | null; directions: string[] }, stops: TeamStop[],
  fmtArea: (ha: number | null | undefined) => string): string {
  const villages = villagesInOrder(stops.map(s => s.village));
  const lines = [
    `${c.name}${c.plan ? ` (${c.plan})` : ''}`,
    `${villages.length === 1 ? 'Village' : 'Villages'}: ${villages.length ? villages.join(', ') : NO_VILLAGE}`,
    `Block: ${[c.block, c.district].filter(Boolean).join(', ') || '—'}`,
    `${c.wb_count} ${c.wb_count === 1 ? 'water body' : 'water bodies'} · ${c.area}${c.due ? ` · due ${c.due}` : ''}`,
  ];
  if (c.worker) lines.push(`Field worker: ${c.worker}`);
  lines.push('', 'Stops in visit order:');
  stops.forEach((s, k) => lines.push(`${k + 1}. ${s.village ?? NO_VILLAGE} · water body ${s.id}${s.area_ha != null ? ` · ${fmtArea(s.area_ha)}` : ''}`
    + (s.lat != null && s.lon != null ? ` · https://www.google.com/maps/?q=${s.lat},${s.lon}` : '')));
  if (c.directions.length) {
    lines.push('', c.directions.length === 1 ? 'Directions (Google Maps):' : 'Directions (Google Maps, in parts):');
    c.directions.forEach((u, k) => lines.push(c.directions.length > 1 ? `Part ${k + 1}: ${u}` : u));
  }
  return lines.join('\n');
}

/** Every village of these clusters, A to Z, with how many clusters have it. */
export function villageList(rows: HasVillages[]): [string, number][] {
  const n = new Map<string, number>();
  for (const c of rows) for (const v of new Set(c.village_names ?? [])) n.set(v, (n.get(v) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}
