/** Pure helpers that turn the trip timeline + route weather into GeoJSON for the map's route layers. */
import type { Feature, FeatureCollection, LineString, Point } from 'geojson';
import type { HazardSegment, LayerState, LngLat, RouteWeather, TripTimeline, WxAlert } from '../types';
import { KPH_TO_MPH, fmtPrecip } from '../lib/format';
import { mercX, mercY } from './fieldRenderer';

export const EMPTY_FC: FeatureCollection = { type: 'FeatureCollection', features: [] };

/** Largest index i with arr[i] <= value (arr ascending); 0 if value is before the start. */
function floorIndex(arr: ArrayLike<number>, value: number): number {
  let lo = 0;
  let hi = arr.length - 1;
  if (hi < 0 || value <= arr[0]) return 0;
  if (value >= arr[hi]) return hi;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= value) lo = mid;
    else hi = mid;
  }
  return lo;
}

/**
 * MapLibre's `line-progress` is measured along the projected (Web-Mercator) line, not along the ground.
 * Over a long north-south drive those differ by several percent, so the driven/ahead split is computed
 * from cumulative mercator length rather than distM / totalDistM.
 */
export interface PathIndex {
  cumMerc: Float64Array;
  totalMerc: number;
}

export function buildPathIndex(timeline: TripTimeline): PathIndex {
  const { coords } = timeline.path;
  const cumMerc = new Float64Array(coords.length);
  let px = 0;
  let py = 0;
  for (let i = 0; i < coords.length; i++) {
    const x = mercX(coords[i][0]);
    const y = mercY(coords[i][1]);
    if (i > 0) cumMerc[i] = cumMerc[i - 1] + Math.hypot(x - px, y - py);
    px = x;
    py = y;
  }
  return { cumMerc, totalMerc: coords.length ? cumMerc[coords.length - 1] : 0 };
}

/** Fraction 0..1 of the rendered route line that lies behind a vehicle at `distM`. */
export function progressAtDist(timeline: TripTimeline, index: PathIndex, distM: number): number {
  const d = timeline.path.distM;
  if (d.length < 2 || index.totalMerc <= 0) return 0;
  const i = floorIndex(d, distM);
  const j = Math.min(d.length - 1, i + 1);
  const span = d[j] - d[i];
  const f = span > 0 ? Math.min(1, Math.max(0, (distM - d[i]) / span)) : 0;
  const m = index.cumMerc[i] + (index.cumMerc[j] - index.cumMerc[i]) * f;
  return Math.min(1, Math.max(0, m / index.totalMerc));
}

/** Coordinates of the path between two trip distances, with interpolated end points. */
export function slicePath(timeline: TripTimeline, d0: number, d1: number): LngLat[] {
  const { coords, distM } = timeline.path;
  if (coords.length < 2) return [];
  const at = (dist: number): LngLat => {
    const i = floorIndex(distM, dist);
    const j = Math.min(coords.length - 1, i + 1);
    const span = distM[j] - distM[i];
    const f = span > 0 ? Math.min(1, Math.max(0, (dist - distM[i]) / span)) : 0;
    return [coords[i][0] + (coords[j][0] - coords[i][0]) * f, coords[i][1] + (coords[j][1] - coords[i][1]) * f];
  };
  const lo = Math.max(0, Math.min(d0, d1));
  const hi = Math.min(timeline.totalDistM, Math.max(d0, d1));
  const out: LngLat[] = [at(lo)];
  const i0 = floorIndex(distM, lo) + 1;
  const i1 = floorIndex(distM, hi);
  for (let i = i0; i <= i1; i++) if (distM[i] > lo && distM[i] < hi) out.push(coords[i]);
  out.push(at(hi));
  return out;
}

export function routeFeature(timeline: TripTimeline): Feature<LineString> {
  return { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: timeline.path.coords } };
}

/** Changes only when the route geometry changes (not when departure time or pace shifts the clock). */
export function routeSignature(timeline: TripTimeline): string {
  const c = timeline.path.coords;
  if (!c.length) return 'empty';
  const a = c[0];
  const b = c[c.length - 1];
  return `${c.length}|${a[0].toFixed(4)},${a[1].toFixed(4)}|${b[0].toFixed(4)},${b[1].toFixed(4)}|${Math.round(timeline.totalDistM)}`;
}

export function pathBounds(timeline: TripTimeline): [[number, number], [number, number]] | null {
  const c = timeline.path.coords;
  if (!c.length) return null;
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  for (const [lng, lat] of c) {
    if (lng < w) w = lng;
    if (lng > e) e = lng;
    if (lat < s) s = lat;
    if (lat > n) n = lat;
  }
  return [
    [w, s],
    [e, n],
  ];
}

/**
 * Distance span "owned" by a run of samples: from halfway to the previous sample to halfway to the next,
 * so a single-sample hazard still draws as a stretch of road rather than a zero-length line.
 */
function sampleSpan(timeline: TripTimeline, startIndex: number, endIndex: number): [number, number] {
  const s = timeline.samples;
  const a = Math.max(0, Math.min(s.length - 1, startIndex));
  const b = Math.max(a, Math.min(s.length - 1, endIndex));
  const d0 = a > 0 ? (s[a - 1].distM + s[a].distM) / 2 : s[a].distM;
  const d1 = b < s.length - 1 ? (s[b].distM + s[b + 1].distM) / 2 : s[b].distM;
  return [d0, d1];
}

export function hazardFeatures(timeline: TripTimeline, hazards: HazardSegment[]): FeatureCollection<LineString> {
  const features: Feature<LineString>[] = [];
  if (timeline.samples.length < 2) return { type: 'FeatureCollection', features };
  // Low levels first so severe stretches are drawn on top where runs touch.
  for (const hz of [...hazards].sort((p, q) => p.level - q.level)) {
    if (hz.level < 1) continue;
    const [d0, d1] = sampleSpan(timeline, hz.startIndex, hz.endIndex);
    const coordinates = slicePath(timeline, d0, d1);
    if (coordinates.length < 2) continue;
    features.push({ type: 'Feature', properties: { level: hz.level, id: hz.id }, geometry: { type: 'LineString', coordinates } });
  }
  return { type: 'FeatureCollection', features };
}

export interface AlertRun {
  alert: WxAlert;
  startIndex: number;
  endIndex: number;
  /** Sample index where the badge sits. */
  midIndex: number;
  level: 1 | 2 | 3;
}

export const alertLevel = (a: WxAlert): 1 | 2 | 3 =>
  a.severity === 'Extreme' || a.severity === 'Severe' ? 3 : a.severity === 'Moderate' ? 2 : 1;

/** Contiguous runs of affected samples per alert: one badge and one halo stretch per run. */
export function alertRuns(timeline: TripTimeline, alerts: WxAlert[]): AlertRun[] {
  const runs: AlertRun[] = [];
  const n = timeline.samples.length;
  for (const alert of alerts) {
    const idx = [...new Set(alert.sampleIndices)].filter((i) => i >= 0 && i < n).sort((a, b) => a - b);
    let start = -1;
    let prev = -1;
    const flush = () => {
      if (start >= 0) runs.push({ alert, startIndex: start, endIndex: prev, midIndex: (start + prev) >> 1, level: alertLevel(alert) });
    };
    for (const i of idx) {
      if (start < 0) start = i;
      else if (i !== prev + 1) {
        flush();
        start = i;
      }
      prev = i;
    }
    flush();
  }
  return runs;
}

export function alertFeatures(timeline: TripTimeline, runs: AlertRun[]): FeatureCollection<LineString> {
  const features: Feature<LineString>[] = [];
  if (timeline.samples.length < 2) return { type: 'FeatureCollection', features };
  for (const run of [...runs].sort((p, q) => p.level - q.level)) {
    const [d0, d1] = sampleSpan(timeline, run.startIndex, run.endIndex);
    const coordinates = slicePath(timeline, d0, d1);
    if (coordinates.length < 2) continue;
    features.push({ type: 'Feature', properties: { level: run.level, active: run.alert.overlapsTrip }, geometry: { type: 'LineString', coordinates } });
  }
  return { type: 'FeatureCollection', features };
}

/** Lower = placed first when pins collide. Power-of-two decimation keeps the visible subset evenly spaced. */
function pinPriority(index: number, hazardLevel: number): number {
  let tz = 0;
  if (index === 0) tz = 5;
  else for (let v = index; (v & 1) === 0 && tz < 5; v >>= 1) tz++;
  return 5 - tz - hazardLevel * 2;
}

/**
 * One pin per route sample carrying the forecast AT THE VEHICLE'S ETA for that point (not at the sim clock).
 * This is the spec's fallback layer: it works with no grid at all.
 */
export function forecastPinFeatures(timeline: TripTimeline, routeWeather: RouteWeather | null): FeatureCollection<Point> {
  const features: Feature<Point>[] = [];
  if (!routeWeather) return { type: 'FeatureCollection', features };
  const n = Math.min(timeline.samples.length, routeWeather.samples.length);
  for (let i = 0; i < n; i++) {
    const sw = routeWeather.samples[i];
    const s = timeline.samples[i];
    const wx = sw.wx;
    const na = !wx || wx.windKph == null || wx.windDirDeg == null;
    const precip = wx?.precipMm != null && wx.precipMm >= 0.1 ? fmtPrecip(wx.precipMm).replace('/h', '') : '';
    features.push({
      type: 'Feature',
      properties: {
        i,
        na,
        lvl: sw.hazard.level,
        // Arrow art points north; rotate so it points where the wind is blowing TO.
        rot: na ? 0 : (((wx.windDirDeg as number) + 180) % 360 + 360) % 360,
        gust: wx?.gustKph != null ? Math.round(wx.gustKph * KPH_TO_MPH) : -1,
        wind: wx?.windKph != null ? Math.round(wx.windKph * KPH_TO_MPH) : -1,
        pr: precip,
        key: pinPriority(i, sw.hazard.level),
      },
      geometry: { type: 'Point', coordinates: [s.lng, s.lat] },
    });
  }
  return { type: 'FeatureCollection', features };
}

/** MapLibre `text-field` expression for the pins, depending on which layers are switched on. */
export function pinTextField(layers: LayerState, colors: { dim: string; precip: string }): unknown {
  const useGust = layers.gusts || !layers.wind;
  const value = useGust ? 'gust' : 'wind';
  const main: unknown[] = [
    'format',
    useGust ? 'G ' : 'W ',
    { 'font-scale': 0.78, 'text-color': colors.dim },
    ['case', ['<', ['get', value], 0], '--', ['to-string', ['get', value]]],
    {},
  ];
  if (layers.precip) {
    main.push(['case', ['==', ['get', 'pr'], ''], '', ['concat', '\n', ['get', 'pr']]], { 'font-scale': 0.82, 'text-color': colors.precip });
  }
  return ['case', ['get', 'na'], ['format', 'no fcst', { 'font-scale': 0.78, 'text-color': colors.dim }], main];
}
