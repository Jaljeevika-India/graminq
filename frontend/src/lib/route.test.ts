import { describe, expect, it } from 'vitest';
import { googleLegs, toGpx, toKml, type Stop } from './route';

const stops: Stop[] = Array.from({ length: 12 }, (_, k) => ({ lat: 25 + k / 1000, lon: 85, name: `C01 · stop ${k + 1}`, desc: 'A & B' }));

describe('route for the field', () => {
  it('covers every stop in parts that start where the last one ended', () => {
    const legs = googleLegs(stops, 5);
    expect(legs.map(l => [l.from, l.to])).toEqual([[1, 5], [5, 9], [9, 12]]);
    const u = new URL(legs[0].url);
    expect(u.searchParams.get('origin')).toBe('25,85');
    expect(u.searchParams.get('destination')).toBe('25.004,85');
    expect(u.searchParams.get('waypoints')!.split('|')).toHaveLength(3);        // mobile browsers take 3
    expect(googleLegs(stops, 10).map(l => [l.from, l.to])).toEqual([[1, 10], [10, 12]]);
    expect(googleLegs(stops.slice(0, 2), 10)).toHaveLength(1);
    expect(googleLegs(stops.slice(0, 1), 10)).toEqual([]);
  });

  it('writes GPX and KML with every stop, in order, escaped', () => {
    const g = toGpx('Plan <1>', stops);
    expect(g.match(/<wpt /g)).toHaveLength(12);
    expect(g).toContain('<name>Plan &lt;1&gt;</name>');
    expect(g).toContain('<desc>A &amp; B</desc>');
    expect(g.indexOf('stop 1<')).toBeLessThan(g.indexOf('stop 12<'));
    const k = toKml('Plan', stops);
    expect(k.match(/<Point>/g)).toHaveLength(12);
    expect(k).toContain('<coordinates>85,25 85,25.001');
  });
});
