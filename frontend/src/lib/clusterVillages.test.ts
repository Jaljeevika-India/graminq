import { describe, expect, it } from 'vitest';
import { byVillage, mainVillage, NO_VILLAGE, teamMessage, villageList, villagesInOrder, villageText } from './clusterVillages';

const rows = [
  { name: 'A', village_names: ['Rahika', 'Sundarpur', 'Bela', 'Pipra'], villages: 4 },
  { name: 'B', village_names: ['Sundarpur'], villages: 1 },
  { name: 'C', village_names: [], villages: 0 },
  { name: 'D', village_names: null, villages: 3 },        // a plan from before village names were listed
];

describe('villages of a cluster', () => {
  it('shows the first two names and how many more', () => {
    expect(villageText(rows[0])).toBe('Rahika, Sundarpur +2 more');
    expect(villageText(rows[1])).toBe('Sundarpur');
    expect(villageText(rows[2])).toBe('—');
    expect(villageText(rows[3])).toBe('3 villages');
    expect(villageText({ village_names: null, villages: 1 })).toBe('1 village');
  });

  it('the main village is the first one listed', () => {
    expect(mainVillage(rows[0])).toBe('Rahika');
    expect(mainVillage(rows[2])).toBe(NO_VILLAGE);
  });

  it('finds clusters by any of their villages, ignoring case and spaces', () => {
    expect(byVillage(rows, 'sundar').map(r => r.name)).toEqual(['A', 'B']);
    expect(byVillage(rows, '  PIPRA ').map(r => r.name)).toEqual(['A']);
    expect(byVillage(rows, 'Nowhere')).toEqual([]);
    expect(byVillage(rows, '   ')).toBe(rows);              // no search: every cluster
  });

  it('lists every village once, A to Z, with its number of clusters', () => {
    expect(villageList(rows)).toEqual([['Bela', 1], ['Pipra', 1], ['Rahika', 1], ['Sundarpur', 2]]);
  });

  it('villages of a route: each once, in the order they are visited', () => {
    expect(villagesInOrder(['Agai', 'Agai', null, 'Sundarpur', 'Agai', undefined])).toEqual(['Agai', 'Sundarpur']);
    expect(villagesInOrder([null])).toEqual([]);
  });
});

describe('message for the team', () => {
  const area = (ha: number | null | undefined) => `${ha} ha`;
  const stops = [
    { id: 11, village: 'Agai', area_ha: 0.5, lat: 26.1, lon: 86.1 },
    { id: 12, village: 'Sundarpur', area_ha: null, lat: 26.2, lon: 86.2 },
    { id: 13, village: null, area_ha: 1, lat: null, lon: null },
  ];
  it('says where to go, how much, by when, and every stop with its village', () => {
    const m = teamMessage({ name: 'Benipatti C03', plan: 'Rabi survey', block: 'Benipatti', district: 'Madhubani', wb_count: 3,
      area: '3.7 acres', due: '30 Oct 2026', worker: 'Field team 1', directions: ['https://maps/1'] }, stops, area);
    expect(m.split('\n')).toEqual([
      'Benipatti C03 (Rabi survey)',
      'Villages: Agai, Sundarpur',
      'Block: Benipatti, Madhubani',
      '3 water bodies · 3.7 acres · due 30 Oct 2026',
      'Field worker: Field team 1',
      '',
      'Stops in visit order:',
      '1. Agai · water body 11 · 0.5 ha · https://www.google.com/maps/?q=26.1,86.1',
      '2. Sundarpur · water body 12 · https://www.google.com/maps/?q=26.2,86.2',
      `3. ${NO_VILLAGE} · water body 13 · 1 ha`,
      '',
      'Directions (Google Maps):',
      'https://maps/1',
    ]);
  });
  it('one village is "Village"; no worker, due date or directions: those lines are left out', () => {
    const m = teamMessage({ name: 'Agai C01', wb_count: 1, area: '1 acre', directions: [] }, stops.slice(0, 1), area);
    expect(m).toBe('Agai C01\nVillage: Agai\nBlock: —\n1 water body · 1 acre\n\nStops in visit order:\n'
      + '1. Agai · water body 11 · 0.5 ha · https://www.google.com/maps/?q=26.1,86.1');
  });
});
