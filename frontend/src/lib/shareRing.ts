// Numbers behind the ring chart ("who holds how much of the water"): the biggest places become slices, the rest one "Other" slice, and the
// geometry of each slice. Pure functions (no React) so they can be tested.
import { acresOf, byBlock, keyOf, type VillageRow } from './villageCharts';

export type Metric = 'ponds' | 'acres';

/** Key of the slice that stands for all the smaller places together. */
export const OTHER = '__other__';

/** One colour per slice, in this order (the first five slots of the chart palette, checked for colour-blind readers); "Other" is a plain slate. */
export const SLICE_COLOURS = ['#2A78D6', '#EB6834', '#1BAF7A', '#EDA100', '#E87BA4'];
export const OTHER_COLOUR = '#5B6B73';
export const MAX_SLICES = 5;

/** A block or a village, as the ring needs it. */
export interface ShareItem { key: string; name: string; ponds: number; acres: number }

export interface Slice extends ShareItem {
  value: number;           // ponds or acres, whichever is counted
  share: number;           // 0..1 of all the places together
  members: Slice[];        // for the "Other" slice: the places inside it, largest first
}

export const blockItems = (rows: VillageRow[]): ShareItem[] => byBlock(rows).map(b => ({ key: b.name, name: b.name, ponds: b.ponds, acres: b.acres }));
export const villageItems = (rows: VillageRow[]): ShareItem[] => rows.map(r => ({ key: keyOf(r), name: r.name, ponds: r.ponds, acres: acresOf(r) }));

/**
 * The slices of the ring, largest first: the `max` biggest places, and everything else together as one "Other" slice. A single leftover
 * place is shown as itself (an "Other" of one says nothing). Places with nothing to count are left out.
 */
export function toSlices(items: ShareItem[], metric: Metric, otherName: (n: number) => string, max = MAX_SLICES): Slice[] {
  const val = (i: ShareItem) => (metric === 'ponds' ? i.ponds : i.acres);
  const sorted = items.filter(i => val(i) > 0).sort((a, b) => val(b) - val(a) || a.name.localeCompare(b.name));
  const total = sorted.reduce((s, i) => s + val(i), 0);
  if (!total) return [];
  const make = (i: ShareItem): Slice => ({ ...i, value: val(i), share: val(i) / total, members: [] });
  if (sorted.length <= max + 1) return sorted.map(make);
  const rest = sorted.slice(max).map(make);
  const other: Slice = {
    key: OTHER, name: otherName(rest.length), ponds: rest.reduce((s, r) => s + r.ponds, 0), acres: rest.reduce((s, r) => s + r.acres, 0),
    value: rest.reduce((s, r) => s + r.value, 0), share: rest.reduce((s, r) => s + r.share, 0), members: rest,
  };
  return [...sorted.slice(0, max).map(make), other];
}

export interface Found { slice: Slice; /** the slice it is drawn in (the "Other" slice for a small place) */ drawnIn: Slice; colour: string }

/** The slice for a key, or, for a small place inside "Other", that place with the colour of "Other". */
export function findSlice(slices: Slice[], key: string | null): Found | null {
  if (!key) return null;
  const i = slices.findIndex(s => s.key === key);
  if (i >= 0) return { slice: slices[i], drawnIn: slices[i], colour: key === OTHER ? OTHER_COLOUR : SLICE_COLOURS[i % SLICE_COLOURS.length] };
  for (const s of slices) {
    const m = s.members.find(x => x.key === key);
    if (m) return { slice: m, drawnIn: s, colour: OTHER_COLOUR };
  }
  return null;
}

export const sliceColour = (slices: Slice[], index: number) => (slices[index]?.key === OTHER ? OTHER_COLOUR : SLICE_COLOURS[index % SLICE_COLOURS.length]);

export interface Angles { a0: number; a1: number; mid: number }

/** Start and end angle of each slice in radians, clockwise from twelve o'clock. */
export function sliceAngles(slices: Slice[]): Angles[] {
  let a = 0;
  return slices.map(s => { const a0 = a; a += s.share * 2 * Math.PI; return { a0, a1: a, mid: (a0 + a) / 2 }; });
}

const round = (n: number) => Math.round(n * 100) / 100;

/** SVG path of one slice of a ring: outer radius `r1`, inner radius `r0`, from angle `a0` to `a1` (clockwise from the top). */
export function arcPath(cx: number, cy: number, r1: number, r0: number, a0: number, a1: number): string {
  const end = Math.min(a1, a0 + 2 * Math.PI - 0.001);       // a whole ring: stop a hair short so the arc has two different ends
  const p = (r: number, a: number) => `${round(cx + r * Math.sin(a))} ${round(cy - r * Math.cos(a))}`;
  const big = end - a0 > Math.PI ? 1 : 0;
  return `M ${p(r1, a0)} A ${r1} ${r1} 0 ${big} 1 ${p(r1, end)} L ${p(r0, end)} A ${r0} ${r0} 0 ${big} 0 ${p(r0, a0)} Z`;
}

/** A slice's share as text: "52%", and "<1%" for a sliver. */
export const pctText = (share: number) => (share > 0 && share < 0.01 ? '<1%' : `${Math.round(share * 100)}%`);
