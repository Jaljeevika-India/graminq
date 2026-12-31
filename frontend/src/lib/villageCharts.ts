// Numbers behind the village charts (Cluster Planning preview and saved plans, and the Dashboard): how many water bodies and how much
// water each village holds, and the blocks. Pure functions (no React) so they can be tested.
import { haToAcres } from './format';

/** One village (or, for water bodies outside every village, one block) as the charts need it. */
export interface VillageRow {
  id: number | null; name: string; block: string | null;
  ponds: number; area_ha: number | null; lon: number | null; lat: number | null;
}

export const NO_VILLAGE = 'Outside mapped villages';

/** A row of a saved plan's village list (`/cluster-plans/{id}/villages`). */
export interface PlanVillage {
  village_id: number | null; village: string | null; block: string | null; ponds: number; area_ha: number | null;
  lon?: number | null; lat?: number | null;
}
export const fromPlanVillages = (rows: PlanVillage[]): VillageRow[] => rows.map(r => ({
  id: r.village_id, name: r.village ?? NO_VILLAGE, block: r.block, ponds: r.ponds, area_ha: r.area_ha, lon: r.lon ?? null, lat: r.lat ?? null,
}));

/** A row of the Dashboard's locations list (`/analytics/locations`, at village level). */
export interface LocationLike {
  id: number; name: string; block: string | null; water_bodies: number; area_ha: number; lon: number | null; lat: number | null;
}
export const fromLocations = (rows: LocationLike[]): VillageRow[] => rows.map(r => ({
  id: r.id, name: r.name, block: r.block, ponds: r.water_bodies, area_ha: r.area_ha, lon: r.lon, lat: r.lat,
}));

/** Stable identity of a village row (a village is one row; water bodies outside every village are one row per block). */
export const keyOf = (v: Pick<VillageRow, 'id' | 'block'>) => `${v.id ?? 'none'}|${v.id == null ? v.block ?? '' : ''}`;

export const acresOf = (v: Pick<VillageRow, 'area_ha'>) => haToAcres(v.area_ha ?? 0);

export interface VillageFilter { block: string; search: string }
export const NO_FILTER: VillageFilter = { block: '', search: '' };

export const blocksOf = (rows: VillageRow[]): string[] =>
  [...new Set(rows.map(r => r.block).filter((b): b is string => !!b))].sort((a, b) => a.localeCompare(b));

export function filterVillages(rows: VillageRow[], f: VillageFilter): VillageRow[] {
  const q = f.search.trim().toLowerCase();
  return rows.filter(r => (!f.block || r.block === f.block) && (!q || r.name.toLowerCase().includes(q)));
}

export interface Summary { villages: number; blocks: number; ponds: number; acres: number }

/** The key figures of the villages shown. Villages count only rows that are real villages; water bodies outside every one are in the totals. */
export function summarise(rows: VillageRow[]): Summary {
  return {
    villages: rows.filter(r => r.id != null).length,
    blocks: new Set(rows.map(r => r.block).filter(Boolean)).size,
    ponds: rows.reduce((s, r) => s + r.ponds, 0),
    acres: rows.reduce((s, r) => s + acresOf(r), 0),
  };
}

/** The villages with the most water bodies, or the most water area, largest first (ties by name). */
export function topVillages(rows: VillageRow[], by: 'ponds' | 'acres', n: number): VillageRow[] {
  const val = (r: VillageRow) => (by === 'ponds' ? r.ponds : acresOf(r));
  return [...rows].filter(r => val(r) > 0).sort((a, b) => val(b) - val(a) || a.name.localeCompare(b.name)).slice(0, n);
}

export interface BlockTotal { name: string; ponds: number; acres: number }

/** The blocks with their water bodies and water, the block with most water first (ties by name). */
export function byBlock(rows: VillageRow[]): BlockTotal[] {
  const by = new Map<string, BlockTotal>();
  for (const r of rows) {
    const name = r.block ?? 'No block';
    const b = by.get(name) ?? { name, ponds: 0, acres: 0 };
    b.ponds += r.ponds;
    b.acres += acresOf(r);
    by.set(name, b);
  }
  return [...by.values()].filter(b => b.acres > 0).sort((a, b) => b.acres - a.acres || a.name.localeCompare(b.name));
}

/** Circle radius in pixels for a village: the circle's AREA follows the water area (so a village with four times the water looks four times as big). */
export function bubbleRadius(acres: number, maxAcres: number, maxPx = 30, minPx = 4): number {
  if (!(maxAcres > 0) || acres <= 0) return minPx;
  return minPx + (maxPx - minPx) * Math.sqrt(Math.min(1, acres / maxAcres));
}
