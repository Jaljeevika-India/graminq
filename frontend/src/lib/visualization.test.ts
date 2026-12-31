import { describe, expect, it } from 'vitest';
import { drillLevel } from './visualization';

describe('drillLevel', () => {
  it('lists the states while no place is chosen', () => {
    expect(drillLevel({})).toBe('state');
  });
  it('goes one step down for each place chosen', () => {
    expect(drillLevel({ state: [1] })).toBe('district');
    expect(drillLevel({ state: [1], district: [12] })).toBe('block');
  });
  it('lists nothing more once a block, a panchayat or a village is chosen', () => {
    expect(drillLevel({ state: [1], district: [12], block: [40] })).toBeNull();
    expect(drillLevel({ panchayat: [5] })).toBeNull();
    expect(drillLevel({ village: [9] })).toBeNull();
  });
  it('treats an empty choice as no choice', () => {
    expect(drillLevel({ state: [], district: [] })).toBe('state');
  });
});
