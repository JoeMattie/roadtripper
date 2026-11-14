/**
 * Pure forecast evaluation: series -> instant, timeline -> per-sample weather, vehicle -> blended weather.
 * No I/O here. Everything is UTC ms and metric (see src/types.ts).
 */
import type {
  ForecastMeta,
  HourlySeries,
  PointForecast,
  RouteSample,
  RouteWeather,
  SampleWeather,
  TripTimeline,
  VehicleState,
  VehicleWeather,
  WxAt,
} from '../../types';
import { assessHazard } from './hazards';

const DEG = Math.PI / 180;

/* ---------------------------------------------------------------- geo/math */

/** Initial great-circle bearing from a to b, degrees clockwise from north, 0..360. */
export function bearingBetween(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const p1 = lat1 * DEG;
  const p2 = lat2 * DEG;
  const dl = (lng2 - lng1) * DEG;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (Math.atan2(y, x) / DEG + 360) % 360;
}

/** Great-circle distance in km. */
export function distanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dp = (lat2 - lat1) * DEG;
  const dl = (lng2 - lng1) * DEG;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(dl / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Interpolate two compass angles along the shorter arc. Result in 0..360. */
export function lerpAngleDeg(a: number, b: number, f: number): number {
  const d = ((((b - a) % 360) + 540) % 360) - 180;
  return (((a + d * f) % 360) + 360) % 360;
}

/**
 * Component of the wind perpendicular to the direction of travel, km/h (always >= 0).
 * `windFromDeg` is meteorological (where the wind blows from), `headingDeg` is the travel bearing.
 * A wind from dead ahead or dead astern gives 0; a wind from abeam gives the full speed.
 */
export function crosswindComponent(
  speedKph: number | null,
  windFromDeg: number | null,
  headingDeg: number | null,
): number | null {
  if (speedKph == null || windFromDeg == null || headingDeg == null) return null;
  if (Number.isNaN(speedKph) || Number.isNaN(windFromDeg) || Number.isNaN(headingDeg)) return null;
  return Math.abs(speedKph * Math.sin((windFromDeg - headingDeg) * DEG));
}

/** Linear blend that refuses to invent data: a missing endpoint only survives at weight exactly 0. */
function lerpNullable(a: number | null, b: number | null, f: number): number | null {
  if (f <= 0) return a;
  if (f >= 1) return b;
  if (a == null || b == null) return null;
  return a + (b - a) * f;
}

/* ---------------------------------------------------------------- wxAtTime */

/** Index i such that times[i] <= t < times[i + 1] (or the last index when t equals the last time). -1 if outside. */
function bracket(times: number[], t: number): number {
  const n = times.length;
  if (n === 0 || !(t >= times[0]) || t > times[n - 1]) return -1;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid;
  }
  return times[hi] <= t ? hi : lo;
}

/**
 * Forecast at an instant. Returns null when `tMs` is outside the series (no extrapolation).
 *
 * - temperature, sustained wind, gusts, visibility: linear between the two bracketing hours.
 * - wind direction: circular, along the shorter arc (350 deg -> 10 deg passes through north).
 * - precipitation, snowfall, precipitation probability: Open-Meteo reports these for the hour
 *   PRECEDING each timestamp, so the value for tMs is the bucket that contains it, i.e. the first
 *   timestamp >= tMs. They are never interpolated like instantaneous values.
 * - weather code: nearest hour.
 * - a null at either bracketing hour gives a null field (unless tMs sits exactly on the other hour).
 */
export function wxAtTime(series: HourlySeries, tMs: number): WxAt | null {
  const times = series.timesUtcMs;
  const i = bracket(times, tMs);
  if (i < 0) return null;
  const j = i + 1 < times.length ? i + 1 : i;
  const span = times[j] - times[i];
  const f = span > 0 ? (tMs - times[i]) / span : 0;
  // Accumulation bucket: (times[i], times[j]] belongs to j; an exact hit on times[i] belongs to i.
  const k = f > 0 ? j : i;
  const near = f >= 0.5 ? j : i;

  const d0 = series.windDirDeg[i];
  const d1 = series.windDirDeg[j];
  let windDirDeg: number | null;
  if (f <= 0) windDirDeg = d0;
  else if (f >= 1) windDirDeg = d1;
  else windDirDeg = d0 == null || d1 == null ? null : lerpAngleDeg(d0, d1, f);

  return {
    validUtcMs: tMs,
    tempC: lerpNullable(series.tempC[i], series.tempC[j], f),
    precipMm: series.precipMm[k],
    precipProbPct: series.precipProbPct[k],
    snowfallCm: series.snowfallCm[k],
    windKph: lerpNullable(series.windKph[i], series.windKph[j], f),
    gustKph: lerpNullable(series.gustKph[i], series.gustKph[j], f),
    windDirDeg,
    weatherCode: series.weatherCode[near],
    visibilityM: lerpNullable(series.visibilityM[i], series.visibilityM[j], f),
  };
}

/* ---------------------------------------------------- evaluateRouteWeather */

/** Travel bearing at sample i, from its neighbours. null if the neighbours coincide. */
export function sampleHeadingDeg(samples: RouteSample[], i: number): number | null {
  const a = samples[Math.max(0, i - 1)];
  const b = samples[Math.min(samples.length - 1, i + 1)];
  if (!a || !b || (a.lat === b.lat && a.lng === b.lng)) return null;
  return bearingBetween(a.lat, a.lng, b.lat, b.lng);
}

/**
 * Per-sample weather at each sample's ETA. `forecasts` is index-aligned with `timeline.samples`.
 * A sample whose forecast is missing, or whose ETA is outside coverage, gets `wx: null` and counts
 * toward `missingCount`.
 */
export function evaluateRouteWeather(
  timeline: TripTimeline,
  forecasts: (PointForecast | null)[],
  meta: ForecastMeta,
): RouteWeather {
  const samples = timeline.samples;
  const out: SampleWeather[] = new Array(samples.length);
  let missingCount = 0;
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i];
    const fc = forecasts[i] ?? null;
    const wx = fc ? wxAtTime(fc.series, sample.etaUtcMs) : null;
    if (!wx) missingCount++;
    const crosswindGustKph = wx ? crosswindComponent(wx.gustKph, wx.windDirDeg, sampleHeadingDeg(samples, i)) : null;
    out[i] = {
      sample,
      wx,
      timezone: fc ? fc.timezone : null,
      hazard: assessHazard(wx, crosswindGustKph),
      crosswindGustKph,
    };
  }
  const aligned: (PointForecast | null)[] = samples.map((_, i) => forecasts[i] ?? null);
  return { samples: out, forecasts: aligned, meta, missingCount };
}

/* ---------------------------------------------------------- vehicleWeather */

function blendNullable(a: number | null, b: number | null, f: number): number | null {
  if (a == null) return b;
  if (b == null) return a;
  return a + (b - a) * f;
}

/**
 * Forecast where the vehicle is, at the vehicle's clock. The two samples either side of
 * `vehicle.sampleCursor` are each evaluated at `vehicle.tMs` (not at their own ETAs) and blended by
 * the fractional cursor. If only one neighbour has data, that one is used as is. Two binary searches
 * and a handful of small objects per call, so it is safe to call every animation frame.
 */
export function vehicleWeather(rw: RouteWeather, timeline: TripTimeline, vehicle: VehicleState): VehicleWeather {
  const n = Math.min(rw.forecasts.length, timeline.samples.length);
  if (n === 0) return { wx: null, timezone: null, hazard: assessHazard(null, null), crosswindGustKph: null };

  const c = Number.isFinite(vehicle.sampleCursor) ? Math.min(Math.max(vehicle.sampleCursor, 0), n - 1) : 0;
  const i0 = Math.floor(c);
  const i1 = Math.min(i0 + 1, n - 1);
  const f = c - i0;
  const f0 = rw.forecasts[i0];
  const f1 = rw.forecasts[i1];
  const a = f0 ? wxAtTime(f0.series, vehicle.tMs) : null;
  const b = i1 === i0 ? a : f1 ? wxAtTime(f1.series, vehicle.tMs) : null;

  const nearer = f >= 0.5 ? (f1 ?? f0) : (f0 ?? f1);
  const timezone = nearer ? nearer.timezone : null;

  let wx: WxAt | null;
  if (!a || !b || a === b) {
    wx = a ?? b;
  } else {
    const near = f >= 0.5 ? b : a;
    const far = f >= 0.5 ? a : b;
    wx = {
      validUtcMs: vehicle.tMs,
      tempC: blendNullable(a.tempC, b.tempC, f),
      precipMm: blendNullable(a.precipMm, b.precipMm, f),
      precipProbPct: blendNullable(a.precipProbPct, b.precipProbPct, f),
      snowfallCm: blendNullable(a.snowfallCm, b.snowfallCm, f),
      windKph: blendNullable(a.windKph, b.windKph, f),
      gustKph: blendNullable(a.gustKph, b.gustKph, f),
      windDirDeg:
        a.windDirDeg == null || b.windDirDeg == null
          ? (a.windDirDeg ?? b.windDirDeg)
          : lerpAngleDeg(a.windDirDeg, b.windDirDeg, f),
      weatherCode: near.weatherCode ?? far.weatherCode,
      visibilityM: blendNullable(a.visibilityM, b.visibilityM, f),
    };
  }

  const heading = Number.isFinite(vehicle.bearingDeg) ? vehicle.bearingDeg : sampleHeadingDeg(timeline.samples, i0);
  const crosswindGustKph = wx ? crosswindComponent(wx.gustKph, wx.windDirDeg, heading) : null;
  return { wx, timezone, hazard: assessHazard(wx, crosswindGustKph), crosswindGustKph };
}
