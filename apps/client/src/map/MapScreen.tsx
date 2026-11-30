import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useBackHandler } from '../ui/backStack';
import maplibregl, { type GeoJSONSource, type Map as MlMap, type Marker } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { badgeUrl, hintMarkerUrl, markerUrl, spriteUrl, stampUrl } from '@oml/art';
import { MAP_FRAMES, PLAYABLE_MUNICIPALITIES, regions, type Poi, type RegionId } from '@oml/data';
import type { BattleState, TurnResult } from '@oml/engine';
import {
  bearingDeg,
  collectChoices,
  finishBattle,
  healTeam,
  isZoneOpen,
  journal as buildJournal,
  nearestPoi,
  noteDistrict,
  noteRoutesWithFinds,
  routeBonusSpawns,
  type RouteFind,
  noteWildWalk,
  arriveInZone,
  placeTutorial,
  recoversAt,
  restockReadyAt,
  spawnLevel,
  spawnStatus,
  startTrainerBattle,
  startTutorialBattle,
  startWildBattle,
  teamFainted,
  trainerStatus,
  tutorialDex,
  visitRestStop,
  TUTORIAL_LEVEL,
  tutorialSpecies,
  type BattleOutcome,
  type LatLng,
  type SaveGame,
  challengeTier,
  MAX_TIER,
} from '@oml/game';
import {
  pauseTimer,
  readTimer,
  resumeTimer,
  startTimer,
  type ActiveTimer,
  type Gate3Event,
} from '@oml/playtest';
import type { Region } from '@oml/spawn';
import { cellToLatLng, latLngToCell } from 'h3-js';
import { BattleScreen } from '../BattleScreen';
import type { Translate } from '../i18n';
import { districtAt, levelBands, loadRegion, zoneAt } from '../game/region';
import { regionAt } from './regionGeo';
import { formatM, goalTitle } from '../game/goalText';
import { Button, Modal } from '../ui/components';
import { buzz } from '../ui/feedback';
import { Icon } from '../ui/icons';
import { TypeEmblem } from '../ui/typeEmblems';
import {
  BATTLE_RADIUS_M,
  MAX_ACCURACY_M,
  glideStep,
  markerInView,
  playableFix,
  SHOW_RADIUS_M,
  distanceM,
  speedKmh,
  steadyTarget,
  tooFast,
  type Fix,
} from './geo';
import {
  addBuildings3d,
  fogRadii,
  buildingsRadius,
  BUILDINGS_RECENTRE_M,
  setBuildingsRange,
  setFogPalette,
  setBuildings3d,
  addWorldLayers,
  applyPatternPalette,
  setLockedZones,
  setRouteProgress,
  setWild,
} from './layers';
import { GpsLocation, type LocationSource, type SimLocation } from './location';
import { SimPanel } from './SimPanel';
import type { ApiSpawn } from './spawnApi';
import { applyPalette, NIGHT, paperStyle, PAPER } from './style';
import { markerElement, PLAYER_SVG, STAR_SVG, START, addAttribution, regionStart } from './markers';
import { addSkyWall } from './skyWall';
import { ringPath, scanPhase, scanRing } from './scanRing';
import { ensureTiles, resetTiles } from './tiles';
import { LoadingScreen } from './LoadingScreen';
import { TownMap } from './TownMap';
import { useSpawns } from './useSpawns';
import {
  attachOrbit,
  fingersDown,
  horizonForReach,
  lookAheadPadding,
  metresPerPx,
  ORBIT,
  pitchForZoom,
} from './orbit';

const poisCache = new Map<RegionId, Poi[]>();
/** The POIs of a region (P27: the map shows only the campaign's own region). */
function regionPois(region: RegionId): Poi[] {
  let list = poisCache.get(region);
  if (!list) poisCache.set(region, (list = Object.values(regions[region].pois)));
  return list;
}
/** POI radius circles appear when the player is this much outside the radius, or closer. */
const RADIUS_SHOW_M = 60;
/** GPS slack for POIs: a stamp works up to this far outside its radius (phone fixes wander). */
const POI_SLACK_M = 15;
/** Creatures further than this are drawn faint (GDD v1.9: visible to 200 m, faint beyond 100 m). */
const FAINT_M = 100;
/** Distance steps shorter than this are noise (GPS jitter); they are added up later. */
const MIN_STEP_M = 5;
/** The tutorial creature is placed again when the player is further away than this. */
const TUTORIAL_REPLACE_M = 600;
/** GDD v1.9 camera: always on the player, tilted 50–68° by zoom, zoom about street level. */
export const CAMERA = ORBIT;
/** Room for the heads-up display, so the player stays in the clear middle of the screen. */
/** The ground is drawn this far past the fog wall (so the wall, not the map's edge, ends it). */
const REACH_PAST_FOG_M = 50;

interface Props {
  t: Translate;
  /** Dev tools: GPS simulator instead of real GPS (dev builds and #/dev/map). */
  devTools: boolean;
  save: SaveGame;
  update: (fn: (s: SaveGame) => SaveGame) => void;
  onMenu: () => void;
  /** Opens the market screen for a market POI (D165). */
  onMarket?: (poiId: string) => void;
  onJournal: () => void;
  /** The player's last position, for the menu's Goals (kept in memory only, never saved). */
  onPosition?: (p: LatLng | null) => void;
  onBadge: (arena: number) => void;
  night: boolean;
  /** Gate 3 session counters (only called while a test session runs). */
  onGate3?: (e: Gate3Event) => void;
  /** Dev tools: the GPS simulator (owned by the game so it survives menu visits). */
  sim?: SimLocation | null;
  /** Dev only: extra spawns injected by tests. */
  devSpawns?: ApiSpawn[];
  /**
   * P27: the player walks in another playable region than the campaign's (the game switches
   * campaigns). Called on fixes inside that region; the game decides when it can switch.
   */
  onRegion?: (region: RegionId) => void;
  /** Regions that can be played (default: the playable municipalities). */
  playable?: readonly RegionId[];
}

export { START };
/** Never keep the player waiting longer than this (GPS or tiles slow): show the map. */
export const LOADING_MAX_MS = 20_000;

function appBase(): string {
  return new URL(import.meta.env.BASE_URL, window.location.href).href;
}

function circle(center: LatLng, radiusM: number): GeoJSON.Feature<GeoJSON.Polygon> {
  const pts: [number, number][] = [];
  for (let i = 0; i <= 48; i++) {
    const a = (i / 48) * 2 * Math.PI;
    pts.push([
      center.lng + (radiusM * Math.sin(a)) / (111_320 * Math.cos((center.lat * Math.PI) / 180)),
      center.lat + (radiusM * Math.cos(a)) / 110_540,
    ]);
  }
  return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [pts] } };
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

type ResultCard =
  | {
      kind: 'trainer';
      trainerId: string;
      won: boolean;
      reward: BattleOutcome['reward'];
      coins: number;
      /** An arena's junior was beaten: the leader is next (owner: it read like the arena win). */
      leaderNext: boolean;
    }
  | { kind: 'text'; text: string }
  /** A rest stop's visit (owner: the place card could vanish with the GPS before it was read). */
  | { kind: 'rest'; poiId: string; text: string };

function poiDone(p: Poi, save: SaveGame): boolean {
  if (p.kind === 'trainer') return save.defeatedTrainers.includes(p.trainer);
  if (p.kind === 'arena') return save.badges.includes(p.arena);
  return false;
}

/** Spawn-marker classes that follow the creature's state (see the marker effect). */
const STATE_CLASSES = ['hint', 'too-wild', 'tutorial', 'out-of-range', 'in-range', 'selected'];

interface Seen {
  s: ApiSpawn;
  d: number;
  st: ReturnType<typeof spawnStatus> | 'tutorial';
  level: number;
}

/** How long fast travel lasts before the "too fast" modal shows (a GPS jump is shorter). */
const FAST_MODAL_DELAY_MS = 15_000;
/** Walking this long in a row ends a journey: the next fast ride shows the modal again. */
const JOURNEY_END_MS = 10 * 60_000;

/** What a leader's team is for this player, by the badges held (P28, owner). */
function tierLine(badges: readonly number[], t: Translate): string {
  const n = challengeTier(badges);
  const key =
    n === 0
      ? 'arena.tier.none'
      : n === 1
        ? 'arena.tier.one'
        : n >= MAX_TIER
          ? 'arena.tier.max'
          : 'arena.tier.some';
  return t(key, { n });
}

/** Back after this long in the background: tile caches start over (see the effect). */
const BACKGROUND_RESET_MS = 15_000;

export function MapScreen({
  t,
  devTools,
  save,
  update,
  onMenu,
  onMarket,
  onJournal,
  onPosition,
  onBadge,
  night,
  onGate3,
  sim = null,
  devSpawns,
  onRegion,
  playable = PLAYABLE_MUNICIPALITIES as readonly RegionId[],
}: Props) {
  const [fixes, setFixes] = useState<Fix[]>([]);
  /** The newest accurate fix (kept through short GPS dips, see playableFix). */
  const [lastGood, setLastGood] = useState<Fix | null>(null);
  const [gpsError, setGpsError] = useState<string | null>(null);
  const [fast, setFast] = useState(false);
  /**
   * Owner: the "too fast" banner covered the view for a whole tram ride. Now a modal says it
   * once per journey (after 15 s of fast travel, so a GPS jump doesn't); after OK it stays
   * away until the player has walked for 10 minutes in a row (a tram stop or a red light
   * doesn't bring it back). Meanwhile a small icon says that play is paused. Memory only.
   */
  const [fastModal, setFastModal] = useState(false);
  const fastSeen = useRef(false);
  useEffect(() => {
    if (fast) {
      if (fastSeen.current) return;
      const id = setTimeout(() => setFastModal(true), FAST_MODAL_DELAY_MS);
      return () => clearTimeout(id);
    }
    setFastModal(false);
    const id = setTimeout(() => (fastSeen.current = false), JOURNEY_END_MS);
    return () => clearTimeout(id);
  }, [fast]);
  const closeFastModal = () => {
    fastSeen.current = true;
    setFastModal(false);
  };
  const [toast, setToast] = useState<string | null>(null);
  const [inBattle, setInBattle] = useState(false);
  const [region, setRegion] = useState<Region | null>(null);
  const [tutorialSpot, setTutorialSpot] = useState<LatLng | null>(null);
  const [result, setResult] = useState<ResultCard | null>(null);
  /**
   * The trainer or arena whose pop-up is open (owner: a tap shows who waits there first; a
   * button starts the battle, so the team can be sorted before).
   */
  const [poiOpen, setPoiOpen] = useState<string | null>(null);
  useBackHandler(poiOpen !== null, () => setPoiOpen(null));
  const [mapReady, setMapReady] = useState(false);
  const [bearing, setBearing] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [townMap, setTownMap] = useState(false);
  // the back gesture closes the Town Map (owner: back to the game view, no question)
  useBackHandler(townMap, () => setTownMap(false));
  /** The Journal card and the Nearby strip are opened on demand (owner feedback). */
  const [goalOpen, setGoalOpen] = useState(false);
  const [nearbyOpen, setNearbyOpen] = useState(false);
  /** The map went idle (tiles and 3D buildings in place) after the player was placed. */
  const [townBuilt, setTownBuilt] = useState(false);
  /**
   * The loading screen covers every build of the map (owner: also when the map game is
   * opened from the battle test, after a badge ceremony and after battles), until the
   * position is found and the town is built.
   */
  const [loading, setLoading] = useState(true);
  const [loadingTimedOut, setLoadingTimedOut] = useState(false);
  const mapRef = useRef<MlMap | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const markers = useRef(new Map<string, Marker>());
  const poiMarkers = useRef(new Map<string, { marker: Marker; img: HTMLImageElement }>());
  const player = useRef<{ figure: Marker } | null>(null);
  /** The scan circle's path (see scanRing.ts). */
  const scanRef = useRef<SVGPathElement | null>(null);
  /** Whether the scan should run (not while loading or in a battle, not with reduce motion). */
  const scanOn = useRef(false);
  /** The 40 m ring's outline, above the 3D buildings. */
  const rangeRef = useRef<SVGPathElement | null>(null);
  /** Where the player figure is drawn (glides towards `fixTarget`). */
  const drawnAt = useRef<LatLng | null>(null);
  const fixTarget = useRef<LatLng | null>(null);
  const targetMarker = useRef<Marker | null>(null);
  const announced = useRef(new Set<string>());
  const seenForGate3 = useRef(new Set<string>());
  const timer = useRef<ActiveTimer | null>(null);
  const distAnchor = useRef<Fix | null>(null);
  const journalAnchor = useRef<Fix | null>(null);
  const wildPending = useRef(0);
  const [useSim, setUseSim] = useState(devTools && !!sim);
  const teleportMode = useRef(false);
  const saveRef = useRef(save);
  saveRef.current = save;
  const palette = night ? NIGHT : PAPER;
  const paletteRef = useRef(palette);
  paletteRef.current = palette;

  useEffect(() => {
    let alive = true;
    loadRegion(saveRef.current.region)
      .then((r) => alive && setRegion(r))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  // Location stream (real GPS or simulator). Kept running during battles for distance.
  useEffect(() => {
    const source: LocationSource = useSim && sim ? sim : new GpsLocation();
    return source.subscribe((e) => {
      if ('error' in e) return setGpsError(e.error);
      setGpsError(null);
      setFixes((prev) => [...prev.slice(-9), e.fix]);
      if (e.fix.accuracy <= MAX_ACCURACY_M) setLastGood(e.fix);
    });
  }, [useSim, sim]);

  const last = fixes[fixes.length - 1] ?? null;
  const goodFix = playableFix(last, lastGood, Date.now());
  const goodFixes = useMemo(() => fixes.filter((f) => f.accuracy <= MAX_ACCURACY_M), [fixes]);
  const kmh = speedKmh(goodFixes);
  useEffect(() => setFast((prev) => tooFast(prev, kmh)), [kmh]);

  // Gate 3: distance walked, summed on the phone (only the metres leave this function).
  useEffect(() => {
    if (!onGate3 || !goodFix) return;
    const a = distAnchor.current;
    if (!a) {
      distAnchor.current = goodFix;
      return;
    }
    const d = distanceM(a, goodFix);
    if (d < MIN_STEP_M) return;
    const hours = Math.max(1, goodFix.time - a.time) / 3_600_000;
    if (d / 1000 / hours <= 25) onGate3({ type: 'distance', metres: d });
    distAnchor.current = goodFix;
  }, [goodFix, onGate3]);

  const posLat = goodFix?.lat;
  const posLng = goodFix?.lng;
  const position = useMemo(
    () => (posLat !== undefined && posLng !== undefined ? { lat: posLat, lng: posLng } : null),
    [posLat, posLng],
  );
  const service = useSpawns(position, save.region);
  useEffect(() => onPosition?.(position), [position, onPosition]);

  // P27: the campaign follows the region the player walks in.
  useEffect(() => {
    if (!position || !onRegion) return;
    const r = regionAt(position, playable);
    if (r && r !== saveRef.current.region) onRegion(r);
  }, [position, onRegion, playable]);
  const { status, versionDrift } = service;
  // P28: the player's own extra creatures on the routes they finished (made on the phone).
  // Worked out again when the player moves to another ~100 m H3 cell, not on every fix.
  const nearCell = position ? latLngToCell(position.lat, position.lng, 9) : null;
  const routesWalked = save.journal.routes;
  const bonus = useMemo(() => {
    if (!region || !nearCell || !regions[saveRef.current.region].open) return [];
    const [lat, lng] = cellToLatLng(nearCell);
    return routeBonusSpawns(
      { ...saveRef.current, journal: { ...saveRef.current.journal, routes: routesWalked } },
      region,
      service.window,
      { lat, lng },
    );
  }, [region, nearCell, routesWalked, service.window]);
  const spawns = useMemo(
    () => [...service.spawns, ...bonus, ...(devSpawns ?? [])],
    [service.spawns, bonus, devSpawns],
  );

  // ---- Journal progress (districts reached, route checkpoints, wild metres) --------------
  // Districts and checkpoints are noted on every fix (no change → nothing is saved); wild
  // metres only count real steps of 5 m or more at walking speed.
  useEffect(() => {
    if (!goodFix || fast || save.onboarding !== 'done') return;
    const district = districtAt(region, goodFix);
    const a = journalAnchor.current;
    if (!a) journalAnchor.current = goodFix;
    else {
      const d = distanceM(a, goodFix);
      if (d >= MIN_STEP_M) {
        const hours = Math.max(1, goodFix.time - a.time) / 3_600_000;
        const cell = region?.cells.get(latLngToCell(goodFix.lat, goodFix.lng, 10));
        if (cell?.wild && d / 1000 / hours <= 25) wildPending.current += d;
        journalAnchor.current = goodFix;
      }
    }
    const wild = wildPending.current >= 20 && district !== null ? wildPending.current : 0;
    if (wild > 0) wildPending.current = 0;
    const zone = zoneAt(region, goodFix);
    const cur = saveRef.current;
    const curDex = regions[cur.region];
    if (zone && !curDex.open && curDex.zones[zone]?.opensOnArrival && !cur.zones.includes(zone))
      setToast(t('map.islandOpen', { zone: t(`zone.${zone}.name`) }));
    let finds: RouteFind[] = [];
    update((s) => {
      const routes = noteRoutesWithFinds(noteDistrict(s, district), goodFix);
      finds = routes.finds;
      let next = arriveInZone(routes.save, zone);
      if (wild > 0 && district !== null) next = noteWildWalk(next, district, wild);
      return next;
    });
    // P28: what walking a route turned up (coins and items are already in the bag).
    if (finds.length > 0) {
      const route = regions[cur.region].routes[finds[0]!.routeId];
      const coins = finds.reduce((a, f) => a + f.coins, 0);
      const items = finds.flatMap((f) => (f.itemId ? [t(`item.${f.itemId}.name`)] : []));
      setToast(
        t('map.routeFind', {
          n: route?.number ?? '',
          what: [...(coins > 0 ? [t('map.routeFindCoins', { coins })] : []), ...items].join(', '),
        }),
      );
      buzz('zone');
    }
  }, [goodFix, fast, region, save.onboarding, update, t]);

  const visible = useMemo<Seen[]>(() => {
    if (!position || fast) return [];
    return spawns
      .map((s) => ({
        s,
        d: distanceM(position, s),
        st: spawnStatus(save, { ...s, zone: zoneAt(region, s) ?? '' }),
        level: spawnLevel(s, save.badges, levelBands(save.region), regions[save.region].open),
      }))
      .filter(({ d, st }) => d <= SHOW_RADIUS_M && st !== 'used')
      .sort((a, b) => a.d - b.d);
  }, [spawns, position, fast, save, region]);

  // ---- tutorial creature (personal, not a shared spawn; position kept in memory only) ----
  const tutorialActive = save.onboarding === 'tutorial' && !save.battle;
  useEffect(() => {
    if (!tutorialActive) {
      setTutorialSpot(null);
      return;
    }
    if (!position || !region) return;
    // Place it once; again only if the player ended up far away (e.g. a poor first fix).
    if (tutorialSpot && distanceM(position, tutorialSpot) <= TUTORIAL_REPLACE_M) return;
    setTutorialSpot(placeTutorial(position, region, Math.random));
  }, [tutorialActive, tutorialSpot, position, region]);

  // ---- coming back to the app (owner bug: blank maps after the background) ---------------
  // After a while in the background the tile caches start over and the basemap reloads; if
  // the phone took the map's WebGL context away meanwhile, the map is built again.
  const [mapEpoch, setMapEpoch] = useState(0);
  const glLost = useRef(false);
  useEffect(() => {
    let hiddenAt = 0;
    const onVis = () => {
      if (document.hidden) {
        hiddenAt = Date.now();
        return;
      }
      if (!hiddenAt || Date.now() - hiddenAt < BACKGROUND_RESET_MS) return;
      resetTiles();
      const map = mapRef.current;
      const gl = (map as unknown as { painter?: { context?: { gl?: WebGLRenderingContext } } })
        ?.painter?.context?.gl;
      if (glLost.current || gl?.isContextLost?.()) {
        glLost.current = false;
        setMapEpoch((n) => n + 1);
        return;
      }
      const src = map?.getSource('protomaps') as { url?: string; setUrl?: (u: string) => void };
      if (src?.url && src.setUrl) src.setUrl(src.url);
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  // ---- map setup ------------------------------------------------------------------------
  useEffect(() => {
    if (inBattle || !containerRef.current) return;
    // a new map: show the loading screen until it is built again
    setTownBuilt(false);
    setLoadingTimedOut(false);
    setLoading(true);
    ensureTiles();
    const base = appBase();
    const start = last ?? regionStart(saveRef.current.region);
    const [fw, fs, fe, fn] = MAP_FRAMES[saveRef.current.region]!;
    const map = new maplibregl.Map({
      container: containerRef.current,
      style: paperStyle(base, `${base}tiles/${saveRef.current.region}.pmtiles`, paletteRef.current),
      center: [start.lng, start.lat],
      zoom: CAMERA.zoom,
      minZoom: CAMERA.minZoom,
      maxZoom: CAMERA.maxZoom,
      pitch: pitchForZoom(CAMERA.zoom),
      minPitch: CAMERA.minPitch,
      maxPitch: CAMERA.maxPitch,
      // the tilt always follows the zoom (zoomed in = looking further ahead)
      // the tilt follows the zoom, and the camera never leaves the (shown) player
      transformCameraUpdate: ({ zoom }) => ({
        pitch: pitchForZoom(zoom),
        ...(drawnAt.current
          ? { center: new maplibregl.LngLat(drawnAt.current.lng, drawnAt.current.lat) }
          : {}),
      }),
      // the region's map frame (D172): the basemap has tiles there and nowhere else
      maxBounds: [
        [fw, fs],
        [fe, fn],
      ],
      attributionControl: false,
      pitchWithRotate: false,
      touchPitch: false,
    });
    map.setPadding(lookAheadPadding(CAMERA.zoom, map.getContainer().clientHeight));
    // Look-ahead: the player sits lower on the screen the further in you zoom. Set on the
    // transform during every camera update (before the markers follow it); setPadding would
    // stop a running pinch.
    const tr = map.transform;
    map.on('move', () => {
      tr.padding = lookAheadPadding(tr.zoom, tr.height);
    });
    // The ground is drawn to just past the fog wall at every tilt, and no further (see
    // horizonForReach): nothing beyond the wall is loaded or drawn.
    tr.getHorizon = () =>
      horizonForReach(
        tr.pitch,
        tr.cameraToCenterDistance,
        metresPerPx(tr.center.lat, tr.zoom),
        saveRef.current.settings.fogDistance + REACH_PAST_FOG_M,
        tr.centerOffset.y,
      );
    addAttribution(map, new maplibregl.AttributionControl({ compact: true }));
    map.on('load', () => {
      addWorldLayers(map, paletteRef.current, {
        region: saveRef.current.region,
        mode: 'play',
        districtName: (id) => t(`district.${id}.name`),
        zoneName: (id) => t(`zone.${id}.name`),
        routeName: (id) => t(`route.${id}.name`),
      });
      map.addSource('poi-radius', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addLayer({
        id: 'poi-radius-fill',
        type: 'fill',
        source: 'poi-radius',
        paint: { 'fill-color': ['get', 'colour'], 'fill-opacity': 0.12 },
      });
      map.addLayer({
        id: 'poi-radius-line',
        type: 'line',
        source: 'poi-radius',
        paint: { 'line-color': ['get', 'colour'], 'line-width': 2, 'line-dasharray': [2, 2] },
      });
      map.addSource('player', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      map.addLayer({
        // the battle range: creatures inside this ring can be battled
        id: 'player-range',
        type: 'fill',
        source: 'player',
        paint: { 'fill-color': paletteRef.current.accuracy, 'fill-opacity': 0.1 },
      });
      addBuildings3d(map, paletteRef.current, saveRef.current.settings.buildings3d);
      setFogPalette(map, paletteRef.current);
      // the sky wall: the edge of the world and the sky (with the stars at night); last, so
      // it sits above every layer (far labels are hidden behind it too)
      addSkyWall(
        map,
        () => fogRadii(saveRef.current.settings.fogDistance)[1],
        () => ({
          sky: paletteRef.current.sky,
          fog: paletteRef.current.fog,
          night: paletteRef.current === NIGHT,
        }),
      );
      map.getContainer().style.background = paletteRef.current.sky;
      setMapReady(true);
    });
    // Drag rotates around the player; pinch and wheel zoom on the player (no panning).
    const detachOrbit = attachOrbit(map);
    map.on('rotate', () => setBearing(map.getBearing()));
    map.on('idle', () => {
      if (drawnAt.current) setTownBuilt(true);
    });
    map.on('click', (e) => {
      if (teleportMode.current && sim) sim.teleport({ lat: e.lngLat.lat, lng: e.lngLat.lng });
    });
    mapRef.current = map;
    // the phone may take the WebGL context away while the app is in the background
    map.getCanvas().addEventListener('webglcontextlost', () => (glLost.current = true));
    map.getCanvas().addEventListener('webglcontextrestored', () => (glLost.current = false));
    // Dev tools only: automated checks can move the camera.
    if (devTools) (window as unknown as { __omlMap?: MlMap }).__omlMap = map;

    // POI stamps (drawn once; their image follows the beaten state).
    for (const poi of regionPois(saveRef.current.region)) {
      const img = document.createElement('img');
      img.alt = '';
      img.src = stampUrl(poi.kind, poiDone(poi, saveRef.current));
      // A button (owner: stamps must be pressable when you are near them).
      const el = markerElement('button', `poi-marker poi-${poi.kind}`, img);
      el.dataset.poiId = poi.id;
      el.dataset.lat = String(poi.lat);
      el.dataset.lng = String(poi.lng);
      el.dataset.testid = `poi-stamp-${poi.id}`;
      el.setAttribute('aria-label', t(`poi.${poi.id}.name`));
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        tapPoiRef.current(poi);
      });
      const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
        .setLngLat([poi.lng, poi.lat])
        .addTo(map);
      poiMarkers.current.set(poi.id, { marker, img });
    }

    // The scan inside the battle range: an SVG right after the canvas, so it lies above the
    // map and below every marker (they are appended to the same container later).
    const scanSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    scanSvg.setAttribute('class', 'scan-ring');
    scanSvg.setAttribute('aria-hidden', 'true');
    // owner: the 40 m ring's outline is drawn here too, so 3D buildings never hide it (as a
    // map layer it lay under them); its faint fill stays on the ground
    scanSvg.innerHTML =
      // owner: always the same 48 dashes, whatever the zoom (pathLength fixes the pattern to the
      // circle, so dashes grow and shrink with it instead of rolling in at one point)
      '<path class="range" fill="none" stroke-width="2" stroke-opacity="0.75" pathLength="96" stroke-dasharray="1.2 0.8" />' +
      '<path class="scan" fill="none" stroke-width="2.5" />';
    map.getCanvas().after(scanSvg);
    scanRef.current = scanSvg.querySelector('path.scan');
    rangeRef.current = scanSvg.querySelector('path.range');

    // The player: a standing figure (owner: no heading cone; the compass was often off).
    const figure = markerElement('div', 'player-marker', PLAYER_SVG);
    figure.dataset.testid = 'player-marker';
    player.current = {
      // sub-pixel positions: MapLibre otherwise rounds when we move the figure but not when
      // the camera moves, and the two alternated (a half-pixel tremble)
      figure: new maplibregl.Marker({
        element: figure,
        anchor: 'bottom',
        offset: [0, 6],
        subpixelPositioning: true,
      })
        .setLngLat([start.lng, start.lat])
        .addTo(map),
    };

    const markerMap = markers.current;
    const poiMap = poiMarkers.current;
    return () => {
      for (const m of markerMap.values()) m.remove();
      markerMap.clear();
      for (const { marker } of poiMap.values()) marker.remove();
      poiMap.clear();
      player.current = null;
      targetMarker.current = null;
      detachOrbit();
      map.remove();
      mapRef.current = null;
      delete (window as unknown as { __omlMap?: MlMap }).__omlMap;
      setMapReady(false);
    };
    // `last` and `t` are read once for the initial view and labels.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inBattle, sim, mapEpoch]);

  // The 3D buildings setting can change while the map is open.
  const buildings3d = save.settings.buildings3d;
  useEffect(() => {
    const map = mapRef.current;
    if (map && mapReady) setBuildings3d(map, buildings3d);
  }, [buildings3d, mapReady]);

  // Night style after sunset (GDD v1.9).
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    applyPalette(map, palette);
    applyPatternPalette(map, palette);
    setFogPalette(map, palette);
    // behind the map (never seen: the sky wall fills the screen above the horizon)
    map.getContainer().style.background = palette.sky;
    map.triggerRepaint(); // the sky wall reads the palette when it draws
  }, [palette, mapReady]);

  // Wild areas and locked districts.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    setWild(map, region);
  }, [region, mapReady]);
  // Locked zones (P22) and the walked parts of the routes (the progress bars).
  const zonesKey = save.zones.join(',');
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const open = { zones: zonesKey ? zonesKey.split(',') : [] };
    setLockedZones(
      map,
      Object.keys(regions[saveRef.current.region].zones).filter(
        (z) => !isZoneOpen(open, z, regions[saveRef.current.region]),
      ),
    );
  }, [zonesKey, mapReady]);
  const walked = save.journal.routes;
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    setRouteProgress(map, { journal: { ...saveRef.current.journal, routes: walked } });
  }, [walked, mapReady]);
  // A finished route opened a zone: say so (not for zones the save already had on load).
  const knownZones = useRef<string[] | null>(null);
  useEffect(() => {
    const known = knownZones.current;
    knownZones.current = save.zones;
    if (!known) return;
    const fresh = save.zones.filter((z) => !known.includes(z));
    if (fresh.length === 0) return;
    setToast(t('map.zoneOpened', { zone: fresh.map((z) => t(`zone.${z}.name`)).join(', ') }));
    buzz('zone');
  }, [save.zones, t]);

  // Stamp images follow beaten trainers / won arenas.
  useEffect(() => {
    for (const poi of regionPois(saveRef.current.region)) {
      const m = poiMarkers.current.get(poi.id);
      if (m) m.img.src = stampUrl(poi.kind, poiDone(poi, save));
    }
  }, [save, mapReady]);

  // The newest playable fix (during a short GPS dip: the last accurate one) and its accuracy.
  const playerAt = goodFix ?? last;
  useEffect(() => {
    if (!playerAt || !last) return;
    // a dead zone: GPS drift of a few metres while standing still doesn't move the figure
    fixTarget.current = steadyTarget(fixTarget.current, { lat: playerAt.lat, lng: playerAt.lng });
  }, [playerAt, last]);

  // POI radius circles near the player (per fix).
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady || !playerAt) return;
    const colours = {
      arena: '#c8553d',
      trainer: '#3d6fa8',
      restStop: '#4f9a63',
      market: '#d08a2e',
    };
    (map.getSource('poi-radius') as GeoJSONSource | undefined)?.setData({
      type: 'FeatureCollection',
      features: regionPois(saveRef.current.region)
        .filter((p) => distanceM(playerAt, p) <= p.radius + RADIUS_SHOW_M)
        .map((p) => ({
          ...circle(p, p.radius),
          properties: { colour: colours[p.kind], id: p.id },
        })),
    });
  }, [playerAt, mapReady]);

  // One frame loop moves the player: the figure glides towards the newest fix, and the
  // camera stays exactly on it. While a gesture or camera animation runs, the camera's
  // transformCameraUpdate pins the centre to the same position instead (jumpTo would cancel
  // the gesture).
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    let raf = 0;
    let prev = performance.now();
    let ringAt: LatLng | null = null;
    let buildingsAt: LatLng | null = null;
    let buildingsFog = -1;
    const frame = (now: number) => {
      // the map is removed (a battle opened) one render before this effect is cleaned up
      if (mapRef.current !== map) return;
      raf = requestAnimationFrame(frame);
      // capped so a long pause (tab in background) doesn't jump, but slow phones still keep pace
      const dt = Math.min(0.25, (now - prev) / 1000);
      prev = now;
      const goal = fixTarget.current;
      if (!goal) return;
      const before = drawnAt.current;
      // While a finger is on the map the camera can't follow with jumpTo (D139): it only
      // catches up on the next finger move, so a gliding figure and the camera took turns
      // being a step ahead (the figure shook while rotating). Hold the figure still until
      // the finger is lifted; it then glides on.
      const next = before && fingersDown(map) ? before : glideStep(before, goal, dt);
      drawnAt.current = next;
      const centre = map.getCenter();
      const offCentre =
        Math.abs(centre.lat - next.lat) > 1e-7 || Math.abs(centre.lng - next.lng) > 1e-7;
      if (next !== before) {
        player.current?.figure.setLngLat([next.lng, next.lat]);
      }
      // the scan: a circle growing from the player to the range ring, fading out
      const scan = scanRef.current;
      if (scan) {
        if (!scanOn.current) {
          if (scan.getAttribute('d')) scan.setAttribute('d', '');
        } else {
          const { radiusM, opacity } = scanRing(scanPhase(now), BATTLE_RADIUS_M);
          const ring = circle(next, Math.max(0.5, radiusM)).geometry.coordinates[0]!;
          scan.setAttribute('d', ringPath(ring.map(([lng, lat]) => map.project([lng!, lat!]))));
          scan.setAttribute('stroke', paletteRef.current.accuracy);
          scan.setAttribute('stroke-opacity', opacity.toFixed(3));
        }
      }
      // the range ring's outline, projected every frame (the camera turns and tilts)
      const range = rangeRef.current;
      if (range) {
        const ring = circle(next, BATTLE_RADIUS_M).geometry.coordinates[0]!;
        range.setAttribute('d', ringPath(ring.map(([lng, lat]) => map.project([lng!, lat!]))));
        range.setAttribute('stroke', paletteRef.current.accuracy);
      }
      // The battle range (40 m) around the player (owner: not the GPS accuracy). Only when
      // the ring really moves: re-sending it every frame kept the map from ever going idle
      // (endless re-rendering; the loading screen waited for idle).
      const ringMoved = !ringAt || distanceM(ringAt, next) > 0.5;
      const ringSettled = next === goal && ringAt !== goal;
      if (ringMoved || ringSettled) {
        ringAt = next;
        (map.getSource('player') as GeoJSONSource | undefined)?.setData({
          type: 'FeatureCollection',
          features: [circle(next, BATTLE_RADIUS_M)],
        });
      }
      // 3D buildings beyond the fog are unloaded; the filter only moves every 200 m walked
      // (never on zoom), since each change re-processes the map tiles
      const fogM = saveRef.current.settings.fogDistance;
      if (
        !buildingsAt ||
        distanceM(buildingsAt, next) > BUILDINGS_RECENTRE_M ||
        fogM !== buildingsFog
      ) {
        buildingsAt = next;
        buildingsFog = fogM;
        setBuildingsRange(map, next, buildingsRadius(fogM));
      }
      // never while a finger is down: jumpTo resets MapLibre's gestures (a starting pinch
      // was lost); once a gesture runs, transformCameraUpdate keeps the camera on the player
      if (offCentre && !map.isMoving() && !fingersDown(map))
        map.jumpTo({ center: [next.lng, next.lat] });
      cullMarkers(next);
    };
    // Hide icons that can't really be on screen (behind the camera, or very far away);
    // checked a few times a second, and only touched when their state changes.
    let lastCull = 0;
    const cullMarkers = (at: LatLng) => {
      const now = performance.now();
      if (now - lastCull < 150) return;
      lastCull = now;
      const box = map.getContainer();
      const bottom = map.unproject([box.clientWidth / 2, box.clientHeight]);
      const behindM = distanceM(at, { lat: bottom.lat, lng: bottom.lng });
      const bearing = map.getBearing();
      // icons stop at the fog's solid edge (they would float in the fog)
      const maxM = fogRadii(saveRef.current.settings.fogDistance)[1];
      const show = (el: HTMLElement, p: LatLng) => {
        const v = markerInView(at, bearing, behindM, p, maxM) ? '' : 'hidden';
        if (el.style.visibility !== v) el.style.visibility = v;
      };
      for (const [id, { marker }] of poiMarkers.current) {
        const poi = regions[saveRef.current.region].pois[id];
        if (poi) show(marker.getElement(), poi);
      }
      for (const m of markers.current.values()) {
        const ll = m.getLngLat();
        show(m.getElement(), { lat: ll.lat, lng: ll.lng });
      }
      const tm = targetMarker.current;
      if (tm) show(tm.getElement(), { lat: tm.getLngLat().lat, lng: tm.getLngLat().lng });
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [mapReady]);

  const resetNorth = () => {
    mapRef.current?.easeTo({ bearing: 0, duration: 400 });
  };

  // ---- battles ---------------------------------------------------------------------------
  const openBattle = useCallback(() => {
    timer.current = timer.current ? resumeTimer(timer.current, Date.now()) : startTimer(Date.now());
    setResult(null);
    setTownMap(false);
    setInBattle(true);
  }, []);

  useEffect(() => {
    const onVis = () => {
      if (!timer.current || !inBattle) return;
      timer.current = document.hidden
        ? pauseTimer(timer.current, Date.now())
        : resumeTimer(timer.current, Date.now());
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [inBattle]);

  const tapSpawn = useCallback(
    (spawn: ApiSpawn) => {
      if (!position) return;
      const s = saveRef.current;
      const name = t(`species.${spawn.speciesId}.name`);
      const zone = zoneAt(region, spawn) ?? '';
      const st = spawnStatus(s, { ...spawn, zone });
      setSelected(spawn.id);
      if (st === 'needsAbility') {
        setToast(t('map.hint', { ability: t(`fieldAbility.${spawn.requires}.name`) }));
        return;
      }
      if (st === 'tooWild') {
        setToast(t('map.tooWild', { name, zone: t(`zone.${zone}.name`) }));
        return;
      }
      if (st === 'teamFainted') return setToast(t('map.teamFainted'));
      if (st === 'used') return setToast(t('map.used'));
      if (st === 'noTeam') return;
      const d = distanceM(position, spawn);
      if (d > BATTLE_RADIUS_M) {
        setToast(t('map.walkCloser', { name, m: Math.round(d) }));
        return;
      }
      // GDD v1.7: the level is per player (own band for commons, district band for rares).
      const level = spawnLevel(spawn, s.badges, levelBands(s.region), regions[s.region].open);
      update((cur) =>
        startWildBattle(cur, { ...spawn, level }, Math.floor(Math.random() * 2 ** 31)),
      );
      onGate3?.({ type: 'spawnBattled' });
      openBattle();
    },
    [position, region, t, update, onGate3, openBattle],
  );
  const tapRef = useRef(tapSpawn);
  tapRef.current = tapSpawn;

  const tapTutorial = useCallback(() => {
    if (!position || !tutorialSpot) return;
    const d = distanceM(position, tutorialSpot);
    const name = t(`species.${tutorialSpecies(regions[saveRef.current.region])}.name`);
    setSelected('tutorial');
    if (d > BATTLE_RADIUS_M) {
      setToast(t('map.walkCloser', { name, m: Math.round(d) }));
      return;
    }
    update((cur) => startTutorialBattle(cur, Math.floor(Math.random() * 2 ** 31)));
    openBattle();
  }, [position, tutorialSpot, t, update, openBattle]);
  const tutorialTapRef = useRef(tapTutorial);
  tutorialTapRef.current = tapTutorial;

  // Creatures shown on the map and in the Nearby strip (the tutorial creature included).
  const shown = useMemo<Seen[]>(() => {
    if (!tutorialSpot || !position) return visible;
    const tut: Seen = {
      s: {
        id: 'tutorial',
        speciesId: tutorialSpecies(regions[saveRef.current.region]),
        rarity: 'common',
        levelRoll: 0,
        district: 1,
        cellId: '',
        lat: tutorialSpot.lat,
        lng: tutorialSpot.lng,
        requires: null,
        window: 0,
        expiresAt: 0,
      },
      d: distanceM(position, tutorialSpot),
      st: 'tutorial',
      level: TUTORIAL_LEVEL,
    };
    return [tut, ...visible].sort((a, b) => a.d - b.d);
  }, [visible, tutorialSpot, position]);

  // Spawn markers (pooled by spawn id; classes update in place, nothing is rebuilt per frame).
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    const label = ({ s, st, level }: Seen) =>
      st === 'needsAbility'
        ? t('map.hintMarker')
        : st === 'tooWild'
          ? t('map.tooWildMarker', { name: t(`species.${s.speciesId}.name`) })
          : t('map.marker', { name: t(`species.${s.speciesId}.name`), level });
    const want = new Set(shown.map((v) => v.s.id));
    for (const [id, m] of markers.current) {
      if (!want.has(id)) {
        m.remove();
        markers.current.delete(id);
      }
    }
    for (const v of shown) {
      const { s, st, d } = v;
      const hidden = st === 'needsAbility';
      const cls =
        `spawn-marker${hidden ? ' hint' : ''}${st === 'tooWild' ? ' too-wild' : ''}` +
        `${st === 'tutorial' ? ' tutorial' : ''}${d > BATTLE_RADIUS_M ? ' out-of-range' : ''}` +
        `${d <= BATTLE_RADIUS_M && (st === 'ok' || st === 'tutorial') ? ' in-range' : ''}` +
        `${selected === s.id ? ' selected' : ''}`;
      let m = markers.current.get(s.id);
      if (!m) {
        const img = document.createElement('img');
        img.alt = '';
        const el = markerElement('button', cls, img);
        // the pop-in plays once, when the icon appears (owner: deselecting replayed it, so
        // the icon seemed to shrink to nothing and grow back)
        el.classList.add('entering');
        // Ends with the animation, or when another animation replaces it (selecting the icon
        // while it pops in cancels it, and it would replay on deselect), or after 1 s at most.
        const entered = () => el.classList.remove('entering');
        const body = el.querySelector('.marker-body')!;
        body.addEventListener('animationend', (ev) => {
          if ((ev as AnimationEvent).animationName === 'marker-in') entered();
        });
        body.addEventListener('animationcancel', entered);
        setTimeout(entered, 1000);
        el.dataset.spawnId = s.id;
        el.dataset.lat = String(s.lat);
        el.dataset.lng = String(s.lng);
        if (st === 'tutorial') el.dataset.testid = 'tutorial-marker';
        el.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (el.dataset.kind === 'tutorial') tutorialTapRef.current();
          else tapRef.current(s);
        });
        m = new maplibregl.Marker({ element: el, anchor: 'bottom' })
          .setLngLat([s.lng, s.lat])
          .addTo(map);
        markers.current.set(s.id, m);
      }
      const el = m.getElement();
      // Toggle only our own classes: MapLibre adds `maplibregl-marker…` classes to the same
      // element for its positioning, and replacing className would drop them (markers jump).
      const want = new Set(cls.split(' '));
      for (const c of STATE_CLASSES) el.classList.toggle(c, want.has(c));
      if (el.dataset.kind !== st) {
        el.dataset.kind = st;
        el.querySelector('img')!.src = hidden ? hintMarkerUrl() : markerUrl(s.speciesId);
      }
      const aria = label(v);
      if (el.getAttribute('aria-label') !== aria) el.setAttribute('aria-label', aria);
    }
  }, [shown, selected, t, mapReady]);

  // Encounter toast + vibration; Gate 3 "spawns seen" (battle-able ones within 100 m).
  useEffect(() => {
    for (const { s, d, st } of visible) {
      if (st === 'ok' && d <= FAINT_M && onGate3 && !seenForGate3.current.has(s.id)) {
        seenForGate3.current.add(s.id);
        onGate3({ type: 'spawnSeen' });
      }
    }
    for (const { s, d, st } of visible) {
      if (st !== 'ok' || d > BATTLE_RADIUS_M || announced.current.has(s.id)) continue;
      announced.current.add(s.id);
      // owner: a vibration instead of a message; the icon itself shows it's in range
      buzz('encounter');
      break;
    }
  }, [visible, t, onGate3]);

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 4500);
    return () => clearTimeout(id);
  }, [toast]);

  const onTurn = useCallback(
    (r: TurnResult) => {
      update((cur) =>
        cur.battle
          ? {
              ...cur,
              battle: { ...cur.battle, state: r.state },
              pending: collectChoices(r.events, cur.pending),
            }
          : cur,
      );
    },
    [update],
  );

  const exitBattle = (stillRunning: boolean, state: BattleState) => {
    if (timer.current) timer.current = pauseTimer(timer.current, Date.now());
    if (stillRunning) {
      setInBattle(false);
      return;
    }
    const cur = saveRef.current;
    const battle = cur.battle;
    if (!battle) {
      setInBattle(false);
      return;
    }
    const out = finishBattle(cur, state, []);
    let next = out.save;
    const kind = state.kind;
    onGate3?.({
      type: 'battle',
      kind,
      won: out.won,
      activeMs: timer.current ? readTimer(timer.current, Date.now()) : 0,
      turns: state.turn,
    });
    timer.current = null;
    if (out.caught) onGate3?.({ type: 'catch' });
    if (battle.kind === 'tutorial') {
      if (out.caught) {
        setResult({
          kind: 'text',
          text: t('tutorial.caught', { name: t(`species.${out.caught.speciesId}.name`) }),
        });
      } else {
        // The tutorial never strands a new player: heal and place another creature.
        next = healTeam(next);
        setTutorialSpot(null);
        setToast(t('tutorial.again'));
      }
    } else if (battle.kind === 'trainer') {
      if (out.won) onGate3?.({ type: 'trainerBeaten' });
      const beaten = regions[cur.region].trainers[battle.trainerId];
      setResult({
        kind: 'trainer',
        trainerId: battle.trainerId,
        won: out.won,
        reward: out.reward,
        coins: out.coins,
        leaderNext: out.won && beaten?.arena !== undefined && beaten.tier !== 'leader',
      });
    } else if (out.caught) {
      setResult({
        kind: 'text',
        text: t(out.caughtTo === 'storage' ? 'map.caughtStorage' : 'map.caughtTeam', {
          name: t(`species.${out.caught.speciesId}.name`),
        }),
      });
    } else if (!out.won && teamFainted(next.team)) {
      setResult({ kind: 'text', text: t('map.lostWild') });
    } else {
      setToast(t(`ui.result.${state.result}`));
    }
    update(() => next);
    setInBattle(false);
    if (out.badge) onBadge(out.badge);
  };

  // ---- POIs ----------------------------------------------------------------------------------
  // POIs in reach: the radius plus a little GPS slack (a phone fix is often 10–20 m off).
  const inReach = position
    ? regionPois(saveRef.current.region)
        .filter((p) => distanceM(position, p) <= p.radius + POI_SLACK_M)
        .sort((a, b) => distanceM(position, a) - distanceM(position, b))
    : [];
  const fightPoi = (poi: Poi) => {
    const st = trainerStatus(saveRef.current, poi);
    if (!st || st.kind !== 'ready') return;
    update((cur) =>
      startTrainerBattle(cur, poi.id, st.trainerId, Math.floor(Math.random() * 2 ** 31)),
    );
    openBattle();
  };

  /**
   * Tapping a stamp (owner request): in reach a rest stop heals and says so in the result
   * card, a market opens, and a trainer or an arena opens its pop-up (who waits there and
   * what they say, or why there is no battle) with a button to start. Out of reach it says
   * how far to walk.
   */
  const tapPoi = (poi: Poi) => {
    if (!position) return;
    // GDD: nothing happens above 25 km/h (a press would act unseen: the card stays hidden)
    if (fast) return setToast(t('map.tooFastPoi'));
    const d = distanceM(position, poi);
    if (d > poi.radius + POI_SLACK_M) {
      setToast(
        t('map.walkCloserPoi', {
          name: t(`poi.${poi.id}.name`),
          m: Math.max(1, Math.round(d - poi.radius)),
        }),
      );
      return;
    }
    if (poi.kind === 'restStop') rest(poi);
    else if (poi.kind === 'market') onMarket?.(poi.id);
    else setPoiOpen(poi.id);
  };
  const tapPoiRef = useRef(tapPoi);
  tapPoiRef.current = tapPoi;

  const rest = (poi: Poi) => {
    const r = visitRestStop(saveRef.current, poi, nowSeconds());
    update(() => r.save);
    onGate3?.({ type: 'restVisit' });
    const parts = [t(r.healed ? 'rest.healed' : 'rest.alreadyHealthy')];
    if (r.restocked) {
      parts.push(
        t('rest.restocked', {
          items: Object.entries(r.restocked)
            .map(([id, n]) => `${n}× ${t(`item.${id}.name`)}`)
            .join(', '),
        }),
      );
    } else {
      const mins = Math.max(1, Math.ceil((restockReadyAt(r.save, poi.id) - nowSeconds()) / 60));
      parts.push(t('rest.restockLater', { min: mins }));
    }
    setResult({ kind: 'rest', poiId: poi.id, text: parts.join(' ') });
  };

  /**
   * The trainer and arena pop-up (owner). A trainer: plain, the trainer's name and what they
   * say before the battle. An arena: its type on a background in that colour, its badge, how
   * many of its trainers are beaten, in an open region how strong the leader comes, and what
   * the next opponent (junior or leader) says; never the creatures. A button starts the
   * battle; closing it (or tapping the grey) leaves time to sort the team, and a tap on the
   * stamp opens it again. When there is no battle it says why.
   */
  const poiModal = (() => {
    if (!poiOpen || inBattle || fast || save.onboarding !== 'done') return null;
    const poi = regionPois(save.region).find((p) => p.id === poiOpen);
    if (!poi || (poi.kind !== 'arena' && poi.kind !== 'trainer')) return null;
    const dex = regions[save.region];
    const st = trainerStatus(save, poi)!;
    const close = () => setPoiOpen(null);
    const ready = st.kind === 'ready';
    let status: string | null = null;
    if (st.kind === 'zoneLocked')
      status = t('trainer.refuseZone', { zone: t(`zone.${st.zone}.name`) });
    else if (st.kind === 'locked')
      status = t('trainer.refuse', { badge: t(`badge.${st.badge}.name`) });
    else if (st.kind === 'beaten')
      status =
        poi.kind === 'arena'
          ? t('arena.won', { badge: t(`badge.${poi.arena}.name`) })
          : `“${t(`trainer.${st.trainerId}.defeated`)}”`;
    else if (st.kind === 'guarded')
      status = t('arena.guarded', {
        names: st.trainers.map((id) => t(`trainer.${id}.name`)).join(', '),
      });
    else if (st.kind === 'smallTeam') status = t('arena.smallTeam', { n: st.need });
    else if (st.kind === 'teamFainted' || st.kind === 'noTeam') status = t('map.teamFainted');
    else if (poi.kind === 'arena')
      status = t(
        dex.trainers[st.trainerId]?.tier === 'leader' ? 'arena.leaderNext' : 'arena.juniorFirst',
      );
    const fight = () => {
      close();
      // the pop-up may stay open while the player walks off: the battle needs the place near
      if (!inReach.some((p) => p.id === poi.id)) {
        const d = position ? distanceM(position, poi) : 0;
        setToast(
          t('map.walkCloserPoi', {
            name: t(`poi.${poi.id}.name`),
            m: Math.max(1, Math.round(d - poi.radius)),
          }),
        );
        return;
      }
      fightPoi(poi);
    };
    // what the next opponent says before the battle
    const quote = ready ? (
      <blockquote className="trainer-quote" data-testid="poi-quote">
        <strong>{t(`trainer.${st.trainerId}.name`)}</strong>
        <span>“{t(`trainer.${st.trainerId}.intro`)}”</span>
      </blockquote>
    ) : null;
    const actions = (
      <>
        {ready && (
          <Button variant="primary" data-testid="poi-fight" onClick={fight}>
            {t('trainer.battle')}
          </Button>
        )}
        <Button data-testid="poi-close" onClick={close}>
          {t(ready ? 'trainer.notNow' : 'townMap.close')}
        </Button>
      </>
    );
    const attrs = { 'data-poi': poi.id, 'data-state': st.kind, 'data-kind': poi.kind };
    if (poi.kind === 'trainer') {
      const trainerId = poi.trainer;
      return (
        <Modal
          title={t(`trainer.${trainerId}.name`)}
          testId="poi-modal"
          attrs={attrs}
          onClose={close}
          actions={actions}
        >
          <div className="trainer-head">
            <img src={stampUrl('trainer', poiDone(poi, save))} alt="" className="poi-card-stamp" />
            <span className="muted small">{t(`poi.${poi.id}.name`)}</span>
          </div>
          {ready ? (
            <p className="trainer-quote" data-testid="poi-quote">
              “{t(`trainer.${trainerId}.intro`)}”
            </p>
          ) : (
            <p className="small" data-testid="poi-status">
              {status}
            </p>
          )}
        </Modal>
      );
    }
    const type = dex.arenaSites[poi.arena - 1]?.type ?? null;
    const won = save.badges.includes(poi.arena);
    const beaten = poi.trainers.filter((id) => save.defeatedTrainers.includes(id)).length;
    return (
      <Modal
        title={t('townMap.arenaLabel', { place: t(`arenaSite.${poi.arena}.name`) })}
        testId="poi-modal"
        attrs={attrs}
        className="arena-modal"
        style={{ '--type-color': type ? dex.typeColors[type] : 'var(--accent)' } as CSSProperties}
        onClose={close}
        actions={actions}
      >
        {/* the arena's type as art behind the facts (owner) */}
        <TypeEmblem type={type} className="arena-art" />
        <div className="arena-hero" data-type={type ?? 'mixed'}>
          <img
            src={badgeUrl(poi.arena, won, save.region)}
            alt=""
            className="arena-badge"
            data-testid="arena-badge"
          />
          <div className="arena-hero-text">
            <strong>{t(`badge.${poi.arena}.name`)}</strong>
            {won && <span className="small">{t('arena.badgeWon')}</span>}
          </div>
        </div>
        <ul className="arena-facts">
          <li>
            {t('arena.typeLabel')}{' '}
            <span className="type-chip" data-testid="arena-type">
              {type ? t(`type.${type}.name`) : t('arena.mixed')}
            </span>
          </li>
          <li data-testid="arena-beaten">
            {t('arena.trainersBeaten', { n: beaten, of: poi.trainers.length })}
          </li>
          {dex.open && !won && <li>{tierLine(save.badges, t)}</li>}
        </ul>
        {status && (
          <p className="small" data-testid="poi-status">
            {status}
          </p>
        )}
        {quote}
      </Modal>
    );
  })();

  // ---- Journal card: always one clear goal (GDD v1.9) --------------------------------------
  const journal = useMemo(() => buildJournal(save, position), [save, position]);
  const card = (() => {
    if (!position) return null;
    let target: LatLng | null = null;
    let title: string;
    let kind = 'goal';
    let warn = false;
    let goalId = '';
    let district: number | null = null;
    if (tutorialActive && tutorialSpot) {
      const d = distanceM(position, tutorialSpot);
      target = tutorialSpot;
      kind = 'tutorial';
      title =
        d <= BATTLE_RADIUS_M
          ? t('tutorial.tap', {
              name: t(`species.${tutorialSpecies(regions[saveRef.current.region])}.name`),
            })
          : t('tutorial.walk', { m: formatM(d) });
    } else if (save.onboarding !== 'done') {
      return null;
    } else if (teamFainted(save.team)) {
      const r = nearestPoi(
        position,
        regionPois(saveRef.current.region),
        (p) => p.kind === 'restStop',
      );
      if (!r) return null;
      target = r.poi;
      kind = 'fainted';
      warn = true;
      title = t('guide.fainted', { name: t(`poi.${r.poi.id}.name`), m: formatM(r.distance) });
      // ...or wait: fainted creatures recover by themselves after 8 hours
      const soonest = Math.min(...save.team.map((c) => recoversAt(save, c.uid) ?? Infinity));
      if (Number.isFinite(soonest)) {
        const left = Math.max(0, soonest - Math.floor(Date.now() / 1000));
        title += ` ${t('guide.faintedWait', { h: Math.floor(left / 3600), m: Math.ceil((left % 3600) / 60) })}`;
      }
    } else if (journal.current) {
      target = journal.current.target;
      title = goalTitle(journal.current, t);
      goalId = journal.current.id;
      district = journal.current.district;
    } else {
      title = t('goal.allDone');
    }
    const dist = target ? distanceM(position, target) : null;
    const arrow = target ? (bearingDeg(position, target) - bearing + 360) % 360 : null;
    const attrs = {
      'data-testid': 'journal-card',
      'data-guide': kind === 'goal' ? goalId : kind,
      'data-district': district ?? undefined,
      'data-open': goalOpen ? 'true' : 'false',
    };
    const arrowEl =
      arrow !== null ? (
        <span className="arrow" aria-hidden data-bearing={Math.round(arrow)}>
          <svg
            viewBox="0 0 24 24"
            width="26"
            height="26"
            style={{ transform: `rotate(${Math.round(arrow)}deg)` }}
          >
            <path d="M12 3 19 20l-7-4-7 4Z" fill="currentColor" />
          </svg>
        </span>
      ) : (
        <span className="arrow" aria-hidden>
          <Icon name="journal" />
        </span>
      );
    // Closed: just the direction arrow (tap to read the goal).
    if (!goalOpen)
      return (
        <button
          type="button"
          className={`journal-card closed${warn ? ' warn' : ''}`}
          aria-label={`${title}${dist !== null ? `, ${t('hud.away', { d: formatM(dist) })}` : ''}`}
          aria-expanded={false}
          onClick={() => setGoalOpen(true)}
          {...attrs}
        >
          {arrowEl}
        </button>
      );
    return (
      <div className={`journal-card-wrap${warn ? ' warn' : ''}`}>
        <button
          type="button"
          className={`journal-card${warn ? ' warn' : ''}`}
          aria-expanded
          onClick={kind === 'tutorial' ? () => setGoalOpen(false) : onJournal}
          {...attrs}
        >
          {arrow !== null ? (
            <span className="arrow" aria-hidden data-bearing={Math.round(arrow)}>
              <svg
                viewBox="0 0 24 24"
                width="26"
                height="26"
                style={{ transform: `rotate(${Math.round(arrow)}deg)` }}
              >
                <path d="M12 3 19 20l-7-4-7 4Z" fill="currentColor" />
              </svg>
            </span>
          ) : (
            <span className="arrow" aria-hidden>
              <Icon name="journal" />
            </span>
          )}
          <span className="journal-card-text">
            <span className="journal-card-kicker">
              {t(
                kind === 'tutorial'
                  ? 'hud.firstSteps'
                  : kind === 'fainted'
                    ? 'hud.urgent'
                    : 'hud.next',
              )}
            </span>
            <span className="journal-card-title">{title}</span>
            {dist !== null && kind !== 'tutorial' && (
              <span className="journal-card-dist">{t('hud.away', { d: formatM(dist) })}</span>
            )}
          </span>
        </button>
        <button
          type="button"
          className="journal-collapse"
          data-testid="journal-collapse"
          aria-label={t('hud.collapse')}
          onClick={() => setGoalOpen(false)}
        >
          <Icon name="back" size={20} />
        </button>
      </div>
    );
  })();

  // The Journal target on the play map.
  const target =
    !tutorialActive && save.onboarding === 'done' ? (journal.current?.target ?? null) : null;
  const targetKey = target ? `${target.lat},${target.lng}` : '';
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;
    if (!targetKey) {
      targetMarker.current?.remove();
      targetMarker.current = null;
      return;
    }
    const [lat, lng] = targetKey.split(',').map(Number) as [number, number];
    if (!targetMarker.current) {
      const el = document.createElement('div');
      el.className = 'target-marker';
      el.dataset.testid = 'target-marker';
      el.innerHTML = `<div class="target-body">${STAR_SVG}</div>`;
      targetMarker.current = new maplibregl.Marker({ element: el, anchor: 'bottom' })
        .setLngLat([lng, lat])
        .addTo(map);
    } else targetMarker.current.setLngLat([lng, lat]);
  }, [targetKey, mapReady]);

  // ---- loading screen: position found and the town built (or a timeout / GPS error) ------
  useEffect(() => {
    if (!loading) return;
    const id = setTimeout(() => setLoadingTimedOut(true), LOADING_MAX_MS);
    return () => clearTimeout(id);
  }, [loading]);
  const loadingDone = (!!goodFix && townBuilt) || loadingTimedOut || !!gpsError;
  scanOn.current = !loading && !inBattle && !save.settings.reduceMotion;
  useEffect(() => {
    if (!loading || !loadingDone) return;
    const id = setTimeout(() => setLoading(false), 450); // fade out
    return () => clearTimeout(id);
  }, [loading, loadingDone]);

  // ---- render -----------------------------------------------------------------------------
  if (inBattle && save.battle) {
    const isTutorial = save.battle.kind === 'tutorial';
    // P28 (owner): a leader battle starts by saying how strong the leader's team is for you
    const leaderStart =
      save.battle.kind === 'trainer' &&
      regions[save.region].open &&
      regions[save.region].trainers[save.battle.trainerId]?.tier === 'leader' &&
      save.battle.state.turn === 0;
    return (
      <BattleScreen
        key={save.battle.kind === 'wild' ? save.battle.spawnId : save.battle.kind}
        initial={save.battle.state}
        t={t}
        speed={save.settings.speed}
        reduceMotion={save.settings.reduceMotion}
        dex={isTutorial ? tutorialDex(regions[save.region]) : regions[save.region]}
        onSave={() => undefined}
        onTurn={onTurn}
        askChoices={false}
        guide={
          isTutorial
            ? t('tutorial.battleGuide')
            : leaderStart
              ? tierLine(save.badges, t)
              : undefined
        }
        onExit={exitBattle}
        endLabel={t('ui.continue')}
      />
    );
  }

  const banner =
    status === 'not-configured'
      ? t('map.notConfigured')
      : gpsError === 'denied'
        ? t('map.gps.denied')
        : !goodFix
          ? null // no or weak GPS: a small signal icon instead (below)
          : status === 'no-signal'
            ? t('map.noSignal')
            : status === 'cached'
              ? t('map.cached')
              : null;
  /** Poor or missing GPS (owner feedback: an icon, not a sentence). */
  const poorSignal =
    gpsError !== 'denied' && !goodFix
      ? gpsError
        ? t('map.gps.unavailable')
        : !last
          ? t('map.gps.waiting')
          : t('map.gps.weak', { m: Math.round(last.accuracy) })
      : null;
  /** Turns the camera so a creature lies straight ahead of the player (Nearby strip). */
  const faceTowards = (p: { lat: number; lng: number }) => {
    const map = mapRef.current;
    const from = drawnAt.current;
    if (!map || !from || distanceM(from, p) < 1) return;
    map.easeTo({ bearing: bearingDeg(from, p), duration: 600 });
  };
  const battleable = visible.filter((v) => v.st === 'ok').length;
  const nearbyState = ({ st, d, s }: Seen) =>
    st === 'tooWild'
      ? { cls: 'too-wild', text: t('hud.nearby.tooWild') }
      : st === 'needsAbility'
        ? {
            cls: 'needs-ability',
            text: t('hud.nearby.needsAbility', { ability: t(`fieldAbility.${s.requires}.name`) }),
          }
        : d <= BATTLE_RADIUS_M && (st === 'ok' || st === 'tutorial')
          ? { cls: 'in-range', text: '' }
          : { cls: 'out-of-range', text: '' };

  return (
    <main className="map-screen" data-night={night ? 'true' : 'false'}>
      <div
        ref={containerRef}
        className="map"
        data-testid="play-map"
        // the places a press acts on now (tests press once this lists the place)
        data-reach={fast ? '' : inReach.map((p) => p.id).join(' ')}
      />
      <div className="hud-top">
        <div className="hud-left">{card}</div>
        <div className="hud-right">
          <button
            type="button"
            className="btn round hud-btn"
            data-testid="compass-button"
            aria-label={t('hud.compass')}
            onClick={resetNorth}
          >
            <span className="compass-rose" style={{ transform: `rotate(${-bearing}deg)` }}>
              <Icon name="compass" size={28} />
            </span>
          </button>
          <Button
            round
            className="hud-btn"
            icon="map"
            data-testid="townmap-button"
            aria-label={t('hud.townMap')}
            onClick={() => setTownMap(true)}
          />
          {fast && goodFix && (
            <button
              type="button"
              className="signal-icon fast-icon"
              data-testid="fast-icon"
              aria-label={t('map.fastPaused')}
              title={t('map.fastPaused')}
              onClick={() => setFastModal(true)}
            >
              <Icon name="speed" size={24} />
            </button>
          )}
          {poorSignal && (
            <span
              className="signal-icon"
              role="status"
              data-testid="gps-signal"
              aria-label={poorSignal}
              title={poorSignal}
            >
              <Icon name="signal" size={24} />
            </span>
          )}
        </div>
      </div>
      {poiModal}
      {fastModal && (
        <Modal
          title={t('map.fastTitle')}
          testId="fast-modal"
          onClose={closeFastModal}
          actions={
            <Button variant="primary" data-testid="fast-ok" onClick={closeFastModal}>
              {t('ui.ok')}
            </Button>
          }
        >
          <p>{t('map.tooFast')}</p>
        </Modal>
      )}
      {devTools && versionDrift.length > 0 && (
        <div className="dev-warning" role="status" data-testid="version-drift">
          {t('dev.versionMismatch', { fields: versionDrift.join(', ') })}
        </div>
      )}
      {devTools && sim && (
        <SimPanel
          region={save.region}
          t={t}
          sim={sim}
          useSim={useSim}
          onUseSim={setUseSim}
          onTeleportMode={(on) => (teleportMode.current = on)}
        />
      )}
      {/* owner: every passing message sits here, above the satchel, in one card style, so
          the top of the screen stays free for looking around */}
      <div className="hud-bottom">
        {banner && (
          <div className="map-msg map-banner" role="status" data-testid="map-banner">
            {banner}
          </div>
        )}
        {toast && (
          <div className="map-msg map-toast" role="status" data-testid="map-toast">
            {toast}
          </div>
        )}
        {result && (
          <div
            className="poi-card result-card"
            data-testid="result-card"
            data-poi={result.kind === 'rest' ? result.poiId : undefined}
            role="status"
          >
            {result.kind === 'rest' && (
              <img src={stampUrl('restStop')} alt="" className="poi-card-stamp" />
            )}
            <div>
              {result.kind === 'trainer' ? (
                <>
                  <strong>
                    {t(result.won ? 'trainer.won' : 'trainer.lost', {
                      name: t(`trainer.${result.trainerId}.name`),
                    })}
                  </strong>
                  <p className="small">
                    {result.won
                      ? `“${t(`trainer.${result.trainerId}.defeated`)}”`
                      : t('map.lostTrainer')}
                  </p>
                  {result.leaderNext && (
                    <p className="small" data-testid="leader-next">
                      <strong>{t('arena.leaderWaits')}</strong>
                    </p>
                  )}
                  {result.coins > 0 && (
                    <p className="small" data-testid="reward-coins">
                      {t('trainer.coins', { n: result.coins })}
                    </p>
                  )}
                  {result.reward && (
                    <p className="small" data-testid="reward">
                      {t('trainer.reward', {
                        n: result.reward.count,
                        item: t(`item.${result.reward.itemId}.name`),
                      })}
                    </p>
                  )}
                </>
              ) : result.kind === 'rest' ? (
                <>
                  <strong>{t(`poi.${result.poiId}.name`)}</strong>
                  <p className="small" data-testid="rest-text">
                    {result.text}
                  </p>
                </>
              ) : (
                <p className="small">{result.text}</p>
              )}
            </div>
            <Button onClick={() => setResult(null)}>{t('ui.ok')}</Button>
          </div>
        )}
        {nearbyOpen && (
          <div
            className="nearby"
            data-testid="nearby-count"
            data-count={battleable}
            aria-label={t('hud.nearby.label')}
          >
            {shown.length === 0 ? (
              <span className="nearby-empty">{t('hud.nearby.none')}</span>
            ) : (
              shown.map((v) => {
                const ns = nearbyState(v);
                return (
                  <button
                    key={v.s.id}
                    type="button"
                    className={`nearby-chip ${ns.cls}${selected === v.s.id ? ' selected' : ''}`}
                    data-testid="nearby-chip"
                    data-spawn={v.s.id}
                    onClick={() => {
                      if (selected === v.s.id) {
                        if (v.st === 'tutorial') tapTutorial();
                        else tapSpawn(v.s);
                      } else {
                        setSelected(v.s.id);
                        faceTowards(v.s);
                      }
                    }}
                    aria-label={`${t(`species.${v.s.speciesId}.name`)}, ${formatM(v.d)}${ns.text ? `, ${ns.text}` : ''}`}
                  >
                    <img
                      src={v.st === 'needsAbility' ? hintMarkerUrl() : spriteUrl(v.s.speciesId)}
                      alt=""
                    />
                    <span className="nearby-name">{t(`species.${v.s.speciesId}.name`)}</span>
                    {ns.text && <span className="nearby-state">{ns.text}</span>}
                  </button>
                );
              })
            )}
          </div>
        )}
        <div className="hud-bar">
          <div className="hud-bar-side">
            <button
              type="button"
              className={`btn round hud-btn nearby-btn${nearbyOpen ? ' on' : ''}`}
              data-testid="nearby-button"
              data-count={battleable}
              aria-expanded={nearbyOpen}
              aria-label={t('hud.nearby.button', { n: shown.length })}
              onClick={() => setNearbyOpen(!nearbyOpen)}
            >
              <Icon name="paw" size={26} />
              {shown.length > 0 && <span className="nearby-badge">{shown.length}</span>}
            </button>
            {save.battle && !inBattle && (
              <Button variant="primary" data-testid="resume-battle" onClick={openBattle}>
                {t('map.resume')}
              </Button>
            )}
          </div>
          <button
            type="button"
            className="satchel-btn"
            data-testid="menu-button"
            aria-label={t('hud.menu')}
            onClick={onMenu}
          >
            <Icon name="satchel" />
            <span>{t('hud.menu')}</span>
          </button>
          <div className="hud-bar-side right" />
        </div>
      </div>
      {loading && (
        <LoadingScreen t={t} located={!!goodFix} built={townBuilt} leaving={loadingDone} />
      )}
      {townMap && (
        <TownMap
          t={t}
          save={save}
          position={position}
          region={region}
          target={target}
          palette={palette}
          onClose={() => setTownMap(false)}
        />
      )}
    </main>
  );
}
