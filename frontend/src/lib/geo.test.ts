import { describe, expect, it } from 'vitest';
import { distM, measure, sidesM } from './geo';

describe('live measurements of a drawn outline', () => {
  // 0.001° x 0.001° near Patna (25.6° N): about 100.4 m east-west and 111.2 m north-south on the sphere
  const square = [[85.030, 25.600], [85.031, 25.600], [85.031, 25.601], [85.030, 25.601]];

  it('measures each side, the perimeter and the area', () => {
    const m = measure(square);
    expect(m.sides).toHaveLength(4);
    expect(m.sides[0]).toBeCloseTo(100.3, 0);
    expect(m.sides[1]).toBeCloseTo(111.2, 0);
    expect(m.perimeterM).toBeGreaterThan(420);
    expect(m.perimeterM).toBeLessThan(425);
    expect(m.areaHa).toBeGreaterThan(1.10);
    expect(m.areaHa).toBeLessThan(1.13);         // the server (ellipsoid) said 1.113 ha for this square
  });

  it('two corners make one side and no area; one corner nothing', () => {
    expect(sidesM(square.slice(0, 2))).toHaveLength(1);
    expect(measure(square.slice(0, 2)).areaHa).toBe(0);
    expect(measure(square.slice(0, 1))).toEqual({ perimeterM: 0, areaHa: 0, sides: [] });
    expect(distM([85, 25], [85, 25])).toBe(0);
  });
});
