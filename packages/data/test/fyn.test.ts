import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MUNICIPALITIES } from '../src/index';

/**
 * The Fyn map (tools/region-builder/src/fyn.ts): the municipalities are cut from one
 * topology, so neighbours share their border point for point (owner bug: separately
 * simplified borders left holes and tears in the island).
 */
const file = (name: string) => fileURLToPath(new URL(`../content/shared/${name}`, import.meta.url));
type Position = [number, number];
const fyn = JSON.parse(readFileSync(file('fyn.geojson'), 'utf8')) as {
  features: { properties: { id: string }; geometry: { coordinates: Position[][][] } }[];
};
const lines = JSON.parse(readFileSync(file('fyn-borders.geojson'), 'utf8')) as {
  features: { properties: { kind: string }; geometry: { coordinates: Position[][] } }[];
};
const key = (p: Position) => `${p[0]},${p[1]}`;
/** Which municipalities have each point on their outline. */
const owners = new Map<string, Set<string>>();
for (const f of fyn.features)
  for (const poly of f.geometry.coordinates)
    for (const ring of poly)
      for (const p of ring) {
        const set = owners.get(key(p)) ?? new Set<string>();
        set.add(f.properties.id);
        owners.set(key(p), set);
      }

describe('Fyn map', () => {
  it('has every municipality once', () => {
    expect(fyn.features.map((f) => f.properties.id).sort()).toEqual([...MUNICIPALITIES].sort());
  });

  it('every point of a border between municipalities lies on both of them (no gaps)', () => {
    const border = lines.features.find((f) => f.properties.kind === 'border')!;
    const points = border.geometry.coordinates.flat();
    expect(points.length).toBeGreaterThan(100);
    const lonely = points.filter((p) => (owners.get(key(p))?.size ?? 0) < 2);
    expect(lonely).toEqual([]);
  });

  it('every point of the coast lies on a municipality', () => {
    const coast = lines.features.find((f) => f.properties.kind === 'coast')!;
    const stray = coast.geometry.coordinates.flat().filter((p) => !owners.has(key(p)));
    expect(stray).toEqual([]);
  });

  it('stays small enough for the app bundle', () => {
    expect(statSync(file('fyn.geojson')).size).toBeLessThan(300_000);
    expect(statSync(file('fyn-borders.geojson')).size).toBeLessThan(300_000);
  });
});
