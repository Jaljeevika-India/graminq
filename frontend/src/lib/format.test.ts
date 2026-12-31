import { describe, expect, it } from 'vitest';
import { ACRES_PER_HA, acresToHa, fmtAcres, haToAcres } from './format';

describe('cluster planning areas in acres', () => {
  it('converts with the international acre', () => {
    expect(ACRES_PER_HA).toBeCloseTo(10_000 / 4046.8564224, 12);
    expect(haToAcres(1)).toBeCloseTo(2.4710538, 6);
    expect(acresToHa(haToAcres(3.75))).toBeCloseTo(3.75, 12);
  });

  it('writes acres like hectares', () => {
    expect(fmtAcres(1 / ACRES_PER_HA)).toBe('1 acre');
    expect(fmtAcres(1)).toBe('2.47 acres');
    expect(fmtAcres(5)).toBe('12.4 acres');
    expect(fmtAcres(500)).toBe('1,236 acres');
    expect(fmtAcres(null)).toBe('—');
  });

  it('the acres boxes round-trip through the hectare filters', () => {
    // what the page does: acres typed -> hectares in the filter (4 decimals) -> acres shown again (2 decimals)
    const toHa = (t: string) => +acresToHa(Number(t)).toFixed(4);
    const toText = (ha: number) => String(+haToAcres(ha).toFixed(2));
    for (const typed of ['2.5', '1', '0.25', '10', '123.45']) expect(toText(toHa(typed))).toBe(typed);
  });
});
