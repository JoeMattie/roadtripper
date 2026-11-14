/**
 * Forecast grid for the animated map layer, read directly from NOAA GFS model output.
 * Drop-in alternative to grid.ts `fetchWeatherGrid`: same WeatherGrid shape, no Open-Meteo quota.
 * Model approximation at 0.25 degree spacing: NOT radar.
 *
 * Source: NCEP NOMADS "grib filter" for GFS 0.25 degree (script filter_gfs_0p25_1hr.pl), which cuts
 * one forecast-hour file down to chosen variables, levels and a lat/lon box on the server.
 * Verified against the live service (2026-11-14, run 00Z):
 * - One file per forecast hour: hourly f000..f120, then 3-hourly to f384 (f121 is HTTP 404, f123 is 200).
 * - A 16 x 10 degree box (65 x 41 points) with the fields below is 22 to 28 kB per file. Fields arrive
 *   re-packed with simple packing (template 5.0) on a regular lat/lon grid, longitudes 0..360,
 *   scanning south to north. No bitmap.
 * - Fields used: 10 m UGRD / VGRD (m/s, already "direction of motion": u eastward, v northward),
 *   surface GUST (m/s), 2 m TMP (K), surface PRATE (kg m-2 s-1 = mm/s). `lev_surface` also returns
 *   surface TMP, which is ignored. PRATE comes twice: instantaneous, and the AVERAGE since the start of
 *   a 6-hour bucket (0-1, 0-2 .. 0-6, then 6-7 ..). Hourly precipitation is recovered from the
 *   averages (see precipRate), because an instantaneous rate is not "mm in the preceding hour".
 * - No CORS headers, hence the same-origin proxy. Responses are `Cache-Control: max-age=14400`, and a
 *   given run / hour / box never changes.
 * - Usage rules: NWS Service Change Notice 21-32 limits each IP to 120 hits per minute across NOMADS.
 *   The grib filter help page separately asks scripted loops to wait 10 s between fetches. This
 *   module fetches at most 16 files per call, starts at most one request every 0.5 s with two in
 *   flight, retries a refusal once, and stops if refusals continue. Requests the proxy answers from
 *   its cache skip the spacing.
 */
import type { TripTimeline, WeatherGrid } from '../../types';
import { GribError, decodeGrib2 } from './grib2';
import type { GribMessage } from './grib2';
import { progressReporter, runLabel } from './openMeteo';
import type { ProgressFn } from './openMeteo';

const HOUR = 3_600_000;
const DEG = Math.PI / 180;

/** Same-origin proxy path; the Worker (and the Vite dev proxy) forwards it to NOMADS cgi-bin. */
export const NOAA_PROXY_BASE = '/api/noaa';
export const NOMADS_CGI_BASE = 'https://nomads.ncep.noaa.gov/cgi-bin';
export const GFS_FILTER_SCRIPT = 'filter_gfs_0p25_1hr.pl';
export const NOAA_GRID_ATTRIBUTION = 'NOAA/NCEP GFS';

/** Padding around the route's bounding box, km. Same rule as the HRRR layer, so the two cover the same area. */
export const NOAA_BOX_PAD_KM = 150;
const GFS_STEP_DEG = 0.25;
/**
 * Nodes kept at most; beyond this the grid is thinned to every 2nd, 3rd .. model point. A safety valve
 * for very large boxes only: San Diego to Portland is 2,665 nodes, a 25 x 60 degree box about 24,000.
 */
const DEFAULT_MAX_CELLS = 12_000;
const PAD_HOURS = 6;
const HOURLY_UNTIL = 120;
const LAST_FORECAST_HOUR = 384;
/**
 * A run is used once it is 5 h old. Observed: the 00Z run was complete to f384 at 05:52Z. Choosing by
 * age alone (not by probing for the freshest file) keeps every client on the same run, and so on the
 * same proxied URLs.
 */
const RUN_MIN_AGE_MS = 5 * HOUR;
const RUN_MEMO_MS = 20 * 60_000;
/** Files per call. All users' requests leave from the proxy's shared addresses, so loads stay small. */
const MAX_FILES = 16;

/**
 * Minimum spacing between request STARTS: 0.5 s, two at most in flight. With MAX_FILES this is at most
 * 16 upstream requests in about 8 s per cold load, against the policy limit of 120 per minute per IP.
 * (The grib filter help suggests 10 s between fetches for unattended loops; this is a short,
 * user-triggered, cached burst instead. setNoaaRequestPacing can raise the spacing.)
 */
let REQUEST_INTERVAL_MS = 500;
const MAX_CONCURRENT = 2;
const REQUEST_TIMEOUT_MS = 15_000;
let RETRY_BACKOFF_MS = 2000;
/** Whole-call budget: after this, whatever has loaded is returned (or the call rejects if nothing has). */
const TOTAL_BUDGET_MS = 45_000;

let baseUrl: string = NOAA_PROXY_BASE;

/** Point the fetcher somewhere else (tests and Node scripts use NOMADS_CGI_BASE directly). */
export function setNoaaBaseUrl(url: string): void {
  baseUrl = url.replace(/\/$/, '');
}
/** Change the minimum spacing between upstream request starts, and optionally the retry backoff, in ms. */
export function setNoaaRequestPacing(intervalMs: number, retryBackoffMs?: number): void {
  REQUEST_INTERVAL_MS = Math.max(0, intervalMs);
  if (retryBackoffMs != null) RETRY_BACKOFF_MS = Math.max(0, retryBackoffMs);
}

/* ------------------------------------------------------------ run and urls */

export interface LatLngBox {
  south: number;
  north: number;
  west: number;
  east: number;
}

const p2 = (n: number) => String(n).padStart(2, '0');

/** "YYYYMMDD" and "HH" of a run time. */
function runParts(runUtcMs: number): { day: string; hour: string } {
  const d = new Date(runUtcMs);
  return { day: `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}`, hour: p2(d.getUTCHours()) };
}

/** Query string for one forecast hour of one run, cut to `box`. Parameter order is fixed so URLs cache well. */
export function gfsQuery(runUtcMs: number, forecastHour: number, box: LatLngBox): string {
  const { day, hour } = runParts(runUtcMs);
  return (
    `dir=%2Fgfs.${day}%2F${hour}%2Fatmos` +
    `&file=gfs.t${hour}z.pgrb2.0p25.f${String(forecastHour).padStart(3, '0')}` +
    '&var_GUST=on&var_PRATE=on&var_TMP=on&var_UGRD=on&var_VGRD=on' +
    '&lev_10_m_above_ground=on&lev_2_m_above_ground=on&lev_surface=on' +
    `&subregion=&toplat=${box.north}&leftlon=${box.west}&rightlon=${box.east}&bottomlat=${box.south}`
  );
}

/** GFS runs (00 / 06 / 12 / 18Z) old enough to have files, newest first. */
export function candidateRuns(nowMs: number, count = 3): number[] {
  const out: number[] = [];
  for (let run = Math.floor((nowMs - RUN_MIN_AGE_MS) / (6 * HOUR)) * 6 * HOUR; out.length < count; run -= 6 * HOUR) out.push(run);
  return out;
}

/** Is there a file for this forecast hour? Hourly to f120, 3-hourly to f384. */
export function isModelStep(forecastHour: number): boolean {
  return (
    Number.isInteger(forecastHour) &&
    forecastHour >= 0 &&
    forecastHour <= LAST_FORECAST_HOUR &&
    (forecastHour <= HOURLY_UNTIL || forecastHour % 3 === 0)
  );
}

/* --------------------------------------------------------------- transport */

class TimeoutError extends Error {}

class HttpError extends Error {
  status: number;
  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

let nextStartAt = 0;
let inFlight = 0;
const waiters: (() => void)[] = [];

async function acquire(signal: AbortSignal): Promise<void> {
  while (inFlight >= MAX_CONCURRENT) await new Promise<void>((r) => waiters.push(r));
  inFlight++;
  const wait = nextStartAt - Date.now();
  nextStartAt = Math.max(Date.now(), nextStartAt) + REQUEST_INTERVAL_MS;
  if (wait > 0) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(done, wait);
      function done() {
        clearTimeout(t);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    });
  }
}
function release(servedFromCache: boolean): void {
  inFlight--;
  // A proxy cache hit never reached NOMADS, so it does not need to be spaced out.
  if (servedFromCache) nextStartAt = Math.min(nextStartAt, Date.now());
  waiters.shift()?.();
}

/** One paced, timeboxed GET. Rejects with HttpError for a non-2xx status. */
async function getBytes(url: string, signal: AbortSignal): Promise<ArrayBuffer> {
  await acquire(signal);
  let cached = false;
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) ctl.abort();
  const timer = setTimeout(() => ctl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    const tag = `${res.headers.get('x-proxy-cache') ?? ''} ${res.headers.get('cf-cache-status') ?? ''}`;
    cached = /\bHIT\b/i.test(tag);
    if (!res.ok) throw new HttpError(res.status);
    return await res.arrayBuffer();
  } catch (e) {
    if (signal.aborted) throw e;
    if (ctl.signal.aborted) throw new TimeoutError(`no response within ${REQUEST_TIMEOUT_MS / 1000} s`);
    throw e;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    release(cached);
  }
}

/* ------------------------------------------------------------ hour decoding */

/** The fields of one forecast hour, on the box grid (row 0 = south, column 0 = west), in model units. */
export interface GfsHour {
  runUtcMs: number;
  forecastHour: number;
  ni: number;
  nj: number;
  lats: number[];
  lngs: number[];
  /** m/s */
  u: Float32Array;
  v: Float32Array;
  gust: Float32Array;
  /** K */
  temp: Float32Array;
  /** Instantaneous precipitation rate, mm/s. */
  prate: Float32Array | null;
  /** Average rate (mm/s) over [avgStartHour, forecastHour], when the file has it. */
  prateAvg: Float32Array | null;
  avgStartHour: number;
}

/** Pick the fields this module needs out of a decoded file. Throws if a required one is missing. */
export function gfsHourFromFields(fields: GribMessage[]): GfsHour {
  const instant = (cat: number, num: number, levelType: number, level: number) =>
    fields.find(
      (f) => f.discipline === 0 && f.category === cat && f.parameter === num && f.levelType === levelType && f.levelValue === level && f.intervalStartHours == null,
    );
  const u = instant(2, 2, 103, 10);
  const v = instant(2, 3, 103, 10);
  const gust = instant(2, 22, 1, 0);
  const temp = instant(0, 0, 103, 2);
  const prate = instant(1, 7, 1, 0);
  // The interval product: average precipitation rate (statistical process 0) since the bucket start.
  const avg = fields.find(
    (f) => f.discipline === 0 && f.category === 1 && f.parameter === 7 && f.intervalStartHours != null && (f.statisticalProcess == null || f.statisticalProcess === 0),
  );
  if (!u || !v || !gust || !temp) {
    const missing = [!u && '10 m UGRD', !v && '10 m VGRD', !gust && 'surface GUST', !temp && '2 m TMP'].filter(Boolean).join(', ');
    throw new GribError(`file is missing ${missing}`);
  }
  for (const f of [v, gust, temp, prate, avg]) {
    if (f && (f.nx !== u.nx || f.ny !== u.ny)) throw new GribError('fields in one file are on different grids');
  }
  return {
    runUtcMs: u.refTimeUtcMs,
    forecastHour: u.forecastHours,
    ni: u.nx,
    nj: u.ny,
    lats: u.lats,
    lngs: u.lngs,
    u: u.values,
    v: v.values,
    gust: gust.values,
    temp: temp.values,
    prate: prate ? prate.values : null,
    prateAvg: avg ? avg.values : null,
    avgStartHour: avg && avg.intervalStartHours != null ? avg.intervalStartHours : NaN,
  };
}

/**
 * Precipitation rate in mm per hour for the period ending at `cur.forecastHour`, at grid index k.
 *
 * GFS gives the average rate since the start of a 6-hour bucket. Given the previous loaded frame
 * `prev` inside the same bucket, the amount that fell between the two frames is
 * avg_cur x (h - b) - avg_prev x (h_prev - b); divided by the gap that is the mean mm/h since the
 * previous frame (exactly "mm in the preceding hour" for hourly frames). Without such a frame (the
 * previous frame is the bucket start, is in an earlier bucket, or failed to load) the bucket average
 * itself is used: the mean rate over the 1 to 6 hours since the bucket began. f000 has no average, so
 * its instantaneous rate is used.
 */
export function precipRate(cur: GfsHour, prev: GfsHour | undefined, k: number): number {
  if (!cur.prateAvg || !Number.isFinite(cur.avgStartHour)) return cur.prate ? cur.prate[k] * 3600 : NaN;
  const b = cur.avgStartHour;
  const h = cur.forecastHour;
  if (prev && prev.prateAvg && prev.avgStartHour === b && prev.forecastHour > b && prev.forecastHour < h) {
    const mm = (cur.prateAvg[k] * (h - b) - prev.prateAvg[k] * (prev.forecastHour - b)) * 3600;
    return Math.max(0, mm / (h - prev.forecastHour));
  }
  return cur.prateAvg[k] * 3600;
}

/* ------------------------------------------------------------------ layout */

export interface NoaaGridLayout {
  /** Box requested from NOMADS: whole degrees, so nearby routes share files. */
  box: LatLngBox;
  /** Every `stride`-th model point is kept (1 unless maxCells forced thinning). */
  stride: number;
  stepDeg: number;
  lats: number[];
  lngs: number[];
  /** 1 where the node carries data, per [latIdx * lngs.length + lngIdx]: all nodes, unless a corridor was asked for. */
  mask: Uint8Array;
  /** Number of nodes that carry data. */
  cellCount: number;
}

function corridorMask(pts: { lat: number; lng: number }[], lats: number[], lngs: number[], corridorKm: number): Uint8Array {
  const nLng = lngs.length;
  const mask = new Uint8Array(lats.length * nLng);
  if (lats.length < 2 || nLng < 2) return mask;
  const dLatStep = lats[1] - lats[0];
  const dLngStep = lngs[1] - lngs[0];
  const stepKm = Math.max(5, (Math.min(dLatStep, dLngStep) * 111.2) / 4);
  const visit = (lat: number, lng: number) => {
    const cosLat = Math.max(0.2, Math.cos(lat * DEG));
    const dLat = corridorKm / 111.2;
    const dLng = corridorKm / (111.2 * cosLat);
    const a0 = Math.max(0, Math.ceil((lat - dLat - lats[0]) / dLatStep));
    const a1 = Math.min(lats.length - 1, Math.floor((lat + dLat - lats[0]) / dLatStep));
    const b0 = Math.max(0, Math.ceil((lng - dLng - lngs[0]) / dLngStep));
    const b1 = Math.min(nLng - 1, Math.floor((lng + dLng - lngs[0]) / dLngStep));
    for (let a = a0; a <= a1; a++) {
      const yKm = (lats[a] - lat) * 111.2;
      for (let b = b0; b <= b1; b++) {
        const xKm = (lngs[b] - lng) * 111.2 * cosLat;
        if (xKm * xKm + yKm * yKm <= corridorKm * corridorKm) mask[a * nLng + b] = 1;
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
  return mask;
}

/**
 * Grid layout for a route. The box is the route's bounding box padded by 150 km on every side and
 * snapped OUTWARD to whole degrees (the same rule as the HRRR layer; whole degrees keep request URLs
 * shared between routes). Nodes sit on the model's own 0.25 degree points and every node in the box
 * keeps its data. Passing `corridorKm` opts in to the grid.ts convention instead: nodes farther than
 * that from the route are masked out (NaN). If more than `maxCells` nodes remain, every 2nd (3rd, ..)
 * model point is used: thinning, not averaging.
 * Throws for an empty route or one that crosses the antimeridian.
 */
export function planNoaaGrid(timeline: TripTimeline, opts?: { maxCells?: number; corridorKm?: number }): NoaaGridLayout {
  const pts = timeline.samples.length ? timeline.samples : timeline.path.coords.map(([lng, lat]) => ({ lat, lng }));
  if (pts.length === 0) throw new Error('NOAA GFS grid unavailable: the route has no points.');
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;
  for (const p of pts) {
    minLat = Math.min(minLat, p.lat);
    maxLat = Math.max(maxLat, p.lat);
    minLng = Math.min(minLng, p.lng);
    maxLng = Math.max(maxLng, p.lng);
  }
  const padLat = NOAA_BOX_PAD_KM / 111.2;
  const padLng = NOAA_BOX_PAD_KM / (111.2 * Math.max(0.2, Math.cos(((minLat + maxLat) / 2) * DEG)));
  const box: LatLngBox = {
    south: Math.max(-90, Math.floor(minLat - padLat)),
    north: Math.min(90, Math.ceil(maxLat + padLat)),
    west: Math.floor(minLng - padLng),
    east: Math.ceil(maxLng + padLng),
  };
  if (box.west < -180 || box.east > 180 || box.east - box.west > 180) {
    throw new Error('NOAA GFS grid unavailable: routes that cross the antimeridian or span more than 180° of longitude are not supported.');
  }
  const maxCells = Math.max(1, opts?.maxCells ?? DEFAULT_MAX_CELLS);
  for (let stride = 1; ; stride++) {
    const step = GFS_STEP_DEG * stride;
    const lats: number[] = [];
    const lngs: number[] = [];
    for (let v = box.south; v <= box.north + 1e-9; v += step) lats.push(Math.round(v * 100) / 100);
    for (let v = box.west; v <= box.east + 1e-9; v += step) lngs.push(Math.round(v * 100) / 100);
    const mask = opts?.corridorKm != null ? corridorMask(pts, lats, lngs, opts.corridorKm) : new Uint8Array(lats.length * lngs.length).fill(1);
    let cellCount = 0;
    for (let i = 0; i < mask.length; i++) cellCount += mask[i];
    if (cellCount <= maxCells || stride >= 8) return { box, stride, stepDeg: step, lats, lngs, mask, cellCount };
  }
}

/* ------------------------------------------------------------ request plan */

export interface FramePlan {
  /** Hours between frames: 1, 2, 3, 6 or 12. */
  stepHours: number;
  /** Forecast hours to fetch, ascending. Every one is a real model step and a multiple of stepHours. */
  forecastHours: number[];
  /** True if the window needed more than MAX_FILES even at the coarsest step and was cut short. */
  truncated: boolean;
}

/**
 * Which files to fetch for a time window, for a given run. Frames sit on forecast hours that are
 * multiples of the step (so every client asking about the same run and region requests the same
 * files), and the step is the finest of 1, 2, 3, 6, 12 h that needs at most MAX_FILES files.
 * A 2 h step is not used across the f120 boundary, where the model itself drops to 3-hourly.
 */
export function planFrames(runUtcMs: number, startUtcMs: number, endUtcMs: number, maxFiles = MAX_FILES): FramePlan {
  const lo = Math.max(0, Math.ceil((startUtcMs - runUtcMs) / HOUR));
  const hi = Math.min(LAST_FORECAST_HOUR, Math.floor((endUtcMs - runUtcMs) / HOUR));
  let plan: FramePlan = { stepHours: 1, forecastHours: [], truncated: false };
  for (const step of [1, 2, 3, 6, 12]) {
    if (step === 2 && hi > HOURLY_UNTIL) continue;
    const fhs: number[] = [];
    for (let fh = Math.ceil(lo / step) * step; fh <= hi; fh += step) if (isModelStep(fh)) fhs.push(fh);
    plan = { stepHours: step, forecastHours: fhs, truncated: false };
    if (fhs.length <= maxFiles) return plan;
  }
  return { ...plan, forecastHours: plan.forecastHours.slice(0, maxFiles), truncated: true };
}

/* ---------------------------------------------------------------- assembly */

/**
 * Build the WeatherGrid from whatever frames have loaded. Pure.
 *
 * - Time axis: regular, `stepHours` apart, on forecast hours that are multiples of the step, covering
 *   [startUtcMs, endUtcMs]. The map's sampler interpolates linearly between frames.
 * - A slice is filled from the model step valid at that time. With a 1 h axis beyond f120, where the
 *   model is 3-hourly, the two hours between consecutive loaded steps are filled by linear
 *   interpolation (wind components, gust, temperature) and the following step's rate (precipitation).
 * - A frame that is missing (not published, failed to load, before the run, past f384) stays NaN:
 *   nothing is clamped or carried forward.
 * - Units: UGRD / VGRD / GUST m/s x 3.6 = km/h; TMP K - 273.15; precipitation mm per hour, averaged
 *   over the time since the previous frame (see precipRate).
 */
export function assembleNoaaGrid(
  layout: NoaaGridLayout,
  runUtcMs: number,
  hours: Map<number, GfsHour>,
  startUtcMs: number,
  endUtcMs: number,
  stepHours = 1,
  note = '',
): WeatherGrid {
  const stepMs = stepHours * HOUR;
  const times: number[] = [];
  for (let t = runUtcMs + Math.ceil((startUtcMs - runUtcMs) / stepMs) * stepMs; t <= endUtcMs; t += stepMs) times.push(t);
  const nLat = layout.lats.length;
  const nLng = layout.lngs.length;
  const size = times.length * nLat * nLng;
  const mk = () => new Float32Array(size).fill(NaN);
  const grid: WeatherGrid = {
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
    cellCount: layout.cellCount,
    meta: {
      source: '',
      modelRunUtcMs: runUtcMs,
      fetchedAtMs: Date.now(),
      coverageStartUtcMs: null,
      coverageEndUtcMs: null,
      attribution: NOAA_GRID_ATTRIBUTION,
    },
  };

  const loaded = [...hours.keys()].sort((a, b) => a - b);
  const fill = (t: number, cur: GfsHour) => {
    // Previous loaded frame, for the precipitation difference.
    let prev: GfsHour | undefined;
    for (const fh of loaded) {
      if (fh >= cur.forecastHour) break;
      prev = hours.get(fh);
    }
    for (let a = 0; a < nLat; a++) {
      // Model point for grid node (a, b): the box starts on the same whole degree, so it is a stride.
      const row = a * layout.stride;
      if (row >= cur.nj) continue;
      for (let b = 0; b < nLng; b++) {
        if (!layout.mask[a * nLng + b]) continue;
        const col = b * layout.stride;
        if (col >= cur.ni) continue;
        const k = row * cur.ni + col;
        const idx = (t * nLat + a) * nLng + b;
        const u = cur.u[k] * 3.6;
        const v = cur.v[k] * 3.6;
        grid.windU[idx] = u;
        grid.windV[idx] = v;
        grid.windKph[idx] = Math.hypot(u, v);
        grid.gustKph[idx] = cur.gust[k] * 3.6;
        grid.tempC[idx] = cur.temp[k] - 273.15;
        grid.precipMm[idx] = precipRate(cur, prev, k);
      }
    }
  };

  const filled = new Uint8Array(times.length);
  for (let t = 0; t < times.length; t++) {
    const fh = (times[t] - runUtcMs) / HOUR;
    const hour = hours.get(fh);
    if (hour && isModelStep(fh)) {
      fill(t, hour);
      filled[t] = 1;
    }
  }
  if (stepHours === 1) {
    // 3-hourly part of the model on an hourly axis: interpolate the two hours between loaded steps.
    const slice = nLat * nLng;
    for (let t = 0; t < times.length; t++) {
      if (filled[t]) continue;
      const fh = (times[t] - runUtcMs) / HOUR;
      if (!(fh > HOURLY_UNTIL && fh < LAST_FORECAST_HOUR) || !Number.isInteger(fh)) continue;
      const before = t - (fh % 3);
      const after = before + 3;
      if (before < 0 || after >= times.length || filled[before] !== 1 || filled[after] !== 1) continue;
      const f = (fh % 3) / 3;
      for (const name of ['windU', 'windV', 'windKph', 'gustKph', 'tempC'] as const) {
        const arr = grid[name];
        for (let k = 0; k < slice; k++) {
          const x = arr[before * slice + k];
          arr[t * slice + k] = x + (arr[after * slice + k] - x) * f;
        }
      }
      for (let k = 0; k < slice; k++) grid.precipMm[t * slice + k] = grid.precipMm[after * slice + k];
      filled[t] = 2;
    }
  }

  let first = -1;
  let last = -1;
  let have = 0;
  for (let t = 0; t < times.length; t++) {
    if (!filled[t]) continue;
    if (first < 0) first = t;
    last = t;
    have++;
  }
  grid.meta.coverageStartUtcMs = first >= 0 ? times[first] : null;
  grid.meta.coverageEndUtcMs = last >= 0 ? times[last] : null;
  const thin = layout.stride > 1 ? ` thinned to ${layout.stepDeg}°` : '';
  const gaps = note ? `. ${note}` : have < times.length ? `. ${times.length - have} of ${times.length} frames missing` : '';
  grid.meta.source = `NOAA GFS 0.25°${thin}, run ${runLabel(runUtcMs)}, ${stepHours} h frames${gaps}`;
  return grid;
}

/* ------------------------------------------------------------------- fetch */

/** Decoded files are immutable for a run / hour / box: keep them for the session. */
const hourCache = new Map<string, GfsHour>();
let runMemo: { runUtcMs: number; boxKey: string; candidates: string; at: number } | null = null;

/** Test hook. */
export function clearNoaaGridCache(): void {
  hourCache.clear();
  runMemo = null;
  nextStartAt = 0;
}

const boxKey = (b: LatLngBox) => `${b.south},${b.north},${b.west},${b.east}`;
const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));
const refusal = (e: unknown) => e instanceof HttpError && (e.status === 429 || e.status === 403 || e.status >= 500);

/** One file, decoded. A 429 / 5xx / network failure is retried once after RETRY_BACKOFF_MS; a 404 or a timeout is not. */
async function loadHour(runUtcMs: number, fh: number, box: LatLngBox, signal: AbortSignal): Promise<GfsHour> {
  const key = `${runUtcMs}|${fh}|${boxKey(box)}`;
  const hit = hourCache.get(key);
  if (hit) return hit;
  const url = `${baseUrl}/${GFS_FILTER_SCRIPT}?${gfsQuery(runUtcMs, fh, box)}`;
  let bytes: ArrayBuffer;
  try {
    bytes = await getBytes(url, signal);
  } catch (e) {
    const retry = !signal.aborted && !(e instanceof TimeoutError) && !(e instanceof HttpError && e.status < 500 && e.status !== 429);
    if (!retry) throw e;
    await new Promise<void>((resolve) => {
      const t = setTimeout(done, RETRY_BACKOFF_MS);
      function done() {
        clearTimeout(t);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    });
    bytes = await getBytes(url, signal);
  }
  const hour = gfsHourFromFields(decodeGrib2(bytes));
  if (hour.runUtcMs !== runUtcMs || hour.forecastHour !== fh) {
    throw new GribError(`file is for run ${new Date(hour.runUtcMs).toISOString()} f${hour.forecastHour}, not the one requested`);
  }
  hourCache.set(key, hour);
  return hour;
}

/**
 * Forecast grid for the trip window (departure - 6 h to arrival + 6 h, UTC) from NOAA GFS.
 *
 * - Run selection is the same rule for every client: the newest 00 / 06 / 12 / 18Z run at least 5 h
 *   old (by then the whole run has been seen published). It is confirmed by fetching the LAST frame
 *   the trip needs, a file that is wanted anyway; HTTP 404 there means "not published yet" and the
 *   previous run is tried (up to three runs). Any other failure rejects without trying older runs.
 *   The choice is kept for 20 minutes.
 * - At most MAX_FILES (16) files per call: frames are 1 h apart if the window fits, otherwise 2, 3, 6
 *   or 12 h (see planFrames); `meta.source` says which. Requests are paced as described at the top of
 *   this file and stop early if NOMADS keeps refusing; frames not loaded are NaN.
 * - Decoded files are cached in memory by run / hour / box, so moving the departure reuses them.
 * - Rejects with a plain-language Error if no frame could be loaded (the caller falls back to another
 *   grid source), or with AbortError if the caller aborts. Partial success resolves.
 */
export async function fetchNoaaWeatherGrid(
  timeline: TripTimeline,
  opts?: { maxCells?: number; corridorKm?: number },
  callerSignal?: AbortSignal,
  /** `onProgress(done, total)` counts files: ones already decoded this session are done at once. */
  onProgress?: ProgressFn,
): Promise<WeatherGrid> {
  const layout = planNoaaGrid(timeline, opts);
  const startUtcMs = Math.floor(timeline.departUtcMs / HOUR) * HOUR - PAD_HOURS * HOUR;
  const endUtcMs = Math.ceil(timeline.arriveUtcMs / HOUR) * HOUR + PAD_HOURS * HOUR;

  const budget = new AbortController();
  const onAbort = () => budget.abort();
  callerSignal?.addEventListener('abort', onAbort, { once: true });
  if (callerSignal?.aborted) budget.abort();
  const timer = setTimeout(() => budget.abort(), TOTAL_BUDGET_MS);
  const signal = budget.signal;
  const aborted = () => new DOMException('Aborted', 'AbortError');

  try {
    // ---- pick the run
    const candidates = candidateRuns(Date.now());
    const candKey = candidates.join(',');
    const bk = boxKey(layout.box);
    const framesFor = (run: number) => planFrames(run, startUtcMs, endUtcMs);
    let runUtcMs: number | null = null;
    let lastError = '';
    const hours = new Map<number, GfsHour>();
    if (
      runMemo &&
      runMemo.candidates === candKey &&
      runMemo.boxKey === bk &&
      Date.now() - runMemo.at < RUN_MEMO_MS &&
      framesFor(runMemo.runUtcMs).forecastHours.length > 0
    ) {
      runUtcMs = runMemo.runUtcMs;
    } else {
      for (const run of candidates) {
        const fhs = framesFor(run).forecastHours;
        if (fhs.length === 0) continue; // window entirely outside this run's range
        const probe = fhs[fhs.length - 1];
        try {
          hours.set(probe, await loadHour(run, probe, layout.box, signal));
          runUtcMs = run;
          break;
        } catch (e) {
          if (callerSignal?.aborted) throw aborted();
          const notYet = e instanceof HttpError && e.status === 404;
          lastError = notYet ? `run ${runParts(run).day} ${runParts(run).hour}Z is not published that far yet` : `NOMADS did not answer (${describe(e)})`;
          // Only "not published" is a reason to try an older run; a dead or refusing host is not.
          if (!notYet || signal.aborted) break;
        }
      }
      if (runUtcMs != null) runMemo = { runUtcMs, boxKey: bk, candidates: candKey, at: Date.now() };
    }
    if (runUtcMs == null) {
      const anyFrames = candidates.some((r) => framesFor(r).forecastHours.length > 0);
      throw new Error(
        anyFrames
          ? `NOAA GFS grid unavailable: ${lastError || 'no model run could be loaded'}.`
          : 'NOAA GFS grid unavailable: the trip is outside the 16-day GFS forecast range.',
      );
    }
    const run = runUtcMs;
    const plan = framesFor(run);

    // ---- fetch the remaining frames, in time order
    const queue = plan.forecastHours.filter((fh) => !hours.has(fh));
    const isCached = (fh: number) => hourCache.has(`${run}|${fh}|${bk}`);
    const progress = progressReporter(onProgress, plan.forecastHours.length, plan.forecastHours.length - queue.filter((fh) => !isCached(fh)).length);
    let firstFailure = '';
    let refusals = 0;
    let stopped = false;
    let next = 0;
    const worker = async () => {
      while (next < queue.length && !signal.aborted && !stopped) {
        const fh = queue[next++];
        const counted = isCached(fh);
        try {
          hours.set(fh, await loadHour(run, fh, layout.box, signal));
          refusals = 0;
          if (!counted) progress.add();
        } catch (e) {
          if (signal.aborted) return;
          progress.add();
          if (!firstFailure) firstFailure = e instanceof HttpError && e.status === 404 ? 'not published yet' : describe(e);
          // Two frames in a row refused or timed out (each already retried once): stop asking.
          if (refusal(e) || e instanceof TimeoutError) {
            refusals++;
            if (refusals >= 2) stopped = true;
          }
        }
      }
    };
    await Promise.all(Array.from({ length: MAX_CONCURRENT }, worker));
    if (callerSignal?.aborted) throw aborted();
    if (hours.size === 0) throw new Error(`NOAA GFS grid unavailable: ${firstFailure || lastError || 'no frames could be loaded'}.`);
    progress.finish();

    const missing = plan.forecastHours.filter((fh) => !hours.has(fh)).length;
    const notes: string[] = [];
    if (missing > 0) {
      const why = stopped ? `stopped: ${firstFailure}` : signal.aborted ? `${TOTAL_BUDGET_MS / 1000} s limit` : firstFailure || 'request failed';
      notes.push(`${missing} of ${plan.forecastHours.length} frames failed (${why})`);
    }
    if (plan.truncated) notes.push(`First ${plan.forecastHours.length} frames only`);
    return assembleNoaaGrid(layout, run, hours, startUtcMs, endUtcMs, plan.stepHours, notes.join('. '));
  } catch (e) {
    if (callerSignal?.aborted) throw aborted();
    throw e;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onAbort);
  }
}
