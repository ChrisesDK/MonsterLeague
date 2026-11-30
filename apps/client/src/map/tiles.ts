/**
 * The basemap's `pmtiles://` protocol (owner bug: after the installed app had been in the
 * background a while, the Town Map and sometimes the game map stayed blank until a restart).
 * pmtiles keeps the file's header and directories as promises, and a failed read (the phone
 * dropped the network in the background, an aborted request) stays cached as a rejected
 * promise, so every later map of that file failed. Here a failed read throws the caches away
 * (a fresh Protocol), and `resetTiles` does the same when the app comes back.
 */
import maplibregl from 'maplibre-gl';
import { Protocol } from 'pmtiles';

let protocol = new Protocol();
let registered = false;

/**
 * How long one read of the file may take (owner bug: another region's Town Map stayed blank,
 * only its stamps, until a restart). A read the phone's network never answers is not a
 * failure, so the header promise stayed pending in the cache and every later map of that
 * file waited on it for ever. After this long the caches start over and the read is tried
 * once more. A header or a tile is a few kB, so this is far above a slow phone's time.
 */
export const TILE_READ_TIMEOUT_MS = 10_000;

class ReadTimeout extends Error {}

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ReadTimeout('pmtiles read timed out')), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/** Registers the protocol once (every map that shows the basemap calls this). */
export function ensureTiles(): void {
  if (registered) return;
  registered = true;
  maplibregl.addProtocol('pmtiles', async (params, abort) => {
    for (let attempt = 0; ; attempt++) {
      const current = protocol;
      try {
        return await within(current.tilev4(params, abort), TILE_READ_TIMEOUT_MS);
      } catch (e) {
        // a request the map itself cancelled is no fault of the file
        if (abort.signal.aborted) throw e;
        if (current === protocol) protocol = new Protocol();
        // one more try with fresh caches (a failed or hung read), then give up
        if (attempt >= 1) throw e;
      }
    }
  });
}

/** Starts the tile caches over (the next reads go to the file again). */
export function resetTiles(): void {
  protocol = new Protocol();
}
