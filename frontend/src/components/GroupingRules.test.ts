import { describe, expect, it } from 'vitest';
import { readNumber } from './GroupingRules';

describe('number boxes of the grouping rules take any typing', () => {
  const radius = { min: 50, max: 20_000, integer: true };
  const largest = { min: 2, max: 2000, integer: true, optional: true };
  const km = { min: 0.2, max: 100, optional: true };

  it('counts a number in range at once', () => {
    expect(readNumber('1500', radius)).toEqual({ ok: true, value: 1500 });
    expect(readNumber(' 15 ', largest)).toEqual({ ok: true, value: 15 });
    expect(readNumber('0.5', km)).toEqual({ ok: true, value: 0.5 });
    expect(readNumber('1e3', radius)).toEqual({ ok: true, value: 1000 });
  });

  it('leaves half-typed or out-of-range text as typed, without counting it', () => {
    // typing 1500 goes through 1, 15, 150: the first two are below 50 and must not jump to 50
    expect(readNumber('1', radius).ok).toBe(false);
    expect(readNumber('15', radius).ok).toBe(false);
    expect(readNumber('150', radius)).toEqual({ ok: true, value: 150 });
    // typing 15 in "largest" goes through 1 (below 2): it must not become 2, then 25
    expect(readNumber('1', largest).ok).toBe(false);
    expect(readNumber('25000', radius).ok).toBe(false);
    expect(readNumber('2.5', largest).ok).toBe(false);          // a count is a whole number
    expect(readNumber('abc', radius).ok).toBe(false);
  });

  it('an empty box means no limit where there may be none, and is not yet usable elsewhere', () => {
    expect(readNumber('', largest)).toEqual({ ok: true, value: null });
    expect(readNumber('  ', km)).toEqual({ ok: true, value: null });
    expect(readNumber('', radius).ok).toBe(false);
  });
});
