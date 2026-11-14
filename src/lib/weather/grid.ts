/**
 * Coarse forecast grid in a corridor around the route, for the animated map layer.
 * This is a model approximation sampled at `stepDeg` spacing: NOT radar and not a full weather field.
 *
 * Request shape (verified live): `timezone=GMT` (default) with `start_hour` / `end_hour` as
 * `YYYY-MM-DDTHH:mm` bounds the hours returned, inclusive at both ends, and those bounds are read in
 * the request's timezone, which is why the grid does not use `timezone=auto`. Bounds outside roughly
 * [today - 3 months, today + 15 days] are an HTTP 400, so the window is clamped first. Quota cost is
 * 1 per cell regardless of how few hours are requested.
 */
import type { GridField, TripTimeline, WeatherGrid } from '../../types';
import {
  OPEN_METEO_ATTRIBUTION,
  cacheGet,
  cachePut,
  describeModelRun,
  fetchOpenMeteoLocations,
  progressReporter,
  getModelRun,
  runIdOf,
} from './openMeteo';
import type { ProgressFn } from './openMeteo';

const HOUR = 3_600_000;
const DEG = Math.PI / 180;

/**
 * Defaults: 0.4 deg cells (about 44 km N-S, 31 to 37 km E-W on the US west coast) within 120 km of the
 * route. San Diego to Portland on I-5 comes to roughly 280 cells = 3 HTTP requests = about 280 of the
 * 600 per minute / 10,000 per day free quota on a cold load. If the corridor needs more than maxCells
 * the step is coarsened.
 */
export const GRID_DEFAULTS = { stepDeg: 0.4, corridorKm: 120, maxCells: 400 } as const;

/** Hours fetched either side of the trip, and the part of that which must be present to reuse a cached cell. */
const FETCH_PAD_H = 6;
const NEED_PAD_H = 1;
/** Open-Meteo rejects hour bounds outside its archive / forecast range. */
const MAX_LEAD_MS = 14 * 24 * HOUR;
const MAX_LAG_MS = 60 * 24 * HOUR;

const GRID_VARS = 'precipitation,wind_speed_10m,wind_gusts_10m,wind_direction_10m,temperature_2m';

/* ------------------------------------------------------------------ layout */

export interface GridLayout {
  stepDeg: number;
  lats: number[];
  lngs: number[];
  /** Corridor cells as [latIdx, lngIdx]. */
  cells: [number, number][];
}

const r4 = (v: number) => Math.round(v * 1e4) / 1e4;

function layoutAt(pts: { lat: number; lng: number }[], stepDeg: number, corridorKm: number): GridLayout {
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;
  for (const p of pts) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lng < minLng) minLng = p.lng;
    if (p.lng > maxLng) maxLng = p.lng;
  }
  const padLat = corridorKm / 111.2;
  const cosMid = Math.max(0.2, Math.cos(((minLat + maxLat) / 2) * DEG));
  const padLng = corridorKm / (111.2 * cosMid);
  // Nodes sit on global multiples of stepDeg so the same cells (and cache entries) recur across routes.
  const i0 = Math.floor((minLat - padLat) / stepDeg);
  const i1 = Math.ceil((maxLat + padLat) / stepDeg);
  const j0 = Math.floor((minLng - padLng) / stepDeg);
  const j1 = Math.ceil((maxLng + padLng) / stepDeg);
  const lats: number[] = [];
  const lngs: number[] = [];
  for (let i = i0; i <= i1; i++) lats.push(r4(Math.max(-90, Math.min(90, i * stepDeg))));
  for (let j = j0; j <= j1; j++) lngs.push(r4(j * stepDeg));
  const nLng = lngs.length;

  // Mark nodes within corridorKm of the route, walking each segment in steps well under the cell size.
  const mark = new Uint8Array(lats.length * nLng);
  const stepKm = Math.max(5, (stepDeg * 111.2) / 4);
  const visit = (lat: number, lng: number) => {
    const cosLat = Math.max(0.2, Math.cos(lat * DEG));
    const dLat = corridorKm / 111.2;
    const dLng = corridorKm / (111.2 * cosLat);
    const a0 = Math.max(0, Math.ceil((lat - dLat) / stepDeg) - i0);
    const a1 = Math.min(lats.length - 1, Math.floor((lat + dLat) / stepDeg) - i0);
    const b0 = Math.max(0, Math.ceil((lng - dLng) / stepDeg) - j0);
    const b1 = Math.min(nLng - 1, Math.floor((lng + dLng) / stepDeg) - j0);
    for (let a = a0; a <= a1; a++) {
      const yKm = (lats[a] - lat) * 111.2;
      for (let b = b0; b <= b1; b++) {
        const xKm = (lngs[b] - lng) * 111.2 * cosLat;
        if (xKm * xKm + yKm * yKm <= corridorKm * corridorKm) mark[a * nLng + b] = 1;
      }
    }
  };
  for (let k = 0; k < pts.length; k++) {
    const p = pts[k];
    visit(p.lat, p.lng);
    const q = pts[k + 1];
    if (!q) continue;
    const dKm = Math.hypot((q.lat - p.lat) * 111.2, (q.lng - p.lng) * 111.2 * Math.cos(p.lat * DEG));
    const n = Math.floor(dKm / stepKm);
    for (let s = 1; s <= n; s++) {
      const f = s / (n + 1);
      visit(p.lat + (q.lat - p.lat) * f, p.lng + (q.lng - p.lng) * f);
    }
  }
  const cells: [number, number][] = [];
  for (let a = 0; a < lats.length; a++) for (let b = 0; b < nLng; b++) if (mark[a * nLng + b]) cells.push([a, b]);
  return { stepDeg, lats, lngs, cells };
}

/**
 * Regular grid over the route's padded bounding box, with the subset of nodes within `corridorKm`
 * of the route. If that subset exceeds `maxCells`, the step is coarsened in 0.05 deg increments
 * until it fits. Pure; exported so the cell count can be checked without fetching.
 */
export function planGrid(
  timeline: TripTimeline,
  opts?: { stepDeg?: number; corridorKm?: number; maxCells?: number },
): GridLayout {
  const corridorKm = Math.max(1, opts?.corridorKm ?? GRID_DEFAULTS.corridorKm);
  const maxCells = Math.max(1, opts?.maxCells ?? GRID_DEFAULTS.maxCells);
  let step = Math.max(0.05, opts?.stepDeg ?? GRID_DEFAULTS.stepDeg);
  const pts = timeline.samples.length
    ? timeline.samples
    : timeline.path.coords.map(([lng, lat]) => ({ lat, lng }));
  if (pts.length === 0) return { stepDeg: step, lats: [], lngs: [], cells: [] };
  let layout = layoutAt(pts, step, corridorKm);
  while (layout.cells.length > maxCells && step < 5) {
    // Cell count scales with 1/step^2: jump most of the way, then creep.
    const scaled = step * Math.sqrt(layout.cells.length / maxCells);
    step = Math.max(Math.round((step + 0.05) * 100) / 100, Math.floor(scaled * 20) / 20);
    layout = layoutAt(pts, step, corridorKm);
  }
  return layout;
}

/* --------------------------------------------------------------- utilities */

/**
 * Meteorological wind (speed, direction it blows FROM) to motion components in the same unit:
 * u = eastward, v = northward. Wind from the north (0 deg) moves south, so v < 0; wind from the
 * west (270 deg) moves east, so u > 0.
 */
export function windToUV(speed: number, fromDeg: number): [number, number] {
  const r = fromDeg * DEG;
  return [-speed * Math.sin(r), -speed * Math.cos(r)];
}

const isoHour = (ms: number) => new Date(ms).toISOString().slice(0, 16);

interface CachedCell {
  runId: string;
  /** First hour, UTC ms; values are hourly from there. null = no data for that hour. */
  t0: number;
  precip: (number | null)[];
  wind: (number | null)[];
  gust: (number | null)[];
  dir: (number | null)[];
  temp: (number | null)[];
  fetchedAtMs: number;
}

const cellKey = (lat: number, lng: number) => `g|${lat.toFixed(4)},${lng.toFixed(4)}`;

function emptyGrid(layout: GridLayout, times: number[], source: string, modelRunUtcMs: number | null): WeatherGrid {
  const n = times.length * layout.lats.length * layout.lngs.length;
  const mk = () => new Float32Array(n).fill(NaN);
  return {
    lats: layout.lats,
    lngs: layout.lngs,
    timesUtcMs: times,
    precipMm: mk(),
    windKph: mk(),
    gustKph: mk(),
    windU: mk(),
    windV: mk(),
    tempC: mk(),
    stepDeg: layout.stepDeg,
    cellCount: layout.cells.length,
    meta: {
      source,
      modelRunUtcMs,
      fetchedAtMs: Date.now(),
      coverageStartUtcMs: null,
      coverageEndUtcMs: null,
      attribution: OPEN_METEO_ATTRIBUTION,
    },
  };
}

/* ------------------------------------------------------------------- fetch */

/**
 * Forecast grid for the trip window (departure - 6 h to arrival + 6 h, hourly, UTC).
 *
 * Cells are cached per grid node + model run. A cached cell is reused when it covers departure - 1 h
 * to arrival + 1 h, so moving the departure by up to 5 h either way makes no request; beyond that
 * (or after a new model run) the cells are refetched. Cells that fail to load, and all nodes outside
 * the corridor, are NaN. Never rejects except on abort.
 */
export async function fetchWeatherGrid(
  timeline: TripTimeline,
  opts?: { stepDeg?: number; corridorKm?: number; maxCells?: number },
  signal?: AbortSignal,
  /** `onProgress(done, total)` counts grid cells: cached cells are done at once, the rest per batch. */
  onProgress?: ProgressFn,
): Promise<WeatherGrid> {
  const layout = planGrid(timeline, opts);
  const run = await getModelRun();
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const runId = runIdOf(run);
  const cellPoints = layout.cells.map(([a, b]) => ({ lat: layout.lats[a], lng: layout.lngs[b] }));
  const prov = describeModelRun(run, cellPoints);
  const label = `${prov.source}, ${layout.stepDeg}° grid`;

  const now = Date.now();
  const lo = Math.ceil((now - MAX_LAG_MS) / HOUR) * HOUR;
  const hi = Math.floor((now + MAX_LEAD_MS) / HOUR) * HOUR;
  const clamp = (t: number) => Math.min(hi, Math.max(lo, t));
  const depH = Math.floor(timeline.departUtcMs / HOUR) * HOUR;
  const arrH = Math.ceil(timeline.arriveUtcMs / HOUR) * HOUR;
  const fetchStart = clamp(depH - FETCH_PAD_H * HOUR);
  const fetchEnd = clamp(arrH + FETCH_PAD_H * HOUR);
  const needStart = clamp(depH - NEED_PAD_H * HOUR);
  const needEnd = clamp(arrH + NEED_PAD_H * HOUR);
  if (layout.cells.length === 0 || fetchEnd <= fetchStart) {
    progressReporter(onProgress, 1).finish();
    return emptyGrid(layout, [], `${label}. Trip is outside the forecast range`, prov.modelRunUtcMs);
  }

  const cells: (CachedCell | null)[] = layout.cells.map(([a, b]) => {
    const c = cacheGet<CachedCell>(cellKey(layout.lats[a], layout.lngs[b]));
    if (!c || c.runId !== runId) return null;
    const end = c.t0 + (c.wind.length - 1) * HOUR;
    return c.t0 <= needStart && end >= needEnd ? c : null;
  });
  const missIdx: number[] = [];
  cells.forEach((c, i) => {
    if (!c) missIdx.push(i);
  });

  const progress = progressReporter(onProgress, layout.cells.length, layout.cells.length - missIdx.length);
  let failedCells = 0;
  let failReason = '';
  if (missIdx.length > 0) {
    const res = await fetchOpenMeteoLocations(
      missIdx.map((i) => cellPoints[i]),
      {
        hourly: GRID_VARS,
        timeformat: 'unixtime',
        wind_speed_unit: 'kmh',
        start_hour: isoHour(fetchStart),
        end_hour: isoHour(fetchEnd),
      },
      signal,
      (n) => progress.add(n),
    );
    if (res.errors.length) failReason = ` (${res.errors[0]})`;
    const fetchedAtMs = Date.now();
    res.locations.forEach((loc, k) => {
      const h = loc?.hourly;
      const n = h?.time?.length ?? 0;
      if (!h || n === 0) {
        failedCells++;
        return;
      }
      const pick = (name: string): (number | null)[] => {
        const v = h[name];
        return Array.isArray(v) && v.length === n ? v : new Array<number | null>(n).fill(null);
      };
      const cell: CachedCell = {
        runId,
        t0: h.time[0] * 1000,
        precip: pick('precipitation'),
        wind: pick('wind_speed_10m'),
        gust: pick('wind_gusts_10m'),
        dir: pick('wind_direction_10m'),
        temp: pick('temperature_2m'),
        fetchedAtMs,
      };
      const i = missIdx[k];
      cells[i] = cell;
      cachePut(cellKey(cellPoints[i].lat, cellPoints[i].lng), cell);
    });
  }

  progress.finish();

  // Time axis: the fetch window, widened to whatever the reused cells also hold (bounded).
  let axisStart = fetchStart;
  let axisEnd = fetchEnd;
  if (missIdx.length === 0) {
    axisStart = Infinity;
    axisEnd = -Infinity;
  }
  let covStart = -Infinity;
  let covEnd = Infinity;
  let oldest = Infinity;
  let have = 0;
  for (const c of cells) {
    if (!c) continue;
    have++;
    const end = c.t0 + (c.wind.length - 1) * HOUR;
    if (c.t0 < axisStart) axisStart = c.t0;
    if (end > axisEnd) axisEnd = end;
    if (c.t0 > covStart) covStart = c.t0;
    if (end < covEnd) covEnd = end;
    if (c.fetchedAtMs < oldest) oldest = c.fetchedAtMs;
  }
  if (have === 0) {
    const times: number[] = [];
    for (let t = fetchStart; t <= fetchEnd; t += HOUR) times.push(t);
    return emptyGrid(layout, times, `${label}. All ${layout.cells.length} cells failed${failReason}`, prov.modelRunUtcMs);
  }
  axisStart = Math.max(axisStart, needStart - 12 * HOUR);
  axisEnd = Math.min(axisEnd, needEnd + 12 * HOUR);
  const times: number[] = [];
  for (let t = axisStart; t <= axisEnd; t += HOUR) times.push(t);

  const grid = emptyGrid(
    layout,
    times,
    failedCells > 0 ? `${label}. ${failedCells} of ${layout.cells.length} cells failed${failReason}` : label,
    prov.modelRunUtcMs,
  );
  const nLat = layout.lats.length;
  const nLng = layout.lngs.length;
  cells.forEach((c, i) => {
    if (!c) return;
    const [a, b] = layout.cells[i];
    const off = Math.round((c.t0 - axisStart) / HOUR);
    for (let k = 0; k < c.wind.length; k++) {
      const t = k + off;
      if (t < 0 || t >= times.length) continue;
      const idx = (t * nLat + a) * nLng + b;
      const w = c.wind[k];
      const d = c.dir[k];
      grid.precipMm[idx] = c.precip[k] ?? NaN;
      grid.windKph[idx] = w ?? NaN;
      grid.gustKph[idx] = c.gust[k] ?? NaN;
      grid.tempC[idx] = c.temp[k] ?? NaN;
      if (w != null && d != null) {
        const uv = windToUV(w, d);
        grid.windU[idx] = uv[0];
        grid.windV[idx] = uv[1];
      }
    }
  });
  grid.meta.fetchedAtMs = oldest;
  grid.meta.coverageStartUtcMs = Math.max(covStart, axisStart);
  grid.meta.coverageEndUtcMs = Math.min(covEnd, axisEnd);
  return grid;
}

/* ---------------------------------------------------------------- sampling */

/** Bilinear over the four surrounding nodes at time slice `t`, renormalising over non-NaN corners. */
function bilinear(
  a: Float32Array,
  t: number,
  nLat: number,
  nLng: number,
  i0: number,
  i1: number,
  j0: number,
  j1: number,
  fy: number,
  fx: number,
): number {
  const base = t * nLat;
  const r0 = (base + i0) * nLng;
  const r1 = (base + i1) * nLng;
  let sum = 0;
  let wsum = 0;
  let v = a[r0 + j0];
  let w = (1 - fy) * (1 - fx);
  if (v === v && w > 0) {
    sum += v * w;
    wsum += w;
  }
  v = a[r0 + j1];
  w = (1 - fy) * fx;
  if (v === v && w > 0) {
    sum += v * w;
    wsum += w;
  }
  v = a[r1 + j0];
  w = fy * (1 - fx);
  if (v === v && w > 0) {
    sum += v * w;
    wsum += w;
  }
  v = a[r1 + j1];
  w = fy * fx;
  if (v === v && w > 0) {
    sum += v * w;
    wsum += w;
  }
  return wsum > 0 ? sum / wsum : NaN;
}

/**
 * Field value at a point and instant. NaN outside the grid's box or time range, or when every
 * surrounding node is missing.
 * Space: bilinear, missing (NaN) corners are dropped and the remaining weights renormalised.
 * Time: linear between the bracketing hours (a missing hour falls back to the other one), except
 * `precipMm`, which is an accumulation over the hour ending at each timestamp and so takes the
 * first timestamp >= tMs without blending.
 * Allocation-free; assumes the regular hourly axis and regular spacing that fetchWeatherGrid builds.
 */
export function sampleGrid(grid: WeatherGrid, field: GridField, lat: number, lng: number, tMs: number): number {
  const lats = grid.lats;
  const lngs = grid.lngs;
  const times = grid.timesUtcMs;
  const nLat = lats.length;
  const nLng = lngs.length;
  const nT = times.length;
  if (nLat === 0 || nLng === 0 || nT === 0) return NaN;

  const y = nLat > 1 ? ((lat - lats[0]) / (lats[nLat - 1] - lats[0])) * (nLat - 1) : lat === lats[0] ? 0 : NaN;
  const x = nLng > 1 ? ((lng - lngs[0]) / (lngs[nLng - 1] - lngs[0])) * (nLng - 1) : lng === lngs[0] ? 0 : NaN;
  if (!(y >= 0 && y <= nLat - 1 && x >= 0 && x <= nLng - 1)) return NaN;
  const i0 = y >= nLat - 1 ? Math.max(0, nLat - 2) : Math.floor(y);
  const j0 = x >= nLng - 1 ? Math.max(0, nLng - 2) : Math.floor(x);
  const i1 = Math.min(i0 + 1, nLat - 1);
  const j1 = Math.min(j0 + 1, nLng - 1);
  const fy = y - i0;
  const fx = x - j0;

  // Divide by the step (not by the span, then multiply): exact for timestamps that sit on a slice, which
  // matters because the precipitation bucket below is chosen with ceil().
  const ft = nT > 1 ? (tMs - times[0]) / ((times[nT - 1] - times[0]) / (nT - 1)) : tMs === times[0] ? 0 : NaN;
  if (!(ft >= 0 && ft <= nT - 1)) return NaN;
  const a = grid[field];
  if (field === 'precipMm') return bilinear(a, Math.ceil(ft), nLat, nLng, i0, i1, j0, j1, fy, fx);

  const t0 = Math.floor(ft);
  const f = ft - t0;
  const v0 = bilinear(a, t0, nLat, nLng, i0, i1, j0, j1, fy, fx);
  if (f === 0) return v0;
  const v1 = bilinear(a, t0 + 1, nLat, nLng, i0, i1, j0, j1, fy, fx);
  if (v0 !== v0) return v1;
  if (v1 !== v1) return v0;
  return v0 + (v1 - v0) * f;
}

/** Bracketing time slices for tMs: values at i0 and i1 blend as v0 + (v1 - v0) * f. null outside the grid's time range. */
export function gridTimeIndex(grid: WeatherGrid, tMs: number): { i0: number; i1: number; f: number } | null {
  const times = grid.timesUtcMs;
  const n = times.length;
  if (n === 0 || !(tMs >= times[0]) || tMs > times[n - 1]) return null;
  if (n === 1) return { i0: 0, i1: 0, f: 0 };
  let i0 = Math.min(n - 2, Math.max(0, Math.floor((tMs - times[0]) / ((times[n - 1] - times[0]) / (n - 1)))));
  // Guard against a non-uniform axis.
  while (i0 > 0 && times[i0] > tMs) i0--;
  while (i0 < n - 2 && times[i0 + 1] <= tMs) i0++;
  const span = times[i0 + 1] - times[i0];
  return { i0, i1: i0 + 1, f: span > 0 ? (tMs - times[i0]) / span : 0 };
}
