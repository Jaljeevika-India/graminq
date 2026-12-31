import { describe, expect, it, vi } from 'vitest';

vi.mock('./api', () => ({ api: vi.fn() }));
import { api } from './api';
import {
  AREA_UNITS, EXPORT_MAX, EXPORT_PAGE, convertDraft, fetchAllLocations, criteriaWords, criterionWords, draftToParam, emptyDraft, locationsCsv, locationsPath, paramToDraft,
  type Draft, type LocationRow,
} from './analytics';
import { parseFilters } from './filters';
import { ACRES_PER_HA } from './format';

const parseFiltersForTest = (q: string) => parseFilters(new URLSearchParams(q));

const d = (mode: Draft['mode'], a = '', b = '', unit: Draft['unit'] = 'ac'): Draft => ({ mode, a, b, unit });

describe('criteria as typed', () => {
  it('builds the text the API reads', () => {
    expect(draftToParam(d('min', '50'), 'count')).toEqual({ param: 'gte:50', error: null });
    expect(draftToParam(d('max', '5'), 'count').param).toBe('lte:5');
    expect(draftToParam(d('eq', '12'), 'count').param).toBe('eq:12');
    expect(draftToParam(d('gt', '49'), 'count').param).toBe('gt:49');
    expect(draftToParam(d('lt', '3'), 'count').param).toBe('lt:3');
    expect(draftToParam(d('btw', '10', '50'), 'count').param).toBe('btw:10:50');
    expect(draftToParam(d('min', '50'), 'area').param).toBe('gte:50:ac');
    expect(draftToParam(d('btw', '100', '500', 'ha'), 'area').param).toBe('btw:100:500:ha');
    expect(draftToParam(d('lt', '2.5', '', 'km2'), 'area').param).toBe('lt:2.5:km2');
  });

  it('"any" is no criterion', () => {
    expect(draftToParam(emptyDraft(), 'count')).toEqual({ param: null, error: null });
  });

  it.each([
    [d('min', ''), 'count', 'enter a number'],
    [d('min', 'abc'), 'count', 'enter a number'],
    [d('min', '-3'), 'count', 'cannot be negative'],
    [d('min', '2.5'), 'count', 'whole number'],
    [d('btw', '5', ''), 'count', 'both ends'],
    [d('btw', '50', '10'), 'count', 'larger than the maximum'],
    [d('lt', '0'), 'count', 'less than 0'],
    [d('min', '1e30'), 'area', 'too large'],
  ] as const)('refuses %j (%s) with a message', (draft, kind, message) => {
    const r = draftToParam(draft, kind);
    expect(r.param).toBeNull();
    expect(r.error).toContain(message);
  });

  it('accepts decimals for an area, not for a count', () => {
    expect(draftToParam(d('min', '12.5'), 'area').error).toBeNull();
    expect(draftToParam(d('min', '12.5'), 'count').error).not.toBeNull();
  });
});

describe('criteria from the URL', () => {
  it('reads what it wrote', () => {
    for (const text of ['gte:50', 'btw:10:50', 'lte:7', 'eq:3']) expect(draftToParam(paramToDraft(text, 'count'), 'count').param).toBe(text);
    for (const text of ['btw:100:500:ha', 'lt:2.5:km2', 'gte:50:ac']) expect(draftToParam(paramToDraft(text, 'area'), 'area').param).toBe(text);
    expect(paramToDraft('gte:50', 'area')).toEqual(d('min', '50', '', 'ac'));        // an area without a unit is in acres
  });

  it('ignores a text it does not know', () => {
    expect(paramToDraft('zzz:1', 'count')).toEqual(emptyDraft());
    expect(paramToDraft(undefined, 'area', 'ha')).toEqual(emptyDraft('ha'));
  });
});

describe('in words', () => {
  it('says what qualifies', () => {
    expect(criterionWords('gte:50', 'count')).toBe('at least 50 water bodies');
    expect(criterionWords('btw:100:500:ac', 'area')).toBe('between 100 and 500 acres');
    expect(criterionWords('lt:5', 'count')).toBe('fewer than 5 water bodies');
    expect(criterionWords('lt:5:ha', 'area')).toBe('less than 5 hectares');
    expect(criteriaWords({ loc_level: 'village', loc_count: 'gte:50', loc_area: 'gte:50:ac' })).toBe('villages with at least 50 water bodies and at least 50 acres');
    expect(criteriaWords({ loc_level: 'district', loc_area: 'gte:1000:ac' })).toBe('districts with at least 1,000 acres');
    expect(criteriaWords({ loc_level: 'panchayat' })).toBe('every gram panchayat');
  });
});

describe('area units', () => {
  it('follows the brief: 1 ha is about 2.47105 acres, 1 km² about 247.105 acres', () => {
    expect(ACRES_PER_HA).toBeCloseTo(2.47105, 4);
    expect(AREA_UNITS.km2.perHa * 100).toBeCloseTo(1, 9);                        // 1 km² = 100 ha
    expect(100 * ACRES_PER_HA).toBeCloseTo(247.105, 2);
  });

  it('changing the unit keeps the meaning', () => {
    const ha = convertDraft(d('btw', '100', '200', 'ha'), 'ac');
    expect(ha.unit).toBe('ac');
    expect(Number(ha.a)).toBeCloseTo(247.105, 2);
    expect(Number(ha.b)).toBeCloseTo(494.211, 2);
    expect(Number(convertDraft(d('min', '1', '', 'km2'), 'ac').a)).toBeCloseTo(247.105, 2);
    expect(Number(convertDraft(ha, 'ha').a)).toBeCloseTo(100, 4);
    expect(convertDraft(d('min', '', '', 'ac'), 'ha').a).toBe('');                // an empty box stays empty
  });
});

describe('the locations request', () => {
  it('carries the places, the criteria and the table settings', () => {
    const f = parseFiltersForTest('state=1&district=2,3&loc_count=gte:50&area_min=0.5');
    const path = locationsPath(f, { level: 'village', search: ' Kol ', sort: 'area', dir: 'asc', limit: 50, offset: 100 });
    const q = new URLSearchParams(path.split('?')[1]);
    expect(path.startsWith('/analytics/locations?')).toBe(true);
    expect(q.get('state')).toBe('1'); expect(q.get('district')).toBe('2,3'); expect(q.get('loc_count')).toBe('gte:50');
    expect(q.get('loc_level')).toBe('village'); expect(q.get('area_min')).toBe('0.5');
    expect(q.get('search')).toBe('Kol'); expect(q.get('sort')).toBe('area'); expect(q.get('dir')).toBe('asc');
    expect(q.get('limit')).toBe('50'); expect(q.get('offset')).toBe('100');
    // the table's search text is not the water-body name filter (`q`)
    expect(q.has('q')).toBe(false);
  });

  it('leaves out an empty search', () => {
    const path = locationsPath({}, { level: 'block', search: '  ', sort: 'count', dir: 'desc', limit: 50, offset: 0 });
    expect(new URLSearchParams(path.split('?')[1]).has('search')).toBe(false);
  });
});

describe('CSV export', () => {
  const row = (o: Partial<LocationRow>): LocationRow => ({
    id: 1, level: 'village', name: 'Kanwa', code: '228626', state: 'Bihar', state_id: 1, district: 'Madhubani', district_id: 2,
    block: 'Ghoghardiha', block_id: 3, panchayat: null, water_bodies: 52, area_ha: 20.2342, area_acres: 50, avg_area_ha: 0.389,
    avg_area_acres: 0.96154, villages: null, blocks: null, lon: 86.123456789, lat: 26.4, bbox: null, ...o,
  });

  it('has a header, a row per location, and every figure in acres and hectares', () => {
    const csv = locationsCsv([row({})]);
    const lines = csv.replace('﻿', '').trim().split('\r\n');
    expect(lines[0]).toBe('Level,Name,Code,Gram panchayat,Block / taluka,District,State,Water bodies,Total area (acres),Total area (ha),Average area (acres),Villages with water bodies,Blocks with water bodies,Latitude,Longitude');
    expect(lines[1]).toBe('village,Kanwa,228626,,Ghoghardiha,Madhubani,Bihar,52,50,20.234,0.962,,,26.4,86.123457');
    expect(csv.startsWith('﻿')).toBe(true);                                      // Excel reads it as UTF-8
  });

  it('quotes what must be quoted and defuses spreadsheet formulas', () => {
    const csv = locationsCsv([row({ name: 'A, "B"', block: '=HYPERLINK("x")' })]);
    expect(csv).toContain('"A, ""B"""');
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
  });
});


describe('CSV export of formulas', () => {
  it('defuses a leading tab or carriage return as well', () => {
    const r = { id: 1, level: 'village', name: '\t=1+1', code: null, state: 'S', state_id: 1, district: 'D', district_id: 2, block: 'B', block_id: 3, panchayat: null,
      water_bodies: 1, area_ha: 1, area_acres: 2.47, avg_area_ha: 1, avg_area_acres: 2.47, villages: null, blocks: null, lon: 1, lat: 2, bbox: null } as LocationRow;
    expect(locationsCsv([r])).toContain("'\t=1+1");
    expect(locationsCsv([{ ...r, name: '\r=1' }])).toContain("\"'\r=1\"");
  });
});

describe('exporting every location', () => {
  const page = (n: number, total: number) => ({ rows: Array.from({ length: n }, (_, i) => ({ id: i })), total }) as unknown as Awaited<ReturnType<typeof api>>;
  const mocked = vi.mocked(api);

  it('joins the pages, reports progress and says nothing is missing', async () => {
    mocked.mockReset();
    mocked.mockResolvedValueOnce(page(EXPORT_PAGE, 2500)).mockResolvedValueOnce(page(500, 2500));
    const seen: number[] = [];
    const r = await fetchAllLocations({}, { level: 'village', search: '', sort: 'count', dir: 'desc' }, d => seen.push(d));
    expect(r.rows).toHaveLength(2500);
    expect(r.truncated).toBe(false);
    expect(seen).toEqual([EXPORT_PAGE, 2500]);
    expect(mocked.mock.calls[1][0]).toContain(`offset=${EXPORT_PAGE}`);
  });

  it('says so when it stops at the most it will export', async () => {
    mocked.mockReset();
    mocked.mockImplementation(async () => page(EXPORT_PAGE, 250_000));
    const r = await fetchAllLocations({}, { level: 'village', search: '', sort: 'count', dir: 'desc' });
    expect(r.rows).toHaveLength(EXPORT_MAX);
    expect(r.total).toBe(250_000);
    expect(r.truncated).toBe(true);
  });

  it('does not loop when the server returns fewer rows than it promised', async () => {
    mocked.mockReset();
    mocked.mockResolvedValueOnce(page(10, 5000)).mockResolvedValueOnce(page(0, 5000));
    const r = await fetchAllLocations({}, { level: 'village', search: '', sort: 'count', dir: 'desc' });
    expect(r.rows).toHaveLength(10);
    expect(mocked).toHaveBeenCalledTimes(2);
    expect(r.truncated).toBe(true);
  });
});
