/**
 * MapEngine: everything imperative about the map. React (MapView.tsx) only forwards props to the setters;
 * the vehicle, camera follow, forecast raster and wind streaks are driven from one requestAnimationFrame
 * loop that reads the shared sim clock ref, so playback never causes a React render.
 *
 * Layer stack, bottom to top:
 *   basemap fills  ->  forecast raster (canvas source)  ->  basemap roads + labels  ->  route glow / casing
 *   ->  alert halo  ->  route  ->  hazard recolour  ->  "driven" dimmer  ->  forecast pins
 *   ->  wind streak canvas (DOM overlay)  ->  DOM markers (stops, alerts, vehicle)  ->  popups
 */
import {
  AttributionControl,
  Map as MlMap,
  Marker,
  Popup,
  setWorkerUrl,
  type CanvasSource,
  type ExpressionSpecification,
  type GeoJSONSource,
  type MapMouseEvent,
} from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import type { GpsFix, HazardSegment, LayerState, RoadCamera, RoadEvent, RouteWeather, TripTimeline, VehicleState, WeatherGrid, WxAlert } from '../types';
import { DEFAULT_TZ, fmtClock, fmtLocal } from '../lib/format';
import { nearestSampleIndex, vehicleAt } from '../lib/timeline';
import { BASEMAP_STYLE_URL, FONT_BOLD, fallbackStyle, firstRoadLayerId, restyleBasemap } from './basemap';
import { CAM_ICON, CAM_ICON_ACTIVE, CAM_ICON_OFF, buildCameraIcons, cameraMinZooms } from './cameras';
import { cellArrivalTimes, cellRouteDistances } from './composite';
import { FieldTexture, GridFrame } from './fieldRenderer';
import { alertBadge, alertPopup, cameraTooltip, roadPopup, samplePopup, sampleTimezone, shortLabel, stopLabel, vehicleElement } from './popups';
import {
  EMPTY_FC,
  alertFeatures,
  alertRuns,
  buildPathIndex,
  forecastPinFeatures,
  hazardFeatures,
  pathBounds,
  pinTextField,
  progressAtDist,
  routeFeature,
  routeSignature,
  type AlertRun,
  type PathIndex,
} from './routeData';
import { RADAR_LAYER_ID, RadarLayer } from './radar';
import { buildRoadIcons, roadIconId, roadMinZoom, roadPriority } from './roadIcons';
import { hexToRgb, readPx, readTheme, rgba, type MapTheme } from './theme';
import { WindParticles } from './windParticles';

// MapLibre 6 ships its worker as a separate module; let Vite bundle and serve it.
setWorkerUrl(workerUrl);

const SRC_ROUTE = 'mv-route';
const SRC_HAZARD = 'mv-hazard';
const SRC_ALERT = 'mv-alert';
const SRC_PINS = 'mv-pins';
const SRC_PLACES = 'mv-places';
const SRC_ROADS = 'mv-roads';
const SRC_CAMS = 'mv-cams';
const SRC_GPS = 'mv-gps';
const SRC_HOVER = 'mv-hover';
/** Model field layer/source ids alternate between two slots so a new grid can be drawn before the old one goes. */
const FIELD_IDS = ['mv-field-a', 'mv-field-b'] as const;

const L_GLOW = 'mv-route-glow';
const L_CASING = 'mv-route-casing';
const L_ALERT = 'mv-alert-halo';
const L_ROUTE = 'mv-route-line';
const L_HAZARD = 'mv-hazard-line';
const L_DRIVEN = 'mv-route-driven';
const L_HIT = 'mv-route-hit';
const L_HOVER = 'mv-hover';
const L_PINS = 'mv-pins';
const L_PLACES = 'mv-places';
const L_ROADS = 'mv-roads';
const L_CAMS = 'mv-cams';
const L_GPS_FILL = 'mv-gps-accuracy';
const L_GPS_RING = 'mv-gps-accuracy-ring';
const L_GPS_LINK = 'mv-gps-link';

/** Empty-state view: the US west coast. */
const HOME_CENTER: [number, number] = [-120.6, 40.2];
const HOME_ZOOM = 4.7;
/** Half-size of the hit box around the pointer, px: tight for a mouse, about a 40 px target for a finger. */
const MOUSE_REACH = 5;
const TOUCH_REACH = 20;
/** Live radar is an observation of now: it is only drawn while the sim clock is within this of the present. */
const RADAR_NOW_WINDOW_MS = 60 * 60_000;
/** GPS: show the accuracy ring when the fix is worse than this, metres. */
const GPS_RING_MIN_M = 30;
/** GPS: a jump longer than this is snapped rather than animated, metres. */
const GPS_SNAP_M = 600;
/** GPS: trust the reported heading only above this ground speed, m/s. */
const GPS_HEADING_MIN_MPS = 2;
/** GPS: draw a connector to the route when the fix is farther than this from the line, metres. */
const GPS_OFF_ROUTE_M = 1500;
/**
 * Live tracking on a tablet runs for many hours. After this long without any touch, key or pointer input
 * the whole frame loop (marker easing, follow camera, wind streaks) drops to a quarter of the display rate.
 */
const IDLE_MS = 20_000;
const IDLE_FRAME_DIVISOR = 4;
/** View-change reporting: settle time after a move, and the minimum gap while the follow camera is running. */
const VIEW_DEBOUNCE_MS = 400;
const VIEW_FOLLOW_MS = 4000;
/** Composite recompute rate limit while the departure time is being dragged. */
const COMPOSITE_MIN_MS = 100;
/** Time to close the gap when the followed vehicle is suddenly off-centre. */
const CATCH_MS = 550;

/** DOM nodes owned by React that the engine updates imperatively (no per-frame renders). */
export interface EngineUi {
  root: HTMLElement;
  legend: HTMLElement | null;
  valid: HTMLElement | null;
  banner: HTMLElement | null;
  /** Legend paragraph explaining why the forecast layer is empty and what to do about it. */
  fail: HTMLElement | null;
  /** Live-radar status line inside the legend. */
  radar: HTMLElement | null;
  recenter: HTMLElement | null;
}

export interface EngineOptions {
  container: HTMLElement;
  ui: EngineUi;
  simTimeRef: { readonly current: number };
  /** Read lazily so the latest React callback is always used. */
  getOnSeek: () => ((tMs: number) => void) | undefined;
  getOnCameraOpen: () => ((cameraId: string) => void) | undefined;
  getOnViewChange: () => ((view: MapViewBounds) => void) | undefined;
}

/** Visible map area (the whole canvas, including the parts under floating panels) and zoom. */
export interface MapViewBounds {
  south: number;
  west: number;
  north: number;
  east: number;
  zoom: number;
}

type LegendState = 'idle' | 'loading' | 'nogrid' | 'nocover' | 'nodata' | 'ok' | 'composite';
export type GridStatus = 'idle' | 'loading' | 'ready' | 'error';

/**
 * One line for a forecast layer that loaded with nothing in it. `source` is the weather module's status
 * text, which includes the first failure reason (e.g. "HTTP 429 Too Many Requests").
 */
function describeGridFailure(source: string): string {
  if (/429|rate|limit|too many/i.test(source)) {
    // Open-Meteo's daily allowance resets at 00:00 UTC; show that instant in the viewer's own zone.
    const reset = new Date();
    reset.setUTCHours(24, 0, 0, 0);
    const at = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(reset);
    return `Map forecast unavailable: Open-Meteo limit reached. Resets by ${at}.`;
  }
  const m = /failed to load\s*\((.+)\)\s*$/i.exec(source);
  const reason = m ? m[1].trim() : '';
  const short = reason.length > 70 ? `${reason.slice(0, 69)}…` : reason;
  return `Map forecast unavailable${short ? ` (${short})` : ''}.`;
}

/** Short zone name ("PST") for an instant, to go with fmtClock. */
function tzAbbrev(utcMs: number, tz: string): string {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(utcMs).find((p) => p.type === 'timeZoneName');
    return part?.value ?? '';
  } catch {
    return '';
  }
}

const INPUT_EVENTS = ['pointermove', 'wheel', 'keydown', 'touchstart'] as const;

/** Ground distance between two [lng, lat] points, metres (equirectangular; fine at these scales). */
function metresBetween(a: [number, number], b: [number, number]): number {
  const k = Math.cos((((a[1] + b[1]) / 2) * Math.PI) / 180);
  return Math.hypot((b[0] - a[0]) * k, b[1] - a[1]) * 111_320;
}

const VALID_TEXT: Record<Exclude<LegendState, 'ok' | 'composite'>, string> = {
  idle: 'No trip yet',
  loading: 'Loading forecast…',
  nogrid: 'Map forecast not loaded',
  nocover: 'No forecast for this time',
  nodata: 'Map forecast unavailable',
};

export class MapEngine {
  readonly map: MlMap;
  private readonly theme: MapTheme;
  private readonly ui: EngineUi;
  private readonly simTimeRef: { readonly current: number };
  private readonly getOnSeek: () => ((tMs: number) => void) | undefined;
  private readonly getOnCameraOpen: () => ((cameraId: string) => void) | undefined;
  private readonly getOnViewChange: () => ((view: MapViewBounds) => void) | undefined;
  private viewTimer: ReturnType<typeof setTimeout> | undefined;
  private viewKey = '';
  private viewSentAt = 0;
  private viewSentCenter: [number, number] | null = null;
  private readonly particles: WindParticles;
  private readonly popup: Popup;
  private readonly radar: RadarLayer;
  /** True while live radar is actually on screen; the model precip field is suppressed so the two never stack. */
  private radarDrawn = false;
  private radarKey = '';
  private readonly vehicleMarker: Marker;
  private readonly vehicleRoot: HTMLElement;
  private readonly vehicleRot: HTMLElement;

  private ready = false;
  private destroyed = false;
  private triedFallback = false;
  private raf = 0;
  private lastNow = 0;

  private timeline: TripTimeline | null = null;
  private grid: WeatherGrid | null = null;
  private routeWeather: RouteWeather | null = null;
  private hazards: HazardSegment[] = [];
  private alerts: WxAlert[] = [];
  private roadEvents: RoadEvent[] = [];
  private roadById = new Map<string, RoadEvent>();
  private cameras: RoadCamera[] = [];
  private camById = new Map<string, RoadCamera>();
  private activeCameraId: string | null = null;
  private hoverCamId: string | null = null;
  private layers: LayerState = { precip: true, wind: true, gusts: false, alerts: true };
  private follow = false;

  /** Live GPS fix; when set, the vehicle marker shows the real position instead of the simulated one. */
  private gps: GpsFix | null = null;
  private gpsFrom: [number, number] | null = null;
  private gpsTo: [number, number] | null = null;
  private gpsAnimStart = 0;
  private gpsAnimMs = 1000;
  private gpsHeading = NaN;
  /** Where the vehicle marker is drawn right now (GPS or simulated); the follow camera tracks this. */
  private markerAt: [number, number] | null = null;
  private lastInputAt = 0;
  private frameNo = 0;
  private gridStatus: GridStatus = 'idle';
  private forecastLoading = false;

  private pathIndex: PathIndex | null = null;
  private routeSig = '';
  private alertMarkers: Marker[] = [];
  private vehicleShown = false;
  private vehicle: VehicleState | null = null;
  private lastVehicleT = NaN;
  private vehicleDirty = true;
  private shownBearing = NaN;
  private lastProgress = -1;

  private frame: GridFrame | null = null;
  private fieldTex: FieldTexture | null = null;
  private fieldKey = '';
  private fieldRenderedAt = 0;
  private fieldUploads = 0;
  private fieldVisible = false;
  private fieldSlot = 0;
  /** Previous grid's layer, kept on screen until the new grid has been rasterised and uploaded. */
  private staleField: { id: string; frames: number } | null = null;
  private fieldRenderMs = 0;
  private windActive = false;

  /** Composite view: nearest along-route distance per grid cell, cached per (grid, route geometry). */
  private cellDist: Float64Array | null = null;
  private cellDistKey = '';
  private cellTimes: Float64Array | null = null;
  private compositeDirty = true;
  private compositeAt = 0;
  private compositeOn = false;

  private followSuspended = false;
  private easing = false;
  private catchFrom: { x: number; y: number } | null = null;
  private catchStart = 0;
  private insetLeft = 0;
  private insetBottom = 0;
  private narrow = false;

  private hoverIndex = -1;
  private hoverRoadId: string | null = null;
  private hoverSource: 'map' | 'marker' | null = null;
  /** Popup opened by a tap: stays until dismissed and carries its own "Move clock here" button. */
  private pinned = false;
  private lastTouchAt = -1e9;
  private resizeObserver: ResizeObserver | null = null;
  private refitTimer: ReturnType<typeof setTimeout> | undefined;
  /** True once the user has panned or zoomed since the last automatic fit; then resizes never move the camera. */
  private userMoved = false;
  private legendState: LegendState | '' = '';
  private validKey = '';
  private bannerKey = '?';

  constructor(opts: EngineOptions) {
    this.ui = opts.ui;
    this.simTimeRef = opts.simTimeRef;
    this.getOnSeek = opts.getOnSeek;
    this.getOnCameraOpen = opts.getOnCameraOpen;
    this.theme = readTheme(opts.container);
    const theme = this.theme;

    this.map = new MlMap({
      container: opts.container,
      style: BASEMAP_STYLE_URL,
      transformStyle: (_prev, next) => restyleBasemap(next, theme),
      center: HOME_CENTER,
      zoom: HOME_ZOOM,
      minZoom: 2.5,
      maxZoom: 15,
      maxPitch: 0,
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      attributionControl: false,
      fadeDuration: 150,
    });
    const map = this.map;
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();
    // compact left unset: MapLibre collapses the attribution to an (i) button on maps 640 px wide or less.
    map.addControl(new AttributionControl(), 'bottom-right');

    // Wind streak overlay: inside the canvas container so it pans with gestures but sits under DOM markers.
    const reduceMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    const small = Math.min(opts.container.clientWidth || 9999, window.innerWidth) <= 820;
    this.particles = new WindParticles(theme, reduceMotion, coarse || small);
    map.getCanvasContainer().appendChild(this.particles.canvas);

    // Below the roads and labels; added after the model field, so it lands just above it.
    this.radar = new RadarLayer(map, () => firstRoadLayerId(map.getStyle()));
    this.getOnViewChange = opts.getOnViewChange;
    this.popup = new Popup({ closeButton: false, closeOnClick: false, className: 'mv-popup', offset: 16, maxWidth: '280px' });

    const veh = vehicleElement();
    this.vehicleRoot = veh.root;
    this.vehicleRot = veh.rot;
    this.vehicleMarker = new Marker({ element: veh.root, anchor: 'center' });

    this.measure();
    map.on('resize', this.onResize);
    // MapLibre resizes its own canvas from a ResizeObserver; this one also catches inset changes that do not
    // resize the container (the shell flipping its CSS variables between desktop and phone layouts).
    if (typeof ResizeObserver === 'function') {
      this.resizeObserver = new ResizeObserver(() => this.measure());
      this.resizeObserver.observe(this.ui.root);
      if (this.ui.root.parentElement) this.resizeObserver.observe(this.ui.root.parentElement);
    }
    window.addEventListener('resize', this.measure);
    window.addEventListener('pointerdown', this.onPointerDown, { capture: true, passive: true });
    for (const type of INPUT_EVENTS) window.addEventListener(type, this.onAnyInput, { capture: true, passive: true });
    map.on('style.load', this.onStyleLoad);
    map.on('error', this.onError);
    map.on('dragstart', this.onDragStart);
    map.on('zoomstart', (e) => {
      if ((e as { originalEvent?: unknown }).originalEvent) this.userMoved = true;
    });
    map.on('moveend', this.onMoveEnd);
    map.on('mousemove', this.onMouseMove);
    map.on('mouseout', this.onMouseOut);
    map.on('click', this.onClick);
    this.ui.recenter?.addEventListener('click', this.onRecenter);

    this.raf = requestAnimationFrame(this.tick);
  }

  /* ------------------------------------------------------------ public API */

  setTimeline(timeline: TripTimeline | null): void {
    if (timeline === this.timeline) return;
    this.timeline = timeline;
    this.compositeDirty = true;
    if (this.ready) this.applyTimeline();
  }

  setGrid(grid: WeatherGrid | null): void {
    if (grid === this.grid) return;
    this.grid = grid;
    if (this.ready) this.applyGrid();
  }

  setRouteWeather(routeWeather: RouteWeather | null): void {
    if (routeWeather === this.routeWeather) return;
    this.routeWeather = routeWeather;
    this.validKey = '';
    if (this.ready) this.applyPins();
  }

  setHazards(hazards: HazardSegment[]): void {
    if (hazards === this.hazards) return;
    this.hazards = hazards;
    if (this.ready) {
      this.applyHazards();
      this.applyCameras();
    }
  }

  setAlerts(alerts: WxAlert[]): void {
    if (alerts === this.alerts) return;
    this.alerts = alerts;
    if (this.ready) this.applyAlerts();
  }

  /** What the shell knows about fetches in flight, so "still loading" is never worded as "no data". */
  setLoading(gridStatus: GridStatus, forecastLoading: boolean): void {
    this.gridStatus = gridStatus;
    if (forecastLoading !== this.forecastLoading) {
      this.forecastLoading = forecastLoading;
      if (this.ready) this.applyPinFilter();
    }
  }

  /** While the route forecast is still loading, "no fcst" pins would be a false statement: hold them back. */
  private applyPinFilter(): void {
    if (this.map.getLayer(L_PINS)) this.map.setFilter(L_PINS, this.forecastLoading ? ['!', ['get', 'na']] : null);
  }

  /** Live GPS fix (about one a second), or null to go back to the simulated marker. */
  setGps(fix: GpsFix | null): void {
    if (fix === this.gps) return;
    const had = this.gps;
    this.gps = fix;
    this.vehicleDirty = true;
    const live = String(!!fix);
    if (this.vehicleRoot.dataset.live !== live) this.vehicleRoot.dataset.live = live;
    if (!fix || !Number.isFinite(fix.lat) || !Number.isFinite(fix.lng)) {
      // Back to the simulation: the next frame places the marker there directly, no glide across the map.
      this.gps = null;
      this.vehicleRoot.dataset.live = 'false';
      this.gpsFrom = this.gpsTo = null;
      this.gpsHeading = NaN;
      if (this.ready) this.setData(SRC_GPS, EMPTY_FC);
      return;
    }
    const to: [number, number] = [fix.lng, fix.lat];
    const from = this.markerAt;
    const jumpM = from ? metresBetween(from, to) : Infinity;
    // First fix, or a big jump (tunnel exit, tab was asleep): snap. Otherwise glide over the gap between fixes.
    this.gpsFrom = !had || jumpM > GPS_SNAP_M ? to : from;
    this.gpsTo = to;
    this.gpsAnimStart = performance.now();
    this.gpsAnimMs = had ? Math.min(2000, Math.max(300, fix.atMs - had.atMs)) : 0;
    if (fix.headingDeg != null && Number.isFinite(fix.headingDeg) && (fix.speedMps ?? 0) > GPS_HEADING_MIN_MPS) this.gpsHeading = fix.headingDeg;
    if (this.ready) this.applyGpsOverlay();
  }

  /** Accuracy ring (when the fix is loose) and a dashed connector back to the route (when well off it). */
  private applyGpsOverlay(): void {
    const fix = this.gps;
    if (!fix) {
      this.setData(SRC_GPS, EMPTY_FC);
      return;
    }
    const features: GeoJSON.Feature[] = [];
    if (fix.accuracyM > GPS_RING_MIN_M && fix.accuracyM < 50_000) {
      const ring: [number, number][] = [];
      const dLat = fix.accuracyM / 111_320;
      const dLng = dLat / Math.max(0.2, Math.cos((fix.lat * Math.PI) / 180));
      for (let i = 0; i <= 48; i++) {
        const a = (i / 48) * Math.PI * 2;
        ring.push([fix.lng + Math.cos(a) * dLng, fix.lat + Math.sin(a) * dLat]);
      }
      features.push({ type: 'Feature', properties: { kind: 'accuracy' }, geometry: { type: 'Polygon', coordinates: [ring] } });
    }
    const tl = this.timeline;
    if (tl && tl.path.coords.length) {
      const here: [number, number] = [fix.lng, fix.lat];
      let best = tl.path.coords[0];
      let bestM = Infinity;
      for (const c of tl.path.coords) {
        const d = metresBetween(here, c);
        if (d < bestM) {
          bestM = d;
          best = c;
        }
      }
      if (bestM > GPS_OFF_ROUTE_M) {
        features.push({ type: 'Feature', properties: { kind: 'link' }, geometry: { type: 'LineString', coordinates: [here, best] } });
      }
    }
    this.setData(SRC_GPS, { type: 'FeatureCollection', features });
  }

  setRoadEvents(events: RoadEvent[]): void {
    if (events === this.roadEvents) return;
    this.roadEvents = events;
    if (this.ready) {
      this.applyRoads();
      this.applyCameras(); // camera thinning prefers cameras next to road events
    }
  }

  setCameras(cameras: RoadCamera[]): void {
    if (cameras === this.cameras) return;
    this.cameras = cameras;
    if (this.ready) this.applyCameras();
  }

  /** The camera whose image is open in the shell's viewer; it gets a highlighted ring and always shows. */
  setActiveCamera(id: string | null): void {
    if (id === this.activeCameraId) return;
    this.activeCameraId = id;
    if (this.ready) this.applyCameras();
  }

  setLayers(layers: LayerState): void {
    this.layers = layers;
    if (this.ready) this.applyLayers();
  }

  setFollow(follow: boolean): void {
    if (follow === this.follow) return;
    this.follow = follow;
    this.followSuspended = false;
    this.syncRecenter();
    if (follow && this.ready && this.timeline && this.markerAt && this.map.getZoom() < 7) {
      // "Follow" at whole-route zoom would never move the camera; drop into a chase view.
      const c = this.safeCenter();
      const size = this.size();
      this.easing = true;
      this.map.easeTo({
        center: this.markerAt,
        zoom: 8.2,
        offset: [c.x - size.w / 2, c.y - size.h / 2],
        duration: 900,
      });
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    cancelAnimationFrame(this.raf);
    this.ui.recenter?.removeEventListener('click', this.onRecenter);
    this.radar.destroy();
    this.resizeObserver?.disconnect();
    window.removeEventListener('resize', this.measure);
    window.removeEventListener('pointerdown', this.onPointerDown, { capture: true });
    for (const type of INPUT_EVENTS) window.removeEventListener(type, this.onAnyInput, { capture: true });
    clearTimeout(this.refitTimer);
    clearTimeout(this.viewTimer);
    this.popup.remove();
    for (const m of this.alertMarkers) m.remove();
    this.vehicleMarker.remove();
    this.particles.canvas.remove();
    this.map.remove(); // drops its own listeners, workers, GL context and ResizeObserver
  }

  /* ---------------------------------------------------------------- set-up */

  private onStyleLoad = (): void => {
    if (this.destroyed) return;
    this.ready = false; // (re)build our layers on whatever style just loaded
    this.addImages();
    this.addLayers();
    this.ready = true;
    this.collapseAttribution();
    this.radar.onStyleLoad();
    this.scheduleViewChange(); // the first report; a route fit that follows simply replaces it
    this.fieldVisible = false;
    this.applyGrid();
    this.applyTimeline();
    this.applyRoads();
    this.applyCameras();
    this.applyGpsOverlay();
    this.applyPinFilter();
    this.applyLayers();
  };

  /** On a phone-sized map the compact attribution starts as its (i) button instead of covering the route. */
  private collapseAttribution(): void {
    if (!this.narrow) return;
    const el = this.map.getContainer().querySelector('.maplibregl-ctrl-attrib.maplibregl-compact');
    el?.classList.remove('maplibregl-compact-show');
    el?.removeAttribute('open');
  }

  private onError = (e: unknown): void => {
    // Basemap unreachable (offline): keep the instrument usable on a plain background.
    if (!this.ready && !this.triedFallback && !this.destroyed) {
      this.triedFallback = true;
      console.warn('[MapView] basemap style failed to load; using plain background.', (e as { error?: unknown }).error);
      this.map.setStyle(fallbackStyle(this.theme));
    }
  };

  private measure = (): void => {
    const el = this.map.getContainer();
    const w = el.clientWidth;
    const h = el.clientHeight;
    // The shell floats a sidebar on the left and a dock along the bottom; it publishes their sizes as CSS vars.
    const gap = readPx(el, '--gap', 12);
    let left = readPx(el, '--sidebar-w', 388) + gap * 2;
    let bottom = readPx(el, '--dock-h', 268) + gap * 2;
    // Below the shell's mobile breakpoint the sidebar is a full-width sheet, not a column beside the map.
    if (w < 720) left = 0;
    bottom = Math.min(bottom, Math.max(0, h - 160));
    this.insetLeft = left;
    this.insetBottom = bottom;
    this.ui.root.style.setProperty('--mv-inset-left', `${left}px`);
    this.ui.root.style.setProperty('--mv-inset-bottom', `${bottom}px`);
    this.narrow = w <= 640;
    this.popup.setMaxWidth(`${Math.max(180, Math.min(280, w - 24))}px`);
    this.ui.root.style.setProperty('--mv-pop-max-h', `${Math.max(120, Math.round(h * 0.72) - 34)}px`);
    this.particles.resize(w, h);
  };

  /** Container resized (window, rotation, or the phone layout's sheet opening and closing). */
  private onResize = (): void => {
    this.measure();
    // Keep the whole route framed while the map area changes, unless the user has taken the camera.
    if (this.userMoved || !this.timeline || (this.follow && !this.followSuspended)) return;
    clearTimeout(this.refitTimer);
    this.refitTimer = setTimeout(() => {
      if (!this.destroyed && !this.userMoved) this.fitRoute(0);
    }, 140);
  };

  private onPointerDown = (e: PointerEvent): void => {
    this.lastInputAt = performance.now();
    if (e.pointerType === 'touch' || e.pointerType === 'pen') this.lastTouchAt = performance.now();
  };

  private onAnyInput = (): void => {
    this.lastInputAt = performance.now();
  };

  private get touchRecent(): boolean {
    return performance.now() - this.lastTouchAt < 900;
  }

  private size(): { w: number; h: number } {
    const el = this.map.getContainer();
    return { w: el.clientWidth, h: el.clientHeight };
  }

  /** Centre of the part of the map not covered by panels, in container px. */
  private safeCenter(): { x: number; y: number } {
    const { w, h } = this.size();
    return { x: this.insetLeft + (w - this.insetLeft) / 2, y: (h - this.insetBottom) / 2 };
  }

  /** Wind-vane pin art, one per hazard level plus a "no data" variant. Drawn at 2x for crisp HiDPI. */
  private addImages(): void {
    const map = this.map;
    const S = 56;
    const make = (stroke: string, arrow: string | null): ImageData => {
      const c = document.createElement('canvas');
      c.width = S;
      c.height = S;
      const g = c.getContext('2d')!;
      g.translate(S / 2, S / 2);
      g.beginPath();
      g.arc(0, 0, 22, 0, Math.PI * 2);
      g.fillStyle = rgba(this.theme.surface, 0.94);
      g.fill();
      g.lineWidth = 3;
      g.strokeStyle = stroke;
      if (!arrow) g.setLineDash([5, 5]);
      g.stroke();
      g.setLineDash([]);
      if (arrow) {
        g.strokeStyle = arrow;
        g.fillStyle = arrow;
        g.lineWidth = 4;
        g.lineCap = 'round';
        g.beginPath();
        g.moveTo(0, 13);
        g.lineTo(0, -4);
        g.stroke();
        g.beginPath();
        g.moveTo(0, -15);
        g.lineTo(8.5, -2);
        g.lineTo(-8.5, -2);
        g.closePath();
        g.fill();
      } else {
        g.fillStyle = this.theme.textFaint;
        g.fillRect(-6, -1.5, 12, 3);
      }
      return g.getImageData(0, 0, S, S);
    };
    const t = this.theme;
    const variants: [string, ImageData][] = [
      ['mv-vane-0', make(rgba(t.wind, 0.55), t.wind)],
      ['mv-vane-1', make(t.hz[1], t.hz[1])],
      ['mv-vane-2', make(t.hz[2], t.hz[2])],
      ['mv-vane-3', make(t.hz[3], t.hz[3])],
      ['mv-vane-na', make(t.textFaint, null)],
    ];
    variants.push(...buildRoadIcons(t), ...buildCameraIcons(t));
    // Place glyphs: origin = open ring, destination = solid square, stop = amber diamond.
    const placeIcon = (kind: 'origin' | 'destination' | 'stop'): ImageData => {
      const P = 40;
      const c = document.createElement('canvas');
      c.width = P;
      c.height = P;
      const g = c.getContext('2d')!;
      g.translate(P / 2, P / 2);
      g.lineJoin = 'round';
      if (kind === 'stop') g.rotate(Math.PI / 4);
      const shape = (r: number) => {
        g.beginPath();
        if (kind === 'origin') g.arc(0, 0, r, 0, Math.PI * 2);
        else g.rect(-r, -r, r * 2, r * 2);
      };
      const r = kind === 'origin' ? 11 : kind === 'destination' ? 10 : 8;
      shape(r + 4);
      g.fillStyle = t.bg;
      g.fill();
      shape(r);
      g.fillStyle = kind === 'destination' ? t.text : t.bg;
      g.fill();
      g.lineWidth = 5;
      g.strokeStyle = kind === 'stop' ? t.accent : t.text;
      g.stroke();
      if (kind === 'destination') {
        shape(4);
        g.fillStyle = t.bg;
        g.fill();
      }
      return g.getImageData(0, 0, P, P);
    };
    for (const kind of ['origin', 'destination', 'stop'] as const) variants.push([`mv-place-${kind}`, placeIcon(kind)]);
    for (const [name, data] of variants) {
      if (map.hasImage(name)) map.removeImage(name);
      map.addImage(name, data, { pixelRatio: 2 });
    }
  }

  private addLayers(): void {
    const map = this.map;
    const t = this.theme;
    const zoomWidth = (a: number, b: number): ExpressionSpecification => ['interpolate', ['linear'], ['zoom'], 4, a, 9, (a + b) / 2, 13, b];
    const levelColor: ExpressionSpecification = ['match', ['get', 'level'], 1, t.hz[1], 2, t.hz[2], 3, t.hz[3], t.hz[0]];
    const round = { 'line-cap': 'round', 'line-join': 'round' } as const;

    map.addSource(SRC_ROUTE, { type: 'geojson', data: EMPTY_FC, lineMetrics: true, tolerance: 0.25 });
    map.addSource(SRC_HAZARD, { type: 'geojson', data: EMPTY_FC, tolerance: 0.25 });
    map.addSource(SRC_ALERT, { type: 'geojson', data: EMPTY_FC, tolerance: 0.25 });
    map.addSource(SRC_PINS, { type: 'geojson', data: EMPTY_FC });
    map.addSource(SRC_HOVER, { type: 'geojson', data: EMPTY_FC });
    map.addSource(SRC_PLACES, { type: 'geojson', data: EMPTY_FC });
    map.addSource(SRC_ROADS, { type: 'geojson', data: EMPTY_FC });
    map.addSource(SRC_CAMS, { type: 'geojson', data: EMPTY_FC });
    map.addSource(SRC_GPS, { type: 'geojson', data: EMPTY_FC });

    map.addLayer({
      id: L_GLOW,
      type: 'line',
      source: SRC_ROUTE,
      layout: round,
      paint: { 'line-color': t.text, 'line-opacity': 0.1, 'line-width': zoomWidth(12, 26), 'line-blur': 10 },
    });
    map.addLayer({
      id: L_CASING,
      type: 'line',
      source: SRC_ROUTE,
      layout: round,
      paint: { 'line-color': t.bg, 'line-width': zoomWidth(6, 11) },
    });
    map.addLayer({
      id: L_ALERT,
      type: 'line',
      source: SRC_ALERT,
      layout: round,
      paint: {
        'line-color': levelColor,
        'line-opacity': ['case', ['get', 'active'], 0.3, 0.14],
        'line-width': zoomWidth(15, 30),
        'line-blur': 5,
      },
    });
    map.addLayer({
      id: L_ROUTE,
      type: 'line',
      source: SRC_ROUTE,
      layout: round,
      paint: { 'line-color': t.text, 'line-opacity': 0.92, 'line-width': zoomWidth(2.6, 5.5) },
    });
    map.addLayer({
      id: L_HAZARD,
      type: 'line',
      source: SRC_HAZARD,
      layout: round,
      paint: { 'line-color': levelColor, 'line-width': zoomWidth(3.4, 6.5) },
    });
    // The stretch already driven is repainted flat slate (covering route + hazard colours) via a line-gradient step.
    map.addLayer({
      id: L_DRIVEN,
      type: 'line',
      source: SRC_ROUTE,
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: { 'line-width': zoomWidth(4.2, 7.4), 'line-gradient': this.drivenGradient(0) },
    });
    map.addLayer({
      id: L_HIT,
      type: 'line',
      source: SRC_ROUTE,
      layout: round,
      paint: { 'line-color': t.text, 'line-opacity': 0.01, 'line-width': 22 },
    });
    map.addLayer({
      id: L_HOVER,
      type: 'circle',
      source: SRC_HOVER,
      paint: {
        'circle-radius': 7,
        'circle-color': rgba(t.accent, 0.18),
        'circle-stroke-color': t.accent,
        'circle-stroke-width': 2,
      },
    });
    // Live GPS: accuracy disc under the marker, and a dashed line back to the route when well off it.
    map.addLayer({
      id: L_GPS_FILL,
      type: 'fill',
      source: SRC_GPS,
      filter: ['==', ['get', 'kind'], 'accuracy'],
      paint: { 'fill-color': t.accent, 'fill-opacity': 0.1 },
    });
    map.addLayer({
      id: L_GPS_RING,
      type: 'line',
      source: SRC_GPS,
      filter: ['==', ['get', 'kind'], 'accuracy'],
      paint: { 'line-color': t.accent, 'line-opacity': 0.45, 'line-width': 1 },
    });
    map.addLayer({
      id: L_GPS_LINK,
      type: 'line',
      source: SRC_GPS,
      filter: ['==', ['get', 'kind'], 'link'],
      layout: { 'line-cap': 'round' },
      paint: { 'line-color': t.textDim, 'line-width': 1.5, 'line-dasharray': [2, 3] },
    });
    // Traffic cameras: a convenience layer drawn beneath the wind pins, road events and place labels. They do
    // not take part in label collision (the pin chain along the route would squeeze every one of them out at
    // low zoom, and they must never displace a pin); the per-camera minimum zoom does all the thinning.
    map.addLayer({
      id: L_CAMS,
      type: 'symbol',
      source: SRC_CAMS,
      filter: ['<=', ['get', 'mz'], ['zoom']],
      layout: {
        'icon-image': ['get', 'icon'],
        'icon-size': ['interpolate', ['linear'], ['zoom'], 4, 0.8, 10, 1],
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
        'symbol-sort-key': ['get', 'key'],
      },
      paint: { 'icon-opacity': ['case', ['get', 'off'], 0.6, 1] },
    });
    map.addLayer({
      id: L_PINS,
      type: 'symbol',
      source: SRC_PINS,
      layout: {
        'icon-image': ['case', ['get', 'na'], 'mv-vane-na', ['concat', 'mv-vane-', ['to-string', ['get', 'lvl']]]],
        'icon-rotate': ['get', 'rot'],
        'icon-rotation-alignment': 'map',
        'icon-size': ['interpolate', ['linear'], ['zoom'], 4, 0.78, 9, 1],
        'icon-padding': 5,
        'text-field': this.pinText(),
        'text-font': FONT_BOLD,
        'text-size': 11.5,
        'text-line-height': 1.15,
        'text-variable-anchor': ['left', 'right', 'top', 'bottom'],
        'text-radial-offset': 1.35,
        'text-justify': 'auto',
        'text-padding': 3,
        'symbol-sort-key': ['get', 'key'],
      },
      paint: {
        'text-color': t.text,
        'text-halo-color': rgba(t.bg, 0.92),
        'text-halo-width': 1.6,
      },
    });
    // State DOT road events. Placed after the wind pins (so they win collisions with them) and before the
    // place labels (which win over everything). Collision + per-feature min zoom thin dozens of lane closures
    // down to the serious / in-effect ones at route zoom.
    map.addLayer({
      id: L_ROADS,
      type: 'symbol',
      source: SRC_ROADS,
      filter: ['<=', ['get', 'mz'], ['zoom']],
      layout: {
        'icon-image': ['get', 'icon'],
        'icon-size': ['interpolate', ['linear'], ['zoom'], 4, 0.7, 9, 0.9],
        'icon-padding': 3,
        // Layout is evaluated at whole tile zooms, so this switches on from zoom 9.
        'text-field': ['step', ['zoom'], '', 9, ['get', 'label']],
        'text-font': FONT_BOLD,
        'text-size': 11,
        'text-variable-anchor': ['left', 'right', 'top', 'bottom'],
        'text-radial-offset': 1.25,
        'text-justify': 'auto',
        'text-max-width': 9,
        'text-optional': true,
        'symbol-sort-key': ['get', 'key'],
      },
      paint: {
        // Scheduled but not in effect when you pass: present, but clearly secondary.
        'icon-opacity': ['case', ['get', 'inactive'], 0.42, 1],
        'text-opacity': ['case', ['get', 'inactive'], 0.5, 1],
        'text-color': t.text,
        'text-halo-color': rgba(t.bg, 0.92),
        'text-halo-width': 1.6,
      },
    });
    // Later symbol layers are placed first, so these labels have priority over the pins beneath them.
    map.addLayer({
      id: L_PLACES,
      type: 'symbol',
      source: SRC_PLACES,
      layout: {
        'icon-image': ['concat', 'mv-place-', ['get', 'kind']],
        'icon-allow-overlap': true,
        'icon-padding': 8,
        'text-field': ['get', 'label'],
        'text-font': FONT_BOLD,
        'text-size': 12,
        'text-transform': 'uppercase',
        'text-letter-spacing': 0.08,
        'text-variable-anchor': ['right', 'left', 'bottom', 'top'],
        'text-radial-offset': 1.1,
        'text-justify': 'auto',
        'text-allow-overlap': true,
        'text-padding': 4,
        'symbol-sort-key': ['get', 'order'],
      },
      paint: {
        'text-color': ['match', ['get', 'kind'], 'stop', t.accent, t.text],
        'text-halo-color': t.bg,
        'text-halo-width': 2,
      },
    });
  }

  private pinText(): ExpressionSpecification {
    return pinTextField(this.layers, { dim: this.theme.textDim, precip: this.theme.precip }) as ExpressionSpecification;
  }

  private drivenGradient(p: number): ExpressionSpecification {
    const [r, g, b] = hexToRgb(this.theme.hz[0]);
    const done = `rgba(${r},${g},${b},1)`;
    const clear = `rgba(${r},${g},${b},0)`;
    // Everything before `p` along the line is repainted in the neutral "done" colour; p = 0 leaves it all bright.
    return ['step', ['line-progress'], done, Math.min(1, Math.max(0, p)), clear];
  }

  /* ------------------------------------------------------------ data apply */

  private setData(id: string, data: GeoJSON.GeoJSON): void {
    (this.map.getSource(id) as GeoJSONSource | undefined)?.setData(data);
  }

  private applyTimeline(): void {
    const map = this.map;
    const tl = this.timeline;
    this.hideHover();
    this.vehicleDirty = true;
    this.lastProgress = -1;
    this.validKey = '';

    if (!tl || tl.path.coords.length < 2) {
      this.pathIndex = null;
      this.routeSig = '';
      this.vehicle = null;
      this.setData(SRC_ROUTE, EMPTY_FC);
      this.setData(SRC_PLACES, EMPTY_FC);
      if (this.vehicleShown) {
        this.vehicleMarker.remove();
        this.vehicleShown = false;
      }
      this.applyHazards();
      this.applyAlerts();
      this.applyPins();
      return;
    }

    this.pathIndex = buildPathIndex(tl);
    const coords = tl.path.coords;
    // Origin, destination and stops are GL symbols (not DOM markers) so their labels take part in label
    // collision with the forecast pins: place names always win, and a pin that would sit on one is dropped.
    const place = (kind: string, label: string, lngLat: [number, number], order: number): GeoJSON.Feature => ({
      type: 'Feature',
      properties: { kind, label, order },
      geometry: { type: 'Point', coordinates: lngLat },
    });
    this.setData(SRC_PLACES, {
      type: 'FeatureCollection',
      features: [
        place('origin', shortLabel(tl.plan.origin.label), coords[0], 0),
        place('destination', shortLabel(tl.plan.destination.label), coords[coords.length - 1], 1),
        ...tl.stops.map((stop, i) => place('stop', stopLabel(stop), [stop.lng, stop.lat], 2 + i)),
      ],
    });

    if (!this.vehicleShown) {
      this.vehicleMarker.setLngLat(coords[0]).addTo(map);
      this.vehicleShown = true;
    }

    // Geometry-dependent work only when the road itself changed; a new departure time keeps the camera put.
    const sig = routeSignature(tl);
    if (sig !== this.routeSig) {
      const first = this.routeSig === '';
      this.routeSig = sig;
      this.setData(SRC_ROUTE, routeFeature(tl));
      if (!this.follow || this.followSuspended || first) this.fitRoute(first ? 0 : 900);
    }
    this.applyHazards();
    this.applyAlerts();
    this.applyPins();
  }

  /** Bring the whole route into view (the "zoom to route" button). Pauses the follow camera if it is on. */
  zoomToRoute(): void {
    if (!this.timeline) return;
    if (this.follow && !this.followSuspended) {
      this.followSuspended = true;
      this.syncRecenter();
    }
    this.fitRoute(700);
  }

  private fitRoute(duration: number): void {
    const b = this.timeline && pathBounds(this.timeline);
    if (!b) return;
    // On a phone-sized map the layer toggles float along the top; elsewhere the panels are covered by the insets.
    const padding = this.narrow
      ? { left: 28, right: 28, top: 64, bottom: this.insetBottom + 60 }
      : { left: this.insetLeft + 56, bottom: this.insetBottom + 56, top: 72, right: 72 };
    this.userMoved = false;
    this.map.fitBounds(b, {
      padding,
      maxZoom: 11,
      duration,
    });
  }

  private applyHazards(): void {
    this.setData(SRC_HAZARD, this.timeline ? hazardFeatures(this.timeline, this.hazards) : EMPTY_FC);
  }

  private applyPins(): void {
    this.setData(SRC_PINS, this.timeline ? forecastPinFeatures(this.timeline, this.routeWeather) : EMPTY_FC);
  }

  private applyRoads(): void {
    this.roadById = new Map();
    const features: GeoJSON.Feature[] = [];
    for (const ev of this.roadEvents) {
      if (!Number.isFinite(ev.lat) || !Number.isFinite(ev.lng)) continue;
      this.roadById.set(ev.id, ev);
      const title = ev.title.length > 30 ? `${ev.title.slice(0, 29)}…` : ev.title;
      features.push({
        type: 'Feature',
        properties: {
          id: ev.id,
          // Dashed "reported now" plate unless the event is scheduled and covers your arrival.
          icon: roadIconId(ev.kind, ev.severity, ev.activeAtEta === true ? 'solid' : 'now'),
          inactive: ev.activeAtEta === false,
          key: roadPriority(ev),
          mz: roadMinZoom(ev),
          label: title,
        },
        geometry: { type: 'Point', coordinates: [ev.lng, ev.lat] },
      });
    }
    this.setData(SRC_ROADS, { type: 'FeatureCollection', features });
  }

  private applyCameras(): void {
    this.camById = new Map();
    const minZoom = cameraMinZooms(this.cameras, this.hazards, this.roadEvents);
    const features: GeoJSON.Feature[] = [];
    for (const cam of this.cameras) {
      if (!Number.isFinite(cam.lat) || !Number.isFinite(cam.lng)) continue;
      this.camById.set(cam.id, cam);
      const active = cam.id === this.activeCameraId;
      const mz = active ? 0 : (minZoom.get(cam.id) ?? 10);
      features.push({
        type: 'Feature',
        properties: {
          id: cam.id,
          icon: active ? CAM_ICON_ACTIVE : cam.inService ? CAM_ICON : CAM_ICON_OFF,
          off: !cam.inService && !active,
          mz,
          key: active ? 99 : -mz, // overlapping icons draw in this order: coarser-level cameras and the open one on top
        },
        geometry: { type: 'Point', coordinates: [cam.lng, cam.lat] },
      });
    }
    this.setData(SRC_CAMS, { type: 'FeatureCollection', features });
  }

  private applyAlerts(): void {
    const map = this.map;
    for (const m of this.alertMarkers) m.remove();
    this.alertMarkers = [];
    const tl = this.timeline;
    if (!tl || !this.alerts.length) {
      this.setData(SRC_ALERT, EMPTY_FC);
      return;
    }
    const runs = alertRuns(tl, this.alerts);
    this.setData(SRC_ALERT, alertFeatures(tl, runs));
    if (!this.layers.alerts) return;

    // One badge per stretch: alerts whose affected runs overlap are stacked behind a single badge + count.
    const byIndex = new Map<number, AlertRun[]>();
    let group: AlertRun[] = [];
    let groupEnd = -1;
    const flush = () => {
      if (!group.length) return;
      const lead = [...group].sort((a, b) => Number(b.alert.overlapsTrip) - Number(a.alert.overlapsTrip) || b.level - a.level)[0];
      byIndex.set(lead.midIndex, group);
    };
    for (const run of [...runs].sort((a, b) => a.startIndex - b.startIndex)) {
      if (group.length && run.startIndex <= groupEnd) {
        group.push(run);
        groupEnd = Math.max(groupEnd, run.endIndex);
      } else {
        flush();
        group = [run];
        groupEnd = run.endIndex;
      }
    }
    flush();
    for (const [index, list] of byIndex) {
      const sample = tl.samples[index];
      if (!sample) continue;
      list.sort((a, b) => Number(b.alert.overlapsTrip) - Number(a.alert.overlapsTrip) || b.level - a.level);
      const top = list[0];
      const badge = alertBadge(top.level, top.alert.overlapsTrip, list.length, `${top.alert.event}. Jump to this stretch.`);
      const seek = () => {
        this.getOnSeek()?.(sample.etaUtcMs);
        this.hideHover();
      };
      const show = (pin: boolean) => {
        const tz = sampleTimezone(tl, this.routeWeather?.samples[index]);
        this.hoverSource = 'marker';
        const content = alertPopup(top.alert, tz, list.length - 1, pin && this.getOnSeek() ? seek : null);
        this.popup.setLngLat([sample.lng, sample.lat]).setDOMContent(content).addTo(map);
        this.setPinned(pin);
      };
      const hover = () => {
        if (!this.pinned && !this.touchRecent) show(false);
      };
      const hide = () => {
        if (this.hoverSource === 'marker' && !this.pinned) this.hidePopup();
      };
      badge.addEventListener('mouseenter', hover);
      badge.addEventListener('focus', hover);
      badge.addEventListener('mouseleave', hide);
      badge.addEventListener('blur', hide);
      badge.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (this.touchRecent) {
          show(true); // tap: open the popup; seeking takes the explicit button inside it
          return;
        }
        show(false);
        this.getOnSeek()?.(sample.etaUtcMs);
      });
      this.alertMarkers.push(new Marker({ element: badge, anchor: 'bottom', offset: [0, -12] }).setLngLat([sample.lng, sample.lat]).addTo(map));
    }
  }

  private applyLayers(): void {
    const map = this.map;
    const vis = (id: string, on: boolean) => {
      if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
    };
    vis(L_ALERT, this.layers.alerts);
    vis(L_ROADS, this.layers.roads !== false);
    vis(L_CAMS, this.layers.cameras !== false);
    // Pins are the route-aligned fallback for the forecast layers, so they follow the wind/gust switches.
    vis(L_PINS, this.layers.wind || this.layers.gusts);
    if (map.getLayer(L_PINS)) map.setLayoutProperty(L_PINS, 'text-field', this.pinText());
    this.applyAlerts();
    this.fieldKey = ''; // force a raster redraw with the new switches
  }

  private get fieldId(): string {
    return FIELD_IDS[this.fieldSlot];
  }

  private removeField(id: string): void {
    const map = this.map;
    if (map.getLayer(id)) map.removeLayer(id);
    if (map.getSource(id)) map.removeSource(id);
  }

  /**
   * A new grid arrived (or none). Grids now change box and resolution as the user pans and zooms, so the swap
   * must be seamless: the old grid's layer stays on screen until the new one has drawn, and wind particles are
   * left alone (those outside the new grid die off on their own, the rest carry on over the new field).
   */
  private applyGrid(): void {
    const map = this.map;
    // Only one stale layer at a time: anything older goes now.
    if (this.staleField) this.removeField(this.staleField.id);
    this.staleField = null;
    const hadVisible = this.fieldVisible && !!map.getLayer(this.fieldId);
    const oldId = this.fieldId;
    this.frame = null;
    this.fieldTex = null;
    this.fieldKey = '';
    this.fieldVisible = false;
    this.validKey = '';
    this.bannerKey = '?';

    this.cellDist = null;
    this.cellDistKey = '';
    this.cellTimes = null;
    this.compositeDirty = true;
    this.compositeAt = 0; // recompute on the very next frame, not after the drag throttle

    const grid = this.grid;
    const usable = !!grid && grid.lats.length > 0 && grid.lngs.length > 0 && grid.timesUtcMs.length > 0;
    if (usable && grid) {
      try {
        this.frame = new GridFrame(grid);
        this.fieldTex = new FieldTexture(this.frame, this.theme);
      } catch (err) {
        console.warn('[MapView] forecast grid could not be rendered', err);
        this.frame = null;
        this.fieldTex = null;
      }
    }
    if (!this.frame || !this.fieldTex) {
      this.removeField(oldId);
      this.particles.reset();
      return;
    }
    if (hadVisible) this.staleField = { id: oldId, frames: 0 };
    else this.removeField(oldId);
    this.fieldSlot = 1 - this.fieldSlot;
    const id = this.fieldId;
    this.removeField(id);
    map.addSource(id, { type: 'canvas', canvas: this.fieldTex.canvas, coordinates: this.fieldTex.coordinates, animate: false });
    map.addLayer(
      {
        id,
        type: 'raster',
        source: id,
        layout: { visibility: 'none' },
        paint: { 'raster-opacity': 0.92, 'raster-fade-duration': 0, 'raster-resampling': 'linear' },
      },
      // Above the outgoing field; below radar (when present) and the roads.
      map.getLayer(RADAR_LAYER_ID) ? RADAR_LAYER_ID : (firstRoadLayerId(map.getStyle()) ?? L_GLOW),
    );
  }

  /* ------------------------------------------------------------ frame loop */

  private tick = (now: number): void => {
    if (this.destroyed) return;
    this.raf = requestAnimationFrame(this.tick);
    const dt = this.lastNow ? now - this.lastNow : 16;
    if (!this.ready) {
      this.lastNow = now;
      return;
    }
    // Live tracking with nobody touching the screen: run everything at a quarter of the frame rate.
    this.frameNo++;
    if (this.gps && now - this.lastInputAt > IDLE_MS && this.frameNo % IDLE_FRAME_DIVISOR !== 0) return;
    this.lastNow = now;
    const t = this.simTimeRef.current;

    this.tickVehicle(t, now);
    this.tickRadar(t);
    this.tickField(t, now);
    this.tickWind(dt);
    this.tickLegend(t);
  };

  private tickVehicle(t: number, now: number): void {
    const tl = this.timeline;
    if (!tl || !this.pathIndex) return;
    if (t !== this.lastVehicleT || this.vehicleDirty) {
      this.lastVehicleT = t;
      this.vehicleDirty = false;
      const v = vehicleAt(tl, t);
      this.vehicle = v;
      // The driven / ahead split always follows the clock (the shell keeps it aligned with real progress).
      const p = progressAtDist(tl, this.pathIndex, v.distM);
      if (Math.abs(p - this.lastProgress) > 1.5e-5) {
        this.lastProgress = p;
        this.map.setPaintProperty(L_DRIVEN, 'line-gradient', this.drivenGradient(p));
      }
      if (!this.gps) {
        if (Number.isFinite(v.lng) && Number.isFinite(v.lat)) this.placeMarker([v.lng, v.lat]);
        this.turnMarker(v.bearingDeg);
        if (this.vehicleRoot.dataset.phase !== v.phase) this.vehicleRoot.dataset.phase = v.phase;
      }
    }
    if (this.gps && this.gpsTo && this.gpsFrom) {
      // Real position: exactly where the fix is, gliding from the previous fix over the time between them.
      const k = this.gpsAnimMs > 0 ? Math.min(1, (now - this.gpsAnimStart) / this.gpsAnimMs) : 1;
      const at: [number, number] = [
        this.gpsFrom[0] + (this.gpsTo[0] - this.gpsFrom[0]) * k,
        this.gpsFrom[1] + (this.gpsTo[1] - this.gpsFrom[1]) * k,
      ];
      if (!this.markerAt || at[0] !== this.markerAt[0] || at[1] !== this.markerAt[1]) this.placeMarker(at);
      const moving = (this.gps.speedMps ?? 0) > GPS_HEADING_MIN_MPS;
      // Device heading while moving; otherwise the last heading, or the route's bearing if there never was one.
      this.turnMarker(Number.isFinite(this.gpsHeading) ? this.gpsHeading : (this.vehicle?.bearingDeg ?? NaN));
      const phase = this.gps.speedMps == null ? (this.vehicle?.phase ?? 'driving') : moving ? 'driving' : 'stopped';
      if (this.vehicleRoot.dataset.phase !== phase) this.vehicleRoot.dataset.phase = phase;
    }
    this.tickFollow(now);
  }

  private placeMarker(at: [number, number]): void {
    this.markerAt = at;
    this.vehicleMarker.setLngLat(at);
  }

  /** Turn the glyph the short way round, easing so vertex-to-vertex bearing jitter does not twitch. */
  private turnMarker(bearingDeg: number): void {
    if (!Number.isFinite(bearingDeg)) return;
    if (!Number.isFinite(this.shownBearing)) this.shownBearing = bearingDeg;
    const delta = ((bearingDeg - this.shownBearing + 540) % 360) - 180;
    if (Math.abs(delta) < 0.05) return;
    this.shownBearing += Math.abs(delta) > 120 ? delta : delta * 0.25;
    this.vehicleRot.style.transform = `rotate(${this.shownBearing.toFixed(1)}deg)`;
  }

  /**
   * Chase camera. While following, the vehicle is held at the centre of the panel-free area with an exact
   * per-frame jump (no lag at any playback rate). When it is suddenly far away (seek, re-centre, the end of
   * a zoom gesture) the offset is eased out over CATCH_MS while still tracking the moving vehicle, instead of
   * easing towards a position that is already stale.
   */
  private tickFollow(now: number): void {
    const at = this.markerAt;
    if (!this.follow || this.followSuspended || !at || this.easing) return;
    const map = this.map;
    if (map.isZooming() || map.dragPan.isActive()) {
      this.catchFrom = null; // never fight a gesture in progress
      return;
    }
    const p = map.project(at);
    const c = this.safeCenter();
    let dx = p.x - c.x;
    let dy = p.y - c.y;
    if (this.catchFrom) {
      const k = Math.min(1, (now - this.catchStart) / CATCH_MS);
      const remaining = Math.pow(1 - k, 3);
      dx -= this.catchFrom.x * remaining;
      dy -= this.catchFrom.y * remaining;
      if (k >= 1) this.catchFrom = null;
    } else if (Math.hypot(dx, dy) > 8) {
      this.catchFrom = { x: dx, y: dy };
      this.catchStart = now;
      return;
    }
    if (Math.hypot(dx, dy) < 0.5) return;
    const { w, h } = this.size();
    map.jumpTo({ center: map.unproject([w / 2 + dx, h / 2 + dy]) });
  }

  private tickField(t: number, now: number): void {
    const frame = this.frame;
    const tex = this.fieldTex;
    if (!frame || !tex) return;
    const tl = this.timeline;
    const composite = !!this.layers.composite && !!tl && tl.path.coords.length > 1;
    if (composite !== this.compositeOn) {
      this.compositeOn = composite;
      this.compositeDirty = true;
    }
    if (composite && tl) {
      // Still picture: recomputed only when the timeline or grid changes, and rate-limited so dragging the
      // departure time (many timelines a second) costs a few hundred time lookups at most ~10x a second.
      if (this.compositeDirty && now - this.compositeAt >= COMPOSITE_MIN_MS) {
        this.compositeDirty = false;
        this.compositeAt = now;
        const key = routeSignature(tl);
        if (!this.cellDist || key !== this.cellDistKey) {
          this.cellDist = cellRouteDistances(frame.grid, tl);
          this.cellDistKey = key;
          this.cellTimes = new Float64Array(this.cellDist.length);
        }
        frame.updateComposite(cellArrivalTimes(tl, this.cellDist, this.cellTimes!));
      }
    } else {
      frame.update(t);
    }
    const map = this.map;
    const precipOn = this.layers.precip && !this.radarDrawn;
    const want = frame.inCoverage && (precipOn || this.layers.gusts);
    const id = this.fieldId;
    if (want !== this.fieldVisible && map.getLayer(id)) {
      this.fieldVisible = want;
      map.setLayoutProperty(id, 'visibility', want ? 'visible' : 'none');
    }
    if (!want) {
      // Nothing to draw from the new grid (out of coverage, layers off): the old picture must not linger.
      if (this.staleField) {
        this.removeField(this.staleField.id);
        this.staleField = null;
      }
      return;
    }
    const key = `${frame.version}|${precipOn}|${this.layers.gusts}`;
    // Re-rasterise only when forecast time moved enough to change the picture, and at most ~20x a second.
    // Also bounded by its own cost: a big grid that takes 20 ms to draw is redrawn at most every 80 ms, so
    // rasterising never takes more than about a quarter of the frame budget during fast playback.
    if (key !== this.fieldKey && now - this.fieldRenderedAt > Math.max(48, this.fieldRenderMs * 4)) {
      this.fieldKey = key;
      this.fieldRenderedAt = now;
      const t0 = performance.now();
      tex.render(frame, { precip: precipOn, gusts: this.layers.gusts });
      this.fieldRenderMs = performance.now() - t0;
      this.fieldUploads = 2;
    }
    const src = map.getSource(id) as CanvasSource | undefined;
    if (!src) return;
    if (this.fieldUploads > 0 && typeof src.play === 'function') {
      // animate:false sources only re-read the canvas inside pause(); play() schedules the repaint.
      // If the source has no tiles yet (just added, or off-screen) the upload stays pending until it does.
      if (Object.keys(src.tiles).length > 0) {
        src.play();
        src.pause();
        this.fieldUploads--;
      }
    }
    // The new grid is drawn and uploaded: after a couple of painted frames the previous one can go.
    if (this.staleField && this.fieldUploads === 0 && this.fieldKey !== '' && ++this.staleField.frames > 2) {
      this.removeField(this.staleField.id);
      this.staleField = null;
    }
  }

  /**
   * Live radar rule: drawn only when switched on, not in composite view, and only while the sim clock is
   * within an hour of the real present. Otherwise it is hidden and the legend says why.
   */
  private tickRadar(t: number): void {
    const tl = this.timeline;
    const on = !!this.layers.radar;
    const composite = !!this.layers.composite && !!tl;
    // With no trip there is no playback clock to disagree with the present.
    const offClock = !!tl && Math.abs(t - Date.now()) > RADAR_NOW_WINDOW_MS;
    const reason = !on ? 'off' : composite ? 'composite' : offClock ? 'clock' : null;
    this.radar.setActive(reason === null);
    this.radar.tick();
    this.radarDrawn = reason === null && this.radar.status === 'on';

    const legend = this.ui.legend;
    if (!legend) return;
    const state = reason === 'off' ? 'off' : reason ? 'hidden' : this.radar.status === 'error' ? 'error' : this.radar.status === 'on' ? 'on' : 'loading';
    if (legend.dataset.radar !== state) legend.dataset.radar = state;
    if (!this.ui.radar || state === 'off') return;

    const cursor = this.vehicle ? Math.round(this.vehicle.sampleCursor) : 0;
    const tz = this.routeWeather?.samples[cursor]?.timezone || tl?.plan.origin.timezone || DEFAULT_TZ;
    const key = `${state}|${reason}|${this.radar.version}|${tz}`;
    if (key === this.radarKey) return;
    this.radarKey = key;
    let text: string;
    if (reason === 'clock') text = 'Radar hidden: clock is more than an hour from now.';
    else if (reason === 'composite') text = 'Radar hidden in composite view.';
    else if (state === 'error') text = 'Radar unavailable.';
    else if (state === 'loading') text = 'Loading…';
    else if (this.radar.observedMs != null) text = `${fmtClock(this.radar.observedMs, tz)} ${tzAbbrev(this.radar.observedMs, tz)}`;
    else text = `Fetched ${fmtClock(this.radar.fetchedMs ?? Date.now(), tz)}`;
    this.ui.radar.textContent = text;
  }

  private tickWind(dt: number): void {
    const on = this.layers.wind && !!this.frame;
    if (on && this.frame) {
      this.windActive = true;
      this.particles.frame(this.map, this.frame, dt);
    } else if (this.windActive) {
      this.windActive = false;
      this.particles.reset();
    }
  }

  private tickLegend(t: number): void {
    const tl = this.timeline;
    const frame = this.frame;
    const gridLoading = this.gridStatus === 'loading';
    const drawable = !!frame && frame.validCells > 0;
    // Loading wins over every "nothing here" state; real empty / failed states only show once loading is over.
    const state: LegendState =
      (gridLoading && !drawable) || (this.forecastLoading && (!tl || (!frame && this.gridStatus === 'idle')))
        ? 'loading'
        : !tl
          ? 'idle'
          : !frame
            ? 'nogrid'
            : !frame.inCoverage
              ? 'nocover'
              : frame.validCells === 0
                ? 'nodata'
                : this.compositeOn
                  ? 'composite'
                  : 'ok';
    if (state !== this.legendState) {
      this.legendState = state;
      this.validKey = '';
      this.bannerKey = '?';
      if (this.ui.legend) this.ui.legend.dataset.state = state;
    }
    if (this.ui.legend) {
      const mode = this.compositeOn ? 'composite' : 'clock';
      if (this.ui.legend.dataset.mode !== mode) this.ui.legend.dataset.mode = mode;
      // A grid is on screen and a newer one is on its way: keep drawing, just show a small spinner.
      const refreshing = String(gridLoading && drawable);
      if (this.ui.legend.dataset.refreshing !== refreshing) this.ui.legend.dataset.refreshing = refreshing;
      const partial = String(this.compositeOn && !!frame && frame.uncoveredCells > 0);
      if (this.ui.legend.dataset.partial !== partial) this.ui.legend.dataset.partial = partial;
    }
    const cursor = this.vehicle ? Math.round(this.vehicle.sampleCursor) : 0;
    const tz = this.routeWeather?.samples[cursor]?.timezone || tl?.plan.origin.timezone || DEFAULT_TZ;

    if (this.ui.valid) {
      const key =
        state === 'composite' && tl ? `c|${tl.departUtcMs}|${tl.arriveUtcMs}` : `${state}|${this.gridStatus}|${Math.floor(t / 60000)}|${tz}`;
      if (key !== this.validKey) {
        this.validKey = key;
        if (state === 'composite' && tl) {
          const from = fmtLocal(tl.departUtcMs, tl.plan.origin.timezone || DEFAULT_TZ, false);
          const to = fmtLocal(tl.arriveUtcMs, tl.plan.destination.timezone || tl.plan.origin.timezone || DEFAULT_TZ);
          this.ui.valid.textContent = `Each point at your arrival time: ${from} to ${to}`;
        } else {
          this.ui.valid.textContent =
            state === 'ok'
              ? fmtLocal(t, tz)
              : state === 'nogrid' && this.gridStatus === 'error'
                ? 'Map forecast failed to load'
                : VALID_TEXT[state as keyof typeof VALID_TEXT];
        }
      }
    }
    if (this.ui.banner) {
      let text = '';
      if (state === 'nocover' && frame && this.compositeOn) {
        const range = `${fmtLocal(frame.coverageStartMs, tz, false)} to ${fmtLocal(frame.coverageEndMs, tz)}`;
        text = `No forecast for this trip. Covers ${range}.`;
      } else if (state === 'nocover' && frame) {
        const range = `${fmtLocal(frame.coverageStartMs, tz, false)} to ${fmtLocal(frame.coverageEndMs, tz)}`;
        text = `No forecast for this time. Covers ${range}.`;
      } else if (state === 'nodata' && frame) {
        text = describeGridFailure(frame.grid.meta.source);
        if (this.ui.fail && this.ui.fail.textContent !== text) this.ui.fail.textContent = text;
      }
      if (text !== this.bannerKey) {
        this.bannerKey = text;
        this.ui.banner.textContent = text;
        this.ui.banner.hidden = text === '';
      }
    }
  }

  /* ----------------------------------------------------------- interaction */

  private onDragStart = (): void => {
    this.userMoved = true;
    // A deliberate pan while following hands the camera back to the user until they ask for it again.
    if (this.follow && !this.followSuspended) {
      this.followSuspended = true;
      this.syncRecenter();
    }
  };

  private onMoveEnd = (): void => {
    this.easing = false;
    this.scheduleViewChange();
  };

  /**
   * Tell the shell what is visible so it can load the forecast for that area. Debounced after the map settles.
   * The follow camera ends a "move" every frame, so while following this fires only every few seconds or once
   * the view has shifted by a quarter of its width.
   */
  private scheduleViewChange(): void {
    if (!this.getOnViewChange()) return;
    if (this.follow && !this.followSuspended && this.viewSentCenter) {
      const b = this.map.getBounds();
      const c = this.map.getCenter();
      const moved = Math.abs(c.lng - this.viewSentCenter[0]) / Math.max(1e-9, b.getEast() - b.getWest());
      const movedY = Math.abs(c.lat - this.viewSentCenter[1]) / Math.max(1e-9, b.getNorth() - b.getSouth());
      if (performance.now() - this.viewSentAt < VIEW_FOLLOW_MS && moved < 0.25 && movedY < 0.25) return;
      this.emitViewChange();
      return;
    }
    clearTimeout(this.viewTimer);
    this.viewTimer = setTimeout(this.emitViewChange, VIEW_DEBOUNCE_MS);
  }

  private emitViewChange = (): void => {
    const cb = this.getOnViewChange();
    if (!cb || this.destroyed) return;
    const b = this.map.getBounds();
    const c = this.map.getCenter();
    const view: MapViewBounds = {
      south: +b.getSouth().toFixed(4),
      west: +b.getWest().toFixed(4),
      north: +b.getNorth().toFixed(4),
      east: +b.getEast().toFixed(4),
      zoom: +this.map.getZoom().toFixed(2),
    };
    const key = `${view.south}|${view.west}|${view.north}|${view.east}|${view.zoom}`;
    this.viewSentAt = performance.now();
    this.viewSentCenter = [c.lng, c.lat];
    if (key === this.viewKey) return;
    this.viewKey = key;
    cb(view);
  };

  private onRecenter = (): void => {
    this.followSuspended = false;
    this.syncRecenter();
  };

  private syncRecenter(): void {
    if (this.ui.recenter) this.ui.recenter.hidden = !(this.follow && this.followSuspended);
  }

  /** Road event marker under the pointer, if any. */
  private roadAt(e: MapMouseEvent, reach: number): RoadEvent | null {
    const map = this.map;
    if (!map.getLayer(L_ROADS)) return null;
    const { x, y } = e.point;
    const hits = map.queryRenderedFeatures(
      [
        [x - reach, y - reach],
        [x + reach, y + reach],
      ],
      { layers: [L_ROADS] },
    );
    const id = hits[0]?.properties?.id;
    return typeof id === 'string' ? (this.roadById.get(id) ?? null) : null;
  }

  /** Traffic camera marker under the pointer, if any. */
  private cameraAt(e: MapMouseEvent, reach: number): RoadCamera | null {
    const map = this.map;
    if (!map.getLayer(L_CAMS)) return null;
    const { x, y } = e.point;
    const hits = map.queryRenderedFeatures(
      [
        [x - reach, y - reach],
        [x + reach, y + reach],
      ],
      { layers: [L_CAMS] },
    );
    // Several can fall inside a finger-sized box: take the one nearest the pointer.
    let best: RoadCamera | null = null;
    let bestD = Infinity;
    for (const hit of hits) {
      const cam = typeof hit.properties?.id === 'string' ? this.camById.get(hit.properties.id) : undefined;
      if (!cam) continue;
      const p = map.project([cam.lng, cam.lat]);
      const d = Math.hypot(p.x - x, p.y - y);
      if (d < bestD) {
        bestD = d;
        best = cam;
      }
    }
    return best;
  }

  /** Hover tooltip for a camera. Clicking opens the image in the shell; it never moves the clock. */
  private showCamera(cam: RoadCamera): void {
    this.hoverIndex = -1;
    this.hoverRoadId = null;
    this.hoverCamId = cam.id;
    this.hoverSource = 'map';
    this.map.getCanvas().style.cursor = 'pointer';
    this.setData(SRC_HOVER, EMPTY_FC);
    this.popup.setLngLat([cam.lng, cam.lat]).setDOMContent(cameraTooltip(cam, !!this.getOnCameraOpen())).addTo(this.map);
    this.setPinned(false);
  }

  /** Route sample under the pointer: a forecast pin if one is hit, else the nearest sample to the route point. */
  private sampleAt(e: MapMouseEvent, reach: number): number {
    const tl = this.timeline;
    if (!tl || !tl.samples.length) return -1;
    const map = this.map;
    const { x, y } = e.point;
    const layers = [L_PINS, L_HIT].filter((id) => map.getLayer(id));
    if (!layers.length) return -1;
    const hits = map.queryRenderedFeatures(
      [
        [x - reach, y - reach],
        [x + reach, y + reach],
      ],
      { layers },
    );
    if (!hits.length) return -1;
    const pin = hits.find((f) => f.layer.id === L_PINS);
    if (pin && typeof pin.properties?.i === 'number') return pin.properties.i;
    const i = nearestSampleIndex(tl, e.lngLat.lat, e.lngLat.lng);
    return i >= 0 && i < tl.samples.length ? i : -1;
  }

  private onMouseMove = (e: MapMouseEvent): void => {
    // Taps synthesise mouse events; a pinned popup is only dismissed deliberately.
    if (!this.ready || this.pinned || this.touchRecent) return;
    const road = this.roadAt(e, MOUSE_REACH);
    if (road) {
      if (road.id !== this.hoverRoadId) this.showRoad(road, false);
      return;
    }
    const cam = this.cameraAt(e, MOUSE_REACH);
    if (cam) {
      if (cam.id !== this.hoverCamId) this.showCamera(cam);
      return;
    }
    const i = this.sampleAt(e, MOUSE_REACH);
    if (i < 0) {
      if (this.hoverSource === 'map') this.hideHover();
      return;
    }
    if (i === this.hoverIndex && this.hoverSource === 'map' && !this.hoverRoadId && !this.hoverCamId) return;
    this.showSample(i, false);
  };

  private onMouseOut = (): void => {
    if (this.hoverSource === 'map' && !this.pinned) this.hideHover();
  };

  /**
   * Mouse: hover shows the popup, a click seeks. Touch: a tap only opens the popup (with a ~40 px target);
   * seeking needs the button inside it, so a stray tap while panning can never jump the clock.
   */
  private onClick = (e: MapMouseEvent): void => {
    if (!this.ready) return;
    const touch = this.touchRecent;
    const road = this.roadAt(e, touch ? TOUCH_REACH : MOUSE_REACH);
    if (road) {
      this.showRoad(road, touch);
      if (!touch) this.getOnSeek()?.(road.etaUtcMs);
      return;
    }
    const cam = this.cameraAt(e, touch ? TOUCH_REACH : MOUSE_REACH);
    if (cam) {
      // Opening the image is the action, with mouse or finger: no popup step and no clock change.
      this.hideHover();
      this.getOnCameraOpen()?.(cam.id);
      return;
    }
    const i = this.sampleAt(e, touch ? TOUCH_REACH : MOUSE_REACH);
    if (i < 0) {
      if (this.hoverSource === 'map' || this.pinned) this.hideHover();
      return;
    }
    if (touch) {
      this.showSample(i, true);
      return;
    }
    this.showSample(i, false);
    const sample = this.timeline?.samples[i];
    if (sample) this.getOnSeek()?.(sample.etaUtcMs);
  };

  private showRoad(ev: RoadEvent, pin: boolean): void {
    const tl = this.timeline;
    this.hoverIndex = -1;
    this.hoverCamId = null;
    this.hoverRoadId = ev.id;
    this.hoverSource = 'map';
    this.map.getCanvas().style.cursor = 'pointer';
    this.setData(SRC_HOVER, EMPTY_FC);
    const tz = (tl && sampleTimezone(tl, this.routeWeather?.samples[ev.sampleIndex])) || DEFAULT_TZ;
    const onSeek = this.getOnSeek();
    const seek = !onSeek
      ? null
      : pin
        ? () => {
            onSeek(ev.etaUtcMs);
            this.hideHover();
          }
        : ('hint' as const);
    this.popup.setLngLat([ev.lng, ev.lat]).setDOMContent(roadPopup(ev, tz, seek)).addTo(this.map);
    this.setPinned(pin);
  }

  private showSample(i: number, pin: boolean): void {
    const tl = this.timeline;
    const sample = tl?.samples[i];
    if (!tl || !sample) return;
    this.hoverIndex = i;
    this.hoverRoadId = null;
    this.hoverCamId = null;
    this.hoverSource = 'map';
    this.map.getCanvas().style.cursor = 'pointer';
    this.setData(SRC_HOVER, { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [sample.lng, sample.lat] } });
    const sw = this.routeWeather?.samples[i] ?? null;
    const onSeek = this.getOnSeek();
    const seek = !onSeek
      ? null
      : pin
        ? () => {
            onSeek(sample.etaUtcMs);
            this.hideHover();
          }
        : ('hint' as const);
    const content = samplePopup(tl, sample, sw, this.routeWeather ? 'ready' : 'pending', seek);
    this.popup.setLngLat([sample.lng, sample.lat]).setDOMContent(content).addTo(this.map);
    this.setPinned(pin);
  }

  /** Call after the popup is on the map: its element (and so its classes) is recreated on every open. */
  private setPinned(pin: boolean): void {
    this.pinned = pin;
    this.popup.getElement()?.classList.toggle('mv-popup--pinned', pin);
    if (pin) this.makeRoomForPopup();
  }

  /**
   * On a phone-sized map a tapped-open popup (with its button) can be taller than the space beside its anchor.
   * Slide the map so the anchor sits low in the view and the popup opens above it, fully on screen.
   */
  private makeRoomForPopup(): void {
    if (!this.narrow || (this.follow && !this.followSuspended)) return;
    const { h } = this.size();
    const at = this.popup.getLngLat();
    const y = this.map.project(at).y;
    const target = h * 0.72;
    if (Math.abs(y - target) < 24) return;
    this.map.easeTo({ center: at, offset: [0, target - h / 2], duration: 250 });
  }

  private hidePopup(): void {
    this.hoverSource = null;
    this.pinned = false;
    this.popup.remove();
  }

  private hideHover(): void {
    this.hoverIndex = -1;
    this.hoverRoadId = null;
    this.hoverCamId = null;
    this.map.getCanvas().style.cursor = '';
    if (this.ready) this.setData(SRC_HOVER, EMPTY_FC);
    this.hidePopup();
  }
}
