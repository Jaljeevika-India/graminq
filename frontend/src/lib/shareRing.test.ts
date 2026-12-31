import { describe, expect, it } from 'vitest';
import { arcPath, findSlice, OTHER, OTHER_COLOUR, pctText, sliceAngles, SLICE_COLOURS, toSlices, type ShareItem } from './shareRing';

const item = (name: string, ponds: number, acres: number): ShareItem => ({ key: name, name, ponds, acres });
const other = (n: number) => `${n} other places`;

describe('toSlices', () => {
  const items = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map((n, i) => item(n, 80 - i * 10, 8 - i));

  it('keeps the five biggest and adds one "Other" for the rest', () => {
    const s = toSlices(items, 'ponds', other);
    expect(s.map(x => x.key)).toEqual(['A', 'B', 'C', 'D', 'E', OTHER]);
    const o = s[5];
    expect(o.name).toBe('3 other places');
    expect(o.members.map(m => m.key)).toEqual(['F', 'G', 'H']);
    expect(o.ponds).toBe(30 + 20 + 10);
  });

  it('shares add up to one', () => {
    const s = toSlices(items, 'acres', other);
    expect(s.reduce((t, x) => t + x.share, 0)).toBeCloseTo(1, 10);
  });

  it('shows a single leftover place as itself', () => {
    const s = toSlices(items.slice(0, 6), 'ponds', other);
    expect(s.map(x => x.key)).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
  });

  it('follows the metric and drops places with nothing to count', () => {
    const s = toSlices([item('X', 10, 0), item('Y', 0, 5), item('Z', 3, 9)], 'acres', other);
    expect(s.map(x => x.key)).toEqual(['Z', 'Y']);
    expect(toSlices([item('X', 0, 0)], 'ponds', other)).toEqual([]);
  });

  it('breaks ties by name', () => {
    expect(toSlices([item('b', 5, 1), item('a', 5, 1)], 'ponds', other).map(x => x.key)).toEqual(['a', 'b']);
  });
});

describe('findSlice', () => {
  const s = toSlices(['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((n, i) => item(n, 70 - i * 10, 1)), 'ponds', other);
  it('finds a slice with its colour', () => {
    expect(findSlice(s, 'B')?.colour).toBe(SLICE_COLOURS[1]);
    expect(findSlice(s, OTHER)?.colour).toBe(OTHER_COLOUR);
  });
  it('finds a small place inside "Other"', () => {
    const f = findSlice(s, 'G');
    expect(f?.slice.name).toBe('G');
    expect(f?.drawnIn.key).toBe(OTHER);
  });
  it('returns nothing for an unknown key or none', () => {
    expect(findSlice(s, 'nope')).toBeNull();
    expect(findSlice(s, null)).toBeNull();
  });
});

describe('geometry', () => {
  it('slices run clockwise from the top and fill the circle', () => {
    const a = sliceAngles(toSlices([item('A', 1, 1), item('B', 3, 1)], 'ponds', other));       // B is the bigger: it comes first, three quarters of the ring
    expect(a[0].a0).toBe(0);
    expect(a[0].a1).toBeCloseTo(Math.PI * 1.5, 10);
    expect(a[1].a0).toBeCloseTo(Math.PI * 1.5, 10);
    expect(a[1].a1).toBeCloseTo(2 * Math.PI, 10);
  });
  it('a path starts at the top of the outer edge', () => {
    expect(arcPath(100, 100, 80, 50, 0, Math.PI / 2)).toMatch(/^M 100 20 A 80 80 0 0 1 180 100 L 150 100 A 50 50 0 0 0 100 50 Z$/);
  });
  it('flags the long way round for a slice over half the ring', () => {
    expect(arcPath(100, 100, 80, 50, 0, Math.PI * 1.5)).toContain('A 80 80 0 1 1');
  });
  it('draws a single whole slice without collapsing', () => {
    const d = arcPath(100, 100, 80, 50, 0, 2 * Math.PI);
    expect(d).toContain('A 80 80 0 1 1');
    expect(d).not.toContain('NaN');
  });
});

describe('pctText', () => {
  it('rounds and marks slivers', () => {
    expect(pctText(0.524)).toBe('52%');
    expect(pctText(0.004)).toBe('<1%');
    expect(pctText(0)).toBe('0%');
  });
});
