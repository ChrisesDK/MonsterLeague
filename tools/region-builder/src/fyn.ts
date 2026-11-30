/**
 * The Fyn map's municipalities (owner request: the borders were jagged and did not meet,
 * leaving holes in the island). Fetches the ten Fyn municipalities (OSM
 * boundary=administrative, admin_level=7) in one Overpass query and writes
 * packages/data/content/shared/fyn.geojson.
 *
 * The borders are simplified as a topology: every stretch of border is one arc, shared by the
 * two municipalities on either side, so it is simplified and smoothed once and both sides
 * use the very same points (no gaps, no overlaps). Each arc is simplified to about
 * `TOLERANCE_M` (Douglas–Peucker in metres) and then rounded with two rounds of Chaikin
 * corner cutting; the points where three borders meet stay where they are.
 *
 *   pnpm --filter @oml/region-builder fyn [--refresh]
 *
 * The region builder reads this file too (coast.ts: land in no other municipality), so a
 * region rebuild after this uses the new borders.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { area, kinks } from '@turf/turf';
import type { Feature, FeatureCollection, MultiPolygon, Polygon, Position } from 'geojson';
import osmtogeojson from 'osmtogeojson';
import { topology } from 'topojson-server';
import { feature, mesh } from 'topojson-client';
import type { GeometryCollection, Topology } from 'topojson-specification';
import { MUNICIPALITIES, type MunicipalityId } from '@oml/data';
import { fetchOverpass } from './overpass';

/** OSM names of the municipalities. */
const OSM_NAME: Record<MunicipalityId, string> = {
  odense: 'Odense Kommune',
  middelfart: 'Middelfart Kommune',
  nordfyns: 'Nordfyns Kommune',
  kerteminde: 'Kerteminde Kommune',
  assens: 'Assens Kommune',
  nyborg: 'Nyborg Kommune',
  faaborg_midtfyn: 'Faaborg-Midtfyn Kommune',
  svendborg: 'Svendborg Kommune',
  aeroe: 'Ærø Kommune',
  langeland: 'Langeland Kommune',
};
/** How far a simplified border may stray from the real one. */
export const TOLERANCE_M = 60;
/** Islands and holes smaller than this are left out (a few pixels at the closest zoom). */
export const MIN_PART_M2 = 150_000;
const SMOOTHING_ROUNDS = 1;

const LAT0 = 55.3;
const KX = 111_320 * Math.cos((LAT0 * Math.PI) / 180);
const KY = 110_540;
type XY = [number, number];
const toXY = ([lng, lat]: Position): XY => [lng! * KX, lat! * KY];
const toLngLat = ([x, y]: XY): Position => [
  Math.round((x / KX) * 1e5) / 1e5,
  Math.round((y / KY) * 1e5) / 1e5,
];

function segDist(p: XY, a: XY, b: XY): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t =
    len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}

/** Douglas–Peucker; keeps both ends and every pinned vertex. */
export function simplifyLine(pts: XY[], tol: number, pinned?: (p: XY) => boolean): XY[] {
  if (pinned) {
    const cuts = [0];
    for (let k = 1; k < pts.length - 1; k++) if (pinned(pts[k]!)) cuts.push(k);
    cuts.push(pts.length - 1);
    if (cuts.length > 2) {
      const out: XY[] = [pts[0]!];
      for (let c = 1; c < cuts.length; c++)
        out.push(...simplifyLine(pts.slice(cuts[c - 1], cuts[c]! + 1), tol).slice(1));
      return out;
    }
  }
  if (pts.length <= 2) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop()!;
    let best = -1;
    let bestD = tol;
    for (let k = i + 1; k < j; k++) {
      const d = segDist(pts[k]!, pts[i]!, pts[j]!);
      if (d > bestD) {
        bestD = d;
        best = k;
      }
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push([i, best], [best, j]);
    }
  }
  return pts.filter((_, k) => keep[k]);
}

/** A closed loop: split at the point farthest from the start so both ends stay put. */
function simplifyLoop(pts: XY[], tol: number, pinned?: (p: XY) => boolean): XY[] {
  let far = 1;
  let farD = -1;
  for (let k = 1; k < pts.length - 1; k++) {
    const d = Math.hypot(pts[k]![0] - pts[0]![0], pts[k]![1] - pts[0]![1]);
    if (d > farD) {
      farD = d;
      far = k;
    }
  }
  const a = simplifyLine(pts.slice(0, far + 1), tol, pinned);
  const b = simplifyLine(pts.slice(far), tol, pinned);
  return [...a, ...b.slice(1)];
}

/** Chaikin corner cutting; an open line keeps its ends, a loop is smoothed all round. */
export function chaikin(pts: XY[], loop: boolean): XY[] {
  const n = loop ? pts.length - 1 : pts.length;
  if (n < 3) return pts.slice();
  const out: XY[] = loop ? [] : [pts[0]!];
  const segs = loop ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    const q: XY = [0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]];
    const r: XY = [0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]];
    // an open line's first and last cuts would sit next to its fixed ends: keep the ends sharp
    if (!(!loop && i === 0)) out.push(q);
    if (!(!loop && i === segs - 1)) out.push(r);
  }
  if (loop) out.push(out[0]!);
  else out.push(pts[n - 1]!);
  return out;
}

const cacheDir = fileURLToPath(new URL('../cache', import.meta.url));
const query = `[out:json][timeout:240];
(
${Object.values(OSM_NAME)
  .map((n) => `  relation["boundary"="administrative"]["admin_level"="7"]["name"="${n}"];`)
  .join('\n')}
);
out body;
>;
out skel qt;`;
const osm = await fetchOverpass(query, cacheDir, process.argv.includes('--refresh'));
const geo = osmtogeojson(osm as never) as FeatureCollection;

const ringArea = (ring: Position[]) => area({ type: 'Polygon', coordinates: [ring] } as Polygon);
const input: Feature<MultiPolygon, { id: string }>[] = MUNICIPALITIES.map((id) => {
  const f = geo.features.find((g) => {
    const p = g.properties as { tags?: { name?: string }; name?: string } | null;
    return (
      (p?.tags?.name ?? p?.name) === OSM_NAME[id] &&
      (g.geometry?.type === 'Polygon' || g.geometry?.type === 'MultiPolygon')
    );
  }) as Feature<Polygon | MultiPolygon> | undefined;
  if (!f) throw new Error(`No boundary polygon for ${OSM_NAME[id]}`);
  const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
  const kept = polys
    .filter((p) => ringArea(p[0]!) >= MIN_PART_M2)
    .map((p) => [p[0]!, ...p.slice(1).filter((h) => ringArea(h) >= MIN_PART_M2)]);
  return {
    type: 'Feature',
    properties: { id },
    geometry: { type: 'MultiPolygon', coordinates: kept },
  };
});
const before = input.reduce(
  (n, f) => n + f.geometry.coordinates.flat().reduce((m, r) => m + r.length, 0),
  0,
);

// One topology: shared borders become one arc each.
const collection: FeatureCollection<MultiPolygon, { id: string }> = {
  type: 'FeatureCollection',
  features: input,
};
const topo = topology({ fyn: collection }) as Topology;
const original = topo.arcs;
const key = (p: Position) => `${p[0]},${p[1]}`;
/** How often each arc end is used as an end (a loop's own start counts twice). */
const ends = new Map<string, number>();
for (const arc of original) {
  for (const p of [arc[0]!, arc[arc.length - 1]!]) ends.set(key(p), (ends.get(key(p)) ?? 0) + 1);
}
/** Where a simplified border crossed itself: the original points within this stay. */
const PIN_RADIUS_M = 300;
const pins: XY[] = [];
const pinned = (p: XY) => pins.some((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < PIN_RADIUS_M);
function shapeArc(arc: Position[], tol: number): Position[] {
  const pts = arc.map(toXY);
  const closed = key(arc[0]!) === key(arc[arc.length - 1]!);
  // a loop that meets no other border (an island) is smoothed all round
  const free = closed && ends.get(key(arc[0]!)) === 2;
  let line = closed ? simplifyLoop(pts, tol, pinned) : simplifyLine(pts, tol, pinned);
  for (let i = 0; i < SMOOTHING_ROUNDS; i++) line = chaikin(line, free);
  const out = line.map(toLngLat);
  return out.filter((p, i) => i === 0 || key(p) !== key(out[i - 1]!));
}

function build(): { features: Feature<MultiPolygon, { id: string }>[]; crossings: Position[] } {
  const result = feature(
    topo,
    topo.objects.fyn as GeometryCollection,
  ) as unknown as FeatureCollection<Polygon | MultiPolygon, { id: string }>;
  const crossings: Position[] = [];
  const features = result.features.map((f) => {
    const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
    const kept = polys
      .filter((p) => p[0]!.length >= 4 && ringArea(p[0]!) >= MIN_PART_M2)
      .map((p) => [
        p[0]!,
        ...p.slice(1).filter((h) => h.length >= 4 && ringArea(h) >= MIN_PART_M2),
      ]);
    for (const p of kept)
      for (const k of kinks({ type: 'Polygon', coordinates: p } as Polygon).features)
        crossings.push(k.geometry.coordinates);
    return {
      type: 'Feature' as const,
      properties: { id: f.properties.id },
      geometry: { type: 'MultiPolygon' as const, coordinates: kept },
    };
  });
  return { features, crossings };
}

// Simplify every arc; where a narrow spit or inlet folds over itself, the original points
// around the crossing are kept, until nothing crosses.
topo.arcs = original.map((arc) => shapeArc(arc, TOLERANCE_M));
let built = build();
for (let round = 0; round < 8 && built.crossings.length; round++) {
  const near = new Set<number>();
  for (const c of built.crossings) {
    const p = toXY(c);
    pins.push(p);
    topo.arcs.forEach((arc, i) => {
      for (let k = 1; k < arc.length; k++)
        if (segDist(p, toXY(arc[k - 1]!), toXY(arc[k]!)) < 2) return void near.add(i);
    });
  }
  for (const i of near) topo.arcs[i] = shapeArc(original[i]!, TOLERANCE_M);
  built = build();
}
const { features } = built;
if (built.crossings.length)
  console.warn(
    `${built.crossings.length} self-crossing(s) left: ${JSON.stringify(built.crossings)}`,
  );
const after = features.reduce(
  (n, f) => n + f.geometry.coordinates.flat().reduce((m, r) => m + r.length, 0),
  0,
);
const file = fileURLToPath(
  new URL('../../../packages/data/content/shared/fyn.geojson', import.meta.url),
);
writeFileSync(
  file,
  JSON.stringify({
    type: 'FeatureCollection',
    note: `Municipality borders from OpenStreetMap (© OpenStreetMap contributors, ODbL), simplified as a topology to ${TOLERANCE_M} m and smoothed (tools/region-builder/src/fyn.ts).`,
    features,
  }),
);
console.log(`Wrote ${file}: ${features.length} municipalities, ${before} → ${after} points`);

// The lines for the map, each drawn once (owner: a shared border drawn by both sides showed
// two dash patterns on top of each other): borders between municipalities and the coast.
const fynObject = topo.objects.fyn as GeometryCollection;
const coastLines = mesh(topo, fynObject, (a, b) => a === b).coordinates.filter((line) => {
  const closed = key(line[0]!) === key(line[line.length - 1]!);
  // a tiny islet's coast whose land was left out above
  return !closed || (line.length >= 4 && ringArea(line) >= MIN_PART_M2);
});
const innerLines = mesh(topo, fynObject, (a, b) => a !== b).coordinates;
const bordersFile = fileURLToPath(
  new URL('../../../packages/data/content/shared/fyn-borders.geojson', import.meta.url),
);
writeFileSync(
  bordersFile,
  JSON.stringify({
    type: 'FeatureCollection',
    note: 'The lines of fyn.geojson, each once: municipality borders and the coast (tools/region-builder/src/fyn.ts).',
    features: [
      {
        type: 'Feature',
        properties: { kind: 'border' },
        geometry: { type: 'MultiLineString', coordinates: innerLines },
      },
      {
        type: 'Feature',
        properties: { kind: 'coast' },
        geometry: { type: 'MultiLineString', coordinates: coastLines },
      },
    ],
  }),
);
console.log(
  `Wrote ${bordersFile}: ${innerLines.length} border line(s), ${coastLines.length} coast line(s)`,
);
