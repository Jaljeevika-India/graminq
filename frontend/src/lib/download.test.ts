import { describe, expect, it } from 'vitest';
import { base64ToBytes } from './download';

describe('files sent inside JSON', () => {
  it('turns base64 back into the exact bytes (an .xlsx starts with PK)', () => {
    expect([...base64ToBytes('UEsDBA==')]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    expect([...base64ToBytes('AP8Afw==')]).toEqual([0, 255, 0, 127]);       // every byte value survives
    expect(base64ToBytes('')).toHaveLength(0);
  });
});
