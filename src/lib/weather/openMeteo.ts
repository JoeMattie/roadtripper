/**
 * Open-Meteo forecast client (keyless, CORS-enabled, CC BY 4.0, free tier is NON-COMMERCIAL).
 *
 * Facts verified against the live API (2026-11-14):
 * - `latitude=a,b,c&longitude=x,y,z` returns a JSON ARRAY, one object per location in request
 *   order (extra `location_id` from the second one on). A single location returns a bare object.
 * - `timezone=auto&timeformat=unixtime` gives true UTC epoch seconds in `hourly.time` AND each
 *   location's IANA `timezone` + `utc_offset_seconds`. (With `timezone=auto` the series starts at
 *   local midnight; `start_hour` / `end_hour` are interpreted in the request's timezone.)
 * - Quota is counted PER LOCATION, not per HTTP request: the `X-RateLimit-Cost` header was 3.0 for 3
 *   locations, 400.0 for 400. Each location costs max(1, variables/10 * days/14), so 9 variables
 *   for 10 days is 1.0 and for 16 days 1.03. Limit header: 600 per minute (docs add 5,000 / hour,
 *   10,000 / day). Batching therefore saves round trips, not quota; the cache is what saves quota.
 * - Request line limit is about 8 kB (7.5 kB passes, 8.5 kB is HTTP 414). 100 locations at 2
 *   decimals is about 1.7 kB and about 1 MB of JSON for 9 variables x 10 days.
 * - Errors are HTTP 400 with `{ "error": true, "reason": "..." }`.
 * - In the US `best_match` equals `gfs_seamless`: HRRR for roughly the first 48 h, GFS after.
 * - Model run metadata: `/data/<model>/static/meta.json` with `last_run_initialisation_time`
 *   (epoch seconds). See `getModelRun` for which host actually serves it.
 */
import type { ForecastMeta, HourlySeries, PointForecast } from '../../types';

export const OPEN_METEO_ATTRIBUTION =
  'Weather data by Open-Meteo.com (CC BY 4.0). Free API tier: non-commercial use only.';

/** Same-origin proxy (edge-cached for 30 minutes), tried first; then the Open-Meteo host directly. */
export const OPEN_METEO_PROXY_BASE = '/api/openmeteo';
export const OPEN_METEO_DIRECT_BASE = 'https://api.open-meteo.com';
const FORECAST_PATH = '/v1/forecast';
/** In order of preference. The main API host answered 404 for these paths when checked; the sibling host served them. */
const META_HOSTS = ['https://api.open-meteo.com', 'https://previous-runs-api.open-meteo.com'];

/** Locations per HTTP request. Bounded by response size (about 10 kB per location), not by the URL. */
export const MAX_LOCATIONS_PER_REQUEST = 100;
const MAX_CONCURRENT_REQUESTS = 4;
/** Per request, on top of the caller's AbortSignal. The host has been seen to accept a connection and then hang. */
export const REQUEST_TIMEOUT_MS = 15_000;
/** 10 days from local midnight today covers a departure a week out plus a two-day drive. */
const FORECAST_DAYS = 10;
const HOURLY_VARS =
  'temperature_2m,precipitation,precipitation_probability,snowfall,wind_speed_10m,wind_gusts_10m,wind_direction_10m,weather_code,visibility';

/* ------------------------------------------------------------------- cache */

const STORAGE_PREFIX = 'rt.wx1.';
const memCache = new Map<string, unknown>();
let storageOk = true;

function storage(): Storage | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

/** Memory first, then sessionStorage (survives a reload, cleared with the tab). */
export function cacheGet<T>(key: string): T | undefined {
  const hit = memCache.get(key);
  if (hit !== undefined) return hit as T;
  const s = storage();
  if (!s) return undefined;
  try {
    const raw = s.getItem(STORAGE_PREFIX + key);
    if (raw == null) return undefined;
    const v = JSON.parse(raw) as T;
    memCache.set(key, v);
    return v;
  } catch {
    return undefined;
  }
}

export function cachePut(key: string, value: unknown): void {
  memCache.set(key, value);
  const s = storage();
  if (!s || !storageOk) return;
  try {
    s.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
  } catch {
    // Quota exceeded: keep the memory cache and stop writing to storage for this session.
    storageOk = false;
  }
}

/** Test hook. */
export function clearWeatherCache(): void {
  memCache.clear();
  modelRunCache = null;
  const s = storage();
  if (!s) return;
  try {
    for (let i = s.length - 1; i >= 0; i--) {
      const k = s.key(i);
      if (k && k.startsWith(STORAGE_PREFIX)) s.removeItem(k);
    }
  } catch {
    /* ignore */
  }
  storageOk = true;
}

/** Cache coordinate: about 1.1 km in latitude. This is also the coordinate sent to the API. */
export const roundCoord = (v: number): number => Math.round(v * 100) / 100;
export const coordKey = (lat: number, lng: number): string => `${roundCoord(lat).toFixed(2)},${roundCoord(lng).toFixed(2)}`;

/* --------------------------------------------------------------- transport */

function abortError(): Error {
  return new DOMException('Aborted', 'AbortError');
}

/** GET JSON with a timeout. Rejects with AbortError only when the caller's signal aborted. */
export async function getJson(url: string, signal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
  if (signal?.aborted) throw abortError();
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal, headers: { Accept: 'application/json' } });
    if (!res.ok) {
      let reason = '';
      try {
        reason = String(((await res.json()) as { reason?: unknown }).reason ?? '');
      } catch {
        /* body not JSON */
      }
      const err = new Error(`HTTP ${res.status}${reason ? `: ${reason}` : ''}`) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } catch (e) {
    if (signal?.aborted) throw abortError();
    if (ctl.signal.aborted) {
      const err = new Error(`no response from ${new URL(url).host} within ${Math.round(timeoutMs / 1000)} s`) as Error & { timedOut?: boolean };
      err.timedOut = true;
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

export type ProgressFn = (done: number, total: number) => void;

/**
 * Throttled progress reporting for a loading bar: `add(n)` counts finished network units and calls
 * `onProgress(done, total)` at most every 100 ms; `finish()` always reports done === total.
 * `done` never decreases and never exceeds `total`. A listener that throws is ignored.
 */
export function progressReporter(onProgress: ProgressFn | undefined, total: number, startDone = 0) {
  let done = Math.min(startDone, total);
  let lastAt = 0;
  let lastSent = -1;
  const send = (force: boolean) => {
    if (!onProgress || done === lastSent) return;
    const now = Date.now();
    if (!force && now - lastAt < 100) return;
    lastAt = now;
    lastSent = done;
    try {
      onProgress(done, total);
    } catch {
      /* a listener error must not break the load */
    }
  };
  send(true);
  return {
    add(n = 1) {
      done = Math.min(total, done + n);
      send(false);
    },
    finish() {
      done = total;
      send(true);
    },
  };
}

/** Run `worker` over `items` with at most `limit` in flight. Preserves order. */
export async function mapLimit<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await worker(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return out;
}

const PROXY_STRIKES = 3;
let omProxyBase: string | null = OPEN_METEO_PROXY_BASE;
let omProxyStrikes = 0;
let omProxyDown = false;

/** Use another proxy path, or null to always go direct (Node scripts). Resets the "proxy is down" memory. */
export function setOpenMeteoProxyBase(base: string | null): void {
  omProxyBase = base ? base.replace(/\/$/, '') : null;
  omProxyStrikes = 0;
  omProxyDown = false;
}
/** True once the proxy has been given up on for this session. */
export const openMeteoProxyIsDown = (): boolean => omProxyDown;

/**
 * GET JSON from the Open-Meteo forecast API; `pathAndQuery` starts with "/v1/forecast?".
 * Tries the proxy; if it is unreachable, times out, or answers non-2xx (including 429: that is the
 * proxy's shared address being rate-limited, and the visitor's own address may still have quota) or
 * non-JSON, the same request goes to api.open-meteo.com. After three proxy failures in a row that the
 * direct request recovered from, or one non-JSON answer, the proxy is skipped for the session.
 * Rejects with the DIRECT request's error when both fail; aborts propagate.
 */
export async function openMeteoGetJson(pathAndQuery: string, signal?: AbortSignal): Promise<unknown> {
  if (omProxyBase && !omProxyDown) {
    try {
      const value = await getJson(omProxyBase + pathAndQuery, signal);
      omProxyStrikes = 0;
      return value;
    } catch (e) {
      if (signal?.aborted) throw e;
      const direct = await getJson(OPEN_METEO_DIRECT_BASE + pathAndQuery, signal);
      if (e instanceof SyntaxError || ++omProxyStrikes >= PROXY_STRIKES) omProxyDown = true;
      return direct;
    }
  }
  return getJson(OPEN_METEO_DIRECT_BASE + pathAndQuery, signal);
}

/** One location object as Open-Meteo returns it. */
export interface OmLocation {
  latitude: number;
  longitude: number;
  elevation?: number | null;
  timezone?: string;
  utc_offset_seconds?: number;
  hourly?: { time: number[] } & Record<string, (number | null)[]>;
}

export interface OmBatchResult {
  /** Index-aligned with the requested points. null = that point's batch failed. */
  locations: (OmLocation | null)[];
  requestCount: number;
  failedRequests: number;
  errors: string[];
}

/**
 * Fetch many locations from the forecast endpoint (proxy first, then direct: see openMeteoGetJson): batches of MAX_LOCATIONS_PER_REQUEST, at most
 * MAX_CONCURRENT_REQUESTS in flight, a REQUEST_TIMEOUT_MS timeout each, one retry on network errors /
 * 429 / 5xx (not on timeouts). A batch that still
 * fails yields nulls for its points; only a caller abort rejects.
 * `params` must not contain latitude / longitude. Coordinates are sent as given, at 4 decimals.
 */
export async function fetchOpenMeteoLocations(
  points: { lat: number; lng: number }[],
  params: Record<string, string>,
  signal?: AbortSignal,
  /** Called once per batch when it settles (loaded or failed), with the number of points in it. */
  onBatchDone?: (pointCount: number) => void,
): Promise<OmBatchResult> {
  const result: OmBatchResult = {
    locations: new Array<OmLocation | null>(points.length).fill(null),
    requestCount: 0,
    failedRequests: 0,
    errors: [],
  };
  if (points.length === 0) return result;

  const batches: number[][] = [];
  for (let i = 0; i < points.length; i += MAX_LOCATIONS_PER_REQUEST) {
    const idx: number[] = [];
    for (let j = i; j < Math.min(points.length, i + MAX_LOCATIONS_PER_REQUEST); j++) idx.push(j);
    batches.push(idx);
  }
  const fmt = (v: number) => String(Math.round(v * 1e4) / 1e4);
  const tail = Object.entries(params)
    .map(([k, v]) => `${k}=${encodeURIComponent(v).replace(/%2C/g, ',').replace(/%3A/g, ':')}`)
    .join('&');

  await mapLimit(batches, MAX_CONCURRENT_REQUESTS, async (idx) => {
    // Coordinates stay in the caller's order, so the same route produces the same URLs (proxy cache hits).
    const url =
      `${FORECAST_PATH}?latitude=${idx.map((i) => fmt(points[i].lat)).join(',')}` +
      `&longitude=${idx.map((i) => fmt(points[i].lng)).join(',')}&${tail}`;
    result.requestCount++;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const json = await openMeteoGetJson(url, signal);
        const arr = (Array.isArray(json) ? json : [json]) as OmLocation[];
        if (arr.length !== idx.length) throw new Error(`Expected ${idx.length} locations, got ${arr.length}`);
        idx.forEach((pi, k) => {
          const loc = arr[k];
          result.locations[pi] = loc && loc.hourly && Array.isArray(loc.hourly.time) ? loc : null;
        });
        onBatchDone?.(idx.length);
        return;
      } catch (e) {
        if (signal?.aborted) throw abortError();
        const status = (e as { status?: number }).status;
        // A timeout is not retried: a hung host would otherwise hold the UI for two full timeouts.
        const retryable = !(e as { timedOut?: boolean }).timedOut && (status == null || status === 429 || status >= 500);
        if (attempt === 0 && retryable) {
          await sleep(status === 429 ? 3000 : 800, signal);
          continue;
        }
        result.failedRequests++;
        result.errors.push(e instanceof Error ? e.message : String(e));
        onBatchDone?.(idx.length);
        return;
      }
    }
  });
  return result;
}

/* --------------------------------------------------------------- model run */

export interface ModelRunInfo {
  /** NOAA GFS (0.13 deg) run initialisation: the model behind the forecast beyond about 48 h. */
  gfsInitUtcMs: number | null;
  /** NOAA HRRR run initialisation: blended in for the first 48 h or so over the contiguous US. */
  hrrrInitUtcMs: number | null;
  /** Host the metadata came from, or null when it could not be fetched. */
  host: string | null;
  checkedAtMs: number;
}

let modelRunCache: { at: number; promise: Promise<ModelRunInfo> } | null = null;
const MODEL_RUN_TTL_MS = 10 * 60_000;

async function fetchModelRun(): Promise<ModelRunInfo> {
  const init = async (host: string, model: string): Promise<number | null> => {
    try {
      const j = (await getJson(`${host}/data/${model}/static/meta.json`, undefined, 4000)) as {
        last_run_initialisation_time?: unknown;
      };
      const s = j.last_run_initialisation_time;
      return typeof s === 'number' && Number.isFinite(s) ? s * 1000 : null;
    } catch {
      return null;
    }
  };
  // All hosts at once (4 s timeout each) so a hung host cannot delay the forecast; first host in the list wins.
  const all = await Promise.all(
    META_HOSTS.map((host) => Promise.all([init(host, 'ncep_gfs013'), init(host, 'ncep_hrrr_conus')])),
  );
  for (let i = 0; i < META_HOSTS.length; i++) {
    const [gfs, hrrr] = all[i];
    if (gfs != null || hrrr != null) return { gfsInitUtcMs: gfs, hrrrInitUtcMs: hrrr, host: META_HOSTS[i], checkedAtMs: Date.now() };
  }
  return { gfsInitUtcMs: null, hrrrInitUtcMs: null, host: null, checkedAtMs: Date.now() };
}

/** Latest model run times from Open-Meteo's published metadata. Cached 10 minutes. Never rejects. */
export function getModelRun(): Promise<ModelRunInfo> {
  const now = Date.now();
  if (!modelRunCache || now - modelRunCache.at > MODEL_RUN_TTL_MS) {
    modelRunCache = { at: now, promise: fetchModelRun() };
  }
  return modelRunCache.promise;
}

/**
 * Cache generation id. Cached data is reused only while this is unchanged: the model run times when
 * known (HRRR updates hourly, GFS six-hourly), otherwise the wall-clock hour.
 */
export function runIdOf(run: ModelRunInfo): string {
  if (run.gfsInitUtcMs == null && run.hrrrInitUtcMs == null) return `h${Math.floor(Date.now() / 3_600_000)}`;
  return `r${(run.gfsInitUtcMs ?? 0) / 1000}.${(run.hrrrInitUtcMs ?? 0) / 1000}`;
}

/** Rough contiguous-US box: where best_match is known (checked) to be the NOAA GFS + HRRR blend. */
const inConus = (lat: number, lng: number) => lat >= 24 && lat <= 50 && lng >= -125.5 && lng <= -66;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "Nov 14 00Z" */
export function runLabel(utcMs: number): string {
  const d = new Date(utcMs);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${String(d.getUTCHours()).padStart(2, '0')}Z`;
}

/** Build the user-facing provenance for a set of locations. */
export function describeModelRun(
  run: ModelRunInfo,
  points: { lat: number; lng: number }[],
): { source: string; modelRunUtcMs: number | null } {
  // The model mix (GFS + HRRR) was only checked for the contiguous US, so no run time is claimed elsewhere.
  if ((points.length > 0 && !points.every((p) => inConus(p.lat, p.lng))) || run.gfsInitUtcMs == null) {
    return { source: 'Open-Meteo, run time unknown', modelRunUtcMs: null };
  }
  const hrrr = run.hrrrInitUtcMs != null ? ` + HRRR ${runLabel(run.hrrrInitUtcMs)}` : '';
  return { source: `Open-Meteo, GFS run ${runLabel(run.gfsInitUtcMs)}${hrrr}`, modelRunUtcMs: run.gfsInitUtcMs };
}

/* --------------------------------------------------------- point forecasts */

interface CachedPoint {
  runId: string;
  fc: PointForecast;
}

const col = (h: NonNullable<OmLocation['hourly']>, name: string, n: number): (number | null)[] => {
  const v = h[name];
  if (!Array.isArray(v)) return new Array<number | null>(n).fill(null);
  return v.length === n ? v.map((x) => (typeof x === 'number' && Number.isFinite(x) ? x : null)) : new Array<number | null>(n).fill(null);
};

/** Open-Meteo location object -> PointForecast (times to UTC ms, units already metric). */
export function parsePointForecast(loc: OmLocation, lat: number, lng: number, fetchedAtMs: number): PointForecast | null {
  const h = loc.hourly;
  if (!h || !Array.isArray(h.time) || h.time.length === 0) return null;
  const n = h.time.length;
  const series: HourlySeries = {
    timesUtcMs: h.time.map((s) => s * 1000),
    tempC: col(h, 'temperature_2m', n),
    precipMm: col(h, 'precipitation', n),
    precipProbPct: col(h, 'precipitation_probability', n),
    snowfallCm: col(h, 'snowfall', n),
    windKph: col(h, 'wind_speed_10m', n),
    gustKph: col(h, 'wind_gusts_10m', n),
    windDirDeg: col(h, 'wind_direction_10m', n),
    weatherCode: col(h, 'weather_code', n),
    visibilityM: col(h, 'visibility', n),
  };
  return {
    lat,
    lng,
    gridLat: loc.latitude,
    gridLng: loc.longitude,
    elevationM: typeof loc.elevation === 'number' ? loc.elevation : null,
    timezone: loc.timezone || 'UTC',
    utcOffsetS: loc.utc_offset_seconds ?? 0,
    series,
    fetchedAtMs,
  };
}

/** [first, last] timestamp that carries any wind / temperature data, or null. */
function seriesCoverage(s: HourlySeries): [number, number] | null {
  const has = (i: number) => s.windKph[i] != null || s.gustKph[i] != null || s.tempC[i] != null;
  let a = 0;
  let b = s.timesUtcMs.length - 1;
  while (a <= b && !has(a)) a++;
  while (b >= a && !has(b)) b--;
  return a <= b ? [s.timesUtcMs[a], s.timesUtcMs[b]] : null;
}

/**
 * Hourly forecasts for a list of points (index-aligned result). Points are snapped to 0.01 deg and
 * cached per snapped location + model run in memory and sessionStorage, so repeated calls for the same
 * points (e.g. after a departure-time change) make no network requests, and return the same objects,
 * until a new model run is out. `PointForecast.lat/lng` are the snapped coordinates actually sent to
 * the API (up to about 0.6 km from the caller's point, which can select a neighbouring model cell).
 * A failed batch yields nulls for its points; only an abort rejects.
 * `meta.coverageStart/End` is the window EVERY returned forecast covers.
 * `onProgress(done, total)` counts distinct locations: cached ones are done at once, the rest per batch.
 */
export async function fetchPointForecasts(
  points: { lat: number; lng: number }[],
  signal?: AbortSignal,
  onProgress?: ProgressFn,
): Promise<{ forecasts: (PointForecast | null)[]; meta: ForecastMeta }> {
  const run = await getModelRun();
  if (signal?.aborted) throw abortError();
  const runId = runIdOf(run);

  const keys = points.map((p) => coordKey(p.lat, p.lng));
  const byKey = new Map<string, PointForecast | null>();
  const missKeys: string[] = [];
  const missPoints: { lat: number; lng: number }[] = [];
  points.forEach((p, i) => {
    const key = keys[i];
    if (byKey.has(key)) return;
    const hit = cacheGet<CachedPoint>(`p|${key}`);
    if (hit && hit.runId === runId) {
      byKey.set(key, hit.fc);
    } else {
      byKey.set(key, null);
      missKeys.push(key);
      missPoints.push({ lat: roundCoord(p.lat), lng: roundCoord(p.lng) });
    }
  });

  const progress = progressReporter(onProgress, byKey.size, byKey.size - missPoints.length);
  let failed = 0;
  let failReason = '';
  if (missPoints.length > 0) {
    const res = await fetchOpenMeteoLocations(
      missPoints,
      {
        hourly: HOURLY_VARS,
        timezone: 'auto',
        timeformat: 'unixtime',
        wind_speed_unit: 'kmh',
        forecast_days: String(FORECAST_DAYS),
      },
      signal,
      (n) => progress.add(n),
    );
    if (res.errors.length) failReason = ` (${res.errors[0]})`;
    const now = Date.now();
    res.locations.forEach((loc, k) => {
      const fc = loc ? parsePointForecast(loc, missPoints[k].lat, missPoints[k].lng, now) : null;
      if (!fc) {
        failed++;
        return;
      }
      byKey.set(missKeys[k], fc);
      cachePut(`p|${missKeys[k]}`, { runId, fc } satisfies CachedPoint);
    });
  }

  progress.finish();

  let coverageStart: number | null = null;
  let coverageEnd: number | null = null;
  let oldestFetch: number | null = null;
  const forecasts = points.map((_p, i) => {
    const fc = byKey.get(keys[i]) ?? null;
    if (!fc) return null;
    const cov = seriesCoverage(fc.series);
    if (cov) {
      coverageStart = coverageStart == null ? cov[0] : Math.max(coverageStart, cov[0]);
      coverageEnd = coverageEnd == null ? cov[1] : Math.min(coverageEnd, cov[1]);
    }
    oldestFetch = oldestFetch == null ? fc.fetchedAtMs : Math.min(oldestFetch, fc.fetchedAtMs);
    return fc;
  });

  const { source, modelRunUtcMs } = describeModelRun(run, points);
  return {
    forecasts,
    meta: {
      source: failed > 0 ? `${source}. ${failed} of ${byKey.size} points failed${failReason}` : source,
      modelRunUtcMs,
      fetchedAtMs: oldestFetch ?? Date.now(),
      coverageStartUtcMs: coverageStart,
      coverageEndUtcMs: coverageEnd,
      attribution: OPEN_METEO_ATTRIBUTION,
    },
  };
}
