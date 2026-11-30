import { beforeEach, describe, expect, it, vi } from 'vitest';

// The protocol handler maplibre would call, and every pmtiles Protocol made.
let handler: (p: { url: string }, a: AbortController) => Promise<unknown>;
const made: { tilev4: ReturnType<typeof vi.fn> }[] = [];
/** How many of the next reads fail, and how many never answer. */
let fails = 0;
let hangs = 0;
vi.mock('maplibre-gl', () => ({
  default: { addProtocol: (_: string, h: typeof handler) => (handler = h) },
}));
vi.mock('pmtiles', () => ({
  Protocol: class {
    tilev4 = vi.fn(async () => {
      if (hangs > 0) {
        hangs--;
        return new Promise(() => {});
      }
      if (fails > 0) {
        fails--;
        throw new Error('network');
      }
      return { data: 'ok' };
    });
    constructor() {
      made.push(this);
    }
  },
}));

describe('pmtiles protocol (owner bugs: blank maps after the background, a blank other region)', () => {
  beforeEach(() => {
    vi.resetModules();
    made.length = 0;
    fails = 0;
    hangs = 0;
  });
  it('a failed read starts the caches over and is tried once more', async () => {
    const { ensureTiles } = await import('../src/map/tiles');
    ensureTiles();
    const first = made.length;
    await expect(handler({ url: 'pmtiles://x' }, new AbortController())).resolves.toEqual({
      data: 'ok',
    });
    fails = 1;
    await expect(handler({ url: 'pmtiles://x' }, new AbortController())).resolves.toEqual({
      data: 'ok',
    });
    expect(made.length).toBe(first + 1); // a fresh Protocol for the second try
    // failing twice gives up (with fresh caches for the next read)
    fails = 2;
    await expect(handler({ url: 'pmtiles://x' }, new AbortController())).rejects.toThrow('network');
    expect(made.length).toBe(first + 3);
  });
  it('an aborted read keeps the caches', async () => {
    const { ensureTiles } = await import('../src/map/tiles');
    ensureTiles();
    const first = made.length;
    const aborted = new AbortController();
    aborted.abort();
    fails = 1;
    await expect(handler({ url: 'pmtiles://x' }, aborted)).rejects.toThrow();
    expect(made.length).toBe(first);
  });
  it('a read that never answers times out, starts the caches over and is tried again', async () => {
    vi.useFakeTimers();
    try {
      const { ensureTiles, TILE_READ_TIMEOUT_MS } = await import('../src/map/tiles');
      ensureTiles();
      const first = made.length;
      hangs = 1;
      const read = handler({ url: 'pmtiles://x' }, new AbortController());
      await vi.advanceTimersByTimeAsync(TILE_READ_TIMEOUT_MS + 1);
      await expect(read).resolves.toEqual({ data: 'ok' });
      expect(made.length).toBe(first + 1);
    } finally {
      vi.useRealTimers();
    }
  });
  it('resetTiles makes a fresh one too', async () => {
    const { resetTiles } = await import('../src/map/tiles');
    const before = made.length;
    resetTiles();
    expect(made.length).toBe(before + 1);
  });
});
