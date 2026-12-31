import { describe, expect, it } from 'vitest';
import { ACRES_PER_HA } from './format';
import { coveragePartsOf, median, sizeBuckets, topByArea, type ChartCluster } from './clusterCharts';

const acresToHa = (a: number) => a / ACRES_PER_HA;
const cl = (seq: number, wb: number, acres: number, name = `C${seq}`): ChartCluster =>
  ({ seq, name, wb_count: wb, total_area_ha: acresToHa(acres) });

describe('sizeBuckets', () => {
  it('groups by water bodies per cluster in steps of five up to 25', () => {
    const b = sizeBuckets([cl(1, 3, 10), cl(2, 5, 10), cl(3, 6, 10), cl(4, 25, 100), cl(5, 24, 50)]);
    expect(b.map(x => x.label)).toEqual(['1–5', '6–10', '11–15', '16–20', '21–25']);
    expect(b.map(x => x.count)).toEqual([2, 1, 0, 0, 2]);
    expect(b[4].wb).toBe(49);
    expect(Math.round(b[4].acres)).toBe(150);
  });

  it('uses single numbers when clusters are small, and wider steps for big ones', () => {
    expect(sizeBuckets([cl(1, 2, 1), cl(2, 3, 1)]).map(x => x.label)).toEqual(['1', '2', '3']);
    const wide = sizeBuckets([cl(1, 4, 1), cl(2, 180, 1)]);
    expect(wide.length).toBeLessThanOrEqual(8);
    expect(wide.reduce((s, x) => s + x.count, 0)).toBe(2);
    expect(wide[wide.length - 1].count).toBe(1);
  });

  it('is empty without clusters', () => {
    expect(sizeBuckets([])).toEqual([]);
  });
});

describe('topByArea', () => {
  it('lists the largest first, in acres, with the block', () => {
    const rows = [{ ...cl(1, 4, 20), block: 'Benipatti' }, cl(2, 9, 300), cl(3, 2, 0)];
    const top = topByArea(rows, 5);
    expect(top.map(x => x.key)).toEqual(['2', '1']);
    expect(top[0].value).toBe(300);
    expect(top[1].sub).toBe('4 water bodies · Benipatti');
  });
});

describe('median and coverage', () => {
  it('median of odd and even lists', () => {
    expect(median([])).toBeNull();
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });

  it('a preview says why water bodies were left out, a saved plan only that they were', () => {
    expect(coveragePartsOf(80, 100, 15, 5).map(p => [p.key, p.n])).toEqual([['in', 80], ['few', 15], ['limit', 5]]);
    expect(coveragePartsOf(80, 100).map(p => [p.key, p.n])).toEqual([['in', 80], ['left', 20]]);
    expect(coveragePartsOf(100, 100).map(p => p.key)).toEqual(['in']);
  });
});
