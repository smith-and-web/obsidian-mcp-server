import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';

vi.mock('node:crypto', async importOriginal => {
  const original = await importOriginal();
  return { ...original, timingSafeEqual: vi.fn(original.timingSafeEqual) };
});

const { timingSafeEqual } = await import('node:crypto');
const { matchScopedKey } = await import('../src/agent/keys.js');

const sha = text => createHash('sha256').update(text).digest('hex');
const keys = ['a', 'b', 'c'].map(name => ({ name, sha256: sha(`key-${name}`) }));

describe('scoped key comparison', () => {
  it.each(['key-a', 'key-c', 'unknown'])(
    'compares %s against every key in constant time, whichever matches',
    token => {
      timingSafeEqual.mockClear();
      matchScopedKey(token, keys);
      expect(timingSafeEqual).toHaveBeenCalledTimes(keys.length);
      for (const [a, b] of timingSafeEqual.mock.calls) expect(a.length).toBe(b.length);
    }
  );
});
