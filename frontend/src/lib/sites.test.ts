import { describe, expect, it } from 'vitest';
import { directory, type Site } from './sites';

const SITES: Site[] = [
  { url: 'https://jaljeevika-gis.vercel.app', label: 'Bihar and Telangana', states: [{ id: 1, name: 'Bihar' }, { id: 20000001, name: 'Telangana' }] },
  { url: 'https://jaljeevika-mh.vercel.app/', label: 'Maharashtra', states: [{ id: 10000001, name: 'Maharashtra' }] },
];

describe('one site per database', () => {
  it('links the other sites\' states and keeps its own', () => {
    const d = directory(SITES, 'jaljeevika-gis.vercel.app');
    expect(d.remoteStates()).toEqual([expect.objectContaining({ id: 10000001, name: 'Maharashtra', href: 'https://jaljeevika-mh.vercel.app/?state=10000001' })]);
    expect(d.elsewhere(10000001)?.label).toBe('Maharashtra');      // left over here (unloaded): offered by its own site
    expect(d.elsewhere(1)).toBeNull();
    const mh = directory(SITES, 'JALJEEVIKA-MH.vercel.app');
    expect(mh.remoteStates().map(s => s.name)).toEqual(['Bihar', 'Telangana']);
    expect(mh.elsewhere(10000001)).toBeNull();
  });

  it('a laptop, a preview address or an unknown site: every state is its own', () => {
    for (const self of ['', 'jaljeevika-abc123-g1-3c69.vercel.app', 'localhost:5173']) {
      const d = directory(SITES, self);
      expect(d.remoteStates()).toEqual([]);
      expect(d.elsewhere(10000001)).toBeNull();
    }
  });
});
