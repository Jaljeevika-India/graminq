// The Visualization page: which places to list beside the villages. The page goes down one step at a time: with no place chosen it
// lists the states, with a state chosen its districts, with a district chosen its blocks. Once a block is chosen only villages are left.
import type { Level } from './analytics';
import type { Filters } from './filters';

export type PlaceFilters = Pick<Filters, 'state' | 'district' | 'block' | 'panchayat' | 'village'>;

/** The level of the places the page lists for these filters, or null when a block (or something below it) is already chosen. */
export function drillLevel(f: PlaceFilters): Extract<Level, 'state' | 'district' | 'block'> | null {
  if (f.block?.length || f.panchayat?.length || f.village?.length) return null;
  if (f.district?.length) return 'block';
  if (f.state?.length) return 'district';
  return 'state';
}
