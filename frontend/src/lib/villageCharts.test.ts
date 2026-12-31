import { describe, expect, it } from 'vitest';
import { ACRES_PER_HA } from './format';
import {
  blocksOf, bubbleRadius, byBlock, filterVillages, fromLocations, fromPlanVillages, keyOf, NO_FILTER, NO_VILLAGE, summarise, topVillages,
  type VillageRow,
} from './villageCharts';

const v = (id: number | null, name: string, block: string | null, ponds: number, acres: number): VillageRow =>
  ({ id, name, block, ponds, area_ha: acres / ACRES_PER_HA, lon: 80, lat: 25 });

const ROWS = [
  v(1, 'Ekamba', 'Amour', 40, 600), v(2, 'Bhuna', 'Amour', 10, 100), v(3, 'Sapa', 'Baisa', 25, 50),
  v(4, 'Titiha', 'Baisa', 5, 10), v(null, NO_VILLAGE, 'Baisa', 2, 5),
];

describe('village rows from the server', () => {
  it('turns a saved plan\'s list into chart rows, naming the water bodies outside every village', () => {
    const r = fromPlanVillages([
      { village_id: 3, village: 'Sapa', block: 'Baisa', ponds: 25, area_ha: 20, lon: 87.1, lat: 25.8 },
      { village_id: null, village: null, block: 'Baisa', ponds: 2, area_ha: 2 },
    ]);
    expect(r[0]).toMatchObject({ id: 3, name: 'Sapa', lon: 87.1 });
    expect(r[1]).toMatchObject({ id: null, name: NO_VILLAGE, lon: null });
  });

  it('turns the Dashboard\'s village list into chart rows', () => {
    const r = fromLocations([{ id: 5, name: 'Ekamba', block: 'Amour', water_bodies: 40, area_ha: 12.5, lon: 87.2, lat: 25.7 }]);
    expect(r).toEqual([{ id: 5, name: 'Ekamba', block: 'Amour', ponds: 40, area_ha: 12.5, lon: 87.2, lat: 25.7 }]);
  });

  it('keeps water bodies outside villages apart per block', () => {
    expect(keyOf({ id: 3, block: 'A' })).toBe(keyOf({ id: 3, block: 'B' }));
    expect(keyOf({ id: null, block: 'A' })).not.toBe(keyOf({ id: null, block: 'B' }));
  });
});

describe('filters', () => {
  it('narrow by block and by name', () => {
    expect(filterVillages(ROWS, NO_FILTER)).toHaveLength(5);
    expect(filterVillages(ROWS, { ...NO_FILTER, block: 'Amour' }).map(r => r.name)).toEqual(['Ekamba', 'Bhuna']);
    expect(filterVillages(ROWS, { ...NO_FILTER, search: ' sA' }).map(r => r.name)).toEqual(['Sapa']);
    expect(filterVillages(ROWS, { block: 'Amour', search: 'sa' })).toEqual([]);
  });

  it('list the blocks once, A to Z', () => {
    expect(blocksOf(ROWS)).toEqual(['Amour', 'Baisa']);
  });
});

describe('key figures', () => {
  it('add up the villages shown', () => {
    const s = summarise(ROWS);
    expect(s).toMatchObject({ villages: 4, blocks: 2, ponds: 82 });
    expect(s.acres).toBeCloseTo(765, 6);
  });

  it('are zero for no villages', () => {
    expect(summarise([])).toEqual({ villages: 0, blocks: 0, ponds: 0, acres: 0 });
  });
});

describe('rankings', () => {
  it('list the villages with the most water bodies, or the most water, largest first', () => {
    expect(topVillages(ROWS, 'ponds', 3).map(r => r.name)).toEqual(['Ekamba', 'Sapa', 'Bhuna']);
    expect(topVillages(ROWS, 'acres', 2).map(r => r.name)).toEqual(['Ekamba', 'Bhuna']);
  });

  it('leave out villages with nothing to show', () => {
    expect(topVillages([v(1, 'Dry', 'A', 3, 0)], 'acres', 5)).toEqual([]);
  });

  it('list the blocks with the most water first, with their water bodies', () => {
    const b = byBlock(ROWS);
    expect(b.map(x => x.name)).toEqual(['Amour', 'Baisa']);
    expect(b[0]).toMatchObject({ ponds: 50 });
    expect(b[0].acres).toBeCloseTo(700, 6);
    expect(b[1].acres).toBeCloseTo(65, 6);              // Sapa 50 + Titiha 10 + outside villages 5
    expect(byBlock([v(1, 'Dry', 'A', 3, 0)])).toEqual([]);
  });
});

describe('bubbles', () => {
  it('are sized so that the circle area follows the water area', () => {
    const r = (a: number) => bubbleRadius(a, 100, 30, 0);
    expect(r(25) / r(100)).toBeCloseTo(0.5, 6);    // a quarter of the water: half the radius, a quarter of the area
    expect(bubbleRadius(100, 100)).toBe(30);
    expect(bubbleRadius(0, 100)).toBe(4);
    expect(bubbleRadius(5, 0)).toBe(4);
  });
});
