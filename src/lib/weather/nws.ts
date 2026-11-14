/**
 * NWS gridpoint forecast as a route-forecast source (api.weather.gov: keyless, US only, CORS open).
 * Output has the same shape as openMeteo.fetchPointForecasts, so evaluate / hazards / optimize work unchanged.
 *
 * What the live API returns (checked 2026-11-14 for Weed, CA = MFR 113,29):
 * - `/points/{lat},{lng}` -> forecast office + 2.5 km grid cell, IANA time zone, and the forecast,
 *   county and fire-weather zone URLs. HTTP 404 "InvalidPoint" outside NWS coverage. Cacheable 24 h.
 * - `/gridpoints/{wfo}/{x},{y}` -> about 200 kB: `updateTime` (when the office last issued the grid),
 *   `validTimes`, and one layer per element, each `{ uom, values: [{ validTime: "start/duration", value }] }`.
 *   Units seen: temperature degC, windSpeed / windGust km/h, windDirection degrees, probability percent,
 *   quantitativePrecipitation / snowfallAmount / iceAccumulation mm, visibility m.
 * - Intervals are irregular. Temperature is mostly 1 h; wind goes from 1 h to 3, 6 and 12 h blocks further
 *   out; precipitation, snowfall and ice are always 6 h totals; visibility only reaches about 36 h ahead.
 * - `weather` is a list of { coverage, weather, intensity } per interval, e.g. likely / rain / light.
 * - Horizon about 7 days from the issue time.
 *
 * Decisions (also stated in the result note):
 * - Instantaneous layers (temperature, wind, gust, direction, probability, visibility): every hour inside
 *   an interval gets the interval's value, so far-out wind is a step function, not a smooth curve.
 * - Accumulations: a 6 h total is spread evenly over its six hours. HourlySeries precipitation is "the
 *   hour ending at the timestamp", so the interval [t, t + 6 h) fills timestamps t + 1 h .. t + 6 h.
 *   The true timing inside the six hours is unknown; peak hourly rates are therefore understated.
 * - snowfallAmount (mm of snow depth) is converted to cm.
 * - A layer that is absent, has an unrecognised unit, or does not cover an hour is null there, never 0.
 * - Weather code: see nwsWeatherCode. Only weather the forecaster calls likely or better (or areas /
 *   patchy / widespread etc.) sets a precipitation / fog / thunder code; "chance" and "slight chance"
 *   do not, so a 20 % chance of freezing rain does not trip the severe icing rule.
 */
import type { ForecastMeta, HourlySeries, PointForecast } from '../../types';
import { tzOffsetMs } from '../format';
import { cacheGet, cachePut, coordKey, getJson, mapLimit, progressReporter, roundCoord } from './openMeteo';
import type { ProgressFn } from './openMeteo';

export const NWS_ATTRIBUTION = 'Forecast: US National Weather Service (api.weather.gov), public domain.';
const HOUR = 3_600_000;
const CONCURRENCY = 6;
const REQUEST_TIMEOUT_MS = 15_000;
/**
 * Whole-call budget. About 140 requests for a long route can take well over 25 s on a poor mobile
 * connection; when the budget runs out, whatever has loaded is returned as a partial result.
 */
let TOTAL_BUDGET_MS = 75_000;
/** Test hook: change the whole-call budget. */
export function setNwsBudgetMs(ms: number): void {
  TOTAL_BUDGET_MS = ms;
}
/** Gridpoint data is served with max-age 3600; reuse a cell for that long. */
const CELL_TTL_MS = 60 * 60_000;

/* ----------------------------------------------------------------- parsing */

/** ISO 8601 duration with days / hours / minutes ("PT6H", "P1DT6H", "P7DT7H") to ms. NaN if not understood. */
export function parseIsoDurationMs(s: string): number {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(s);
  if (!m || (!m[1] && !m[2] && !m[3])) return NaN;
  return (Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * HOUR + Number(m[3] ?? 0) * 60_000;
}

/** "2026-11-13T18:00:00+00:00/PT6H" -> [startMs, endMs), or null. */
export function parseValidTime(s: unknown): [number, number] | null {
  if (typeof s !== 'string') return null;
  const [a, b] = s.split('/');
  const start = Date.parse(a);
  const dur = parseIsoDurationMs(b ?? '');
  return Number.isNaN(start) || Number.isNaN(dur) || dur <= 0 ? null : [start, start + dur];
}

type Quantity = 'speed' | 'temp' | 'length_mm' | 'length_m' | 'percent' | 'angle';

/** Multiply-and-offset conversion to this app's units (km/h, deg C, mm, m, %, degrees). null = unknown unit. */
function converter(uom: unknown, q: Quantity): ((v: number) => number) | null {
  const u = String(uom ?? '').replace(/^(wmoUnit|nwsUnit|uc|unit):/, '');
  const id = (v: number) => v;
  switch (q) {
    case 'speed':
      if (u === 'km_h-1') return id;
      if (u === 'm_s-1') return (v) => v * 3.6;
      if (u === 'kn' || u === 'kt' || u === '[kn_i]') return (v) => v * 1.852;
      if (u === 'mi_h-1' || u === '[mi_i].h-1') return (v) => v * 1.609344;
      return null;
    case 'temp':
      if (u === 'degC' || u === 'Cel') return id;
      if (u === 'degF' || u === '[degF]') return (v) => ((v - 32) * 5) / 9;
      if (u === 'K') return (v) => v - 273.15;
      return null;
    case 'length_mm':
      if (u === 'mm') return id;
      if (u === 'cm') return (v) => v * 10;
      if (u === 'm') return (v) => v * 1000;
      if (u === '[in_i]' || u === 'in') return (v) => v * 25.4;
      return null;
    case 'length_m':
      if (u === 'm') return id;
      if (u === 'km') return (v) => v * 1000;
      if (u === '[mi_i]' || u === 'mi') return (v) => v * 1609.344;
      return null;
    case 'percent':
      return u === 'percent' || u === '%' ? id : null;
    case 'angle':
      return u === 'degree_(angle)' || u === 'deg' ? id : null;
  }
}

interface Layer {
  uom?: unknown;
  values?: { validTime?: unknown; value?: unknown }[];
}

/** Every hour inside an interval takes the interval's value. */
function fillInstant(out: (number | null)[], t0: number, layer: Layer | undefined, q: Quantity): void {
  const conv = layer ? converter(layer.uom, q) : null;
  if (!layer || !conv) return;
  for (const v of layer.values ?? []) {
    const span = parseValidTime(v.validTime);
    if (!span || typeof v.value !== 'number' || !Number.isFinite(v.value)) continue;
    const val = conv(v.value);
    for (let t = Math.ceil(span[0] / HOUR) * HOUR; t < span[1]; t += HOUR) {
      const i = (t - t0) / HOUR;
      if (i >= 0 && i < out.length) out[i] = val;
    }
  }
}

/** An interval total is spread evenly over its hours; each hour's share is stored at the hour's END. */
function fillAccumulation(out: (number | null)[], t0: number, layer: Layer | undefined, scale: number): void {
  const conv = layer ? converter(layer.uom, 'length_mm') : null;
  if (!layer || !conv) return;
  for (const v of layer.values ?? []) {
    const span = parseValidTime(v.validTime);
    if (!span || typeof v.value !== 'number' || !Number.isFinite(v.value)) continue;
    const hours = (span[1] - span[0]) / HOUR;
    if (!(hours > 0)) continue;
    const per = (conv(v.value) * scale) / hours;
    for (let t = Math.floor(span[0] / HOUR) * HOUR + HOUR; t <= span[1]; t += HOUR) {
      const i = (t - t0) / HOUR;
      if (i >= 0 && i < out.length) out[i] = Math.round(per * 1000) / 1000;
    }
  }
}

interface NwsWeatherItem {
  coverage?: string | null;
  weather?: string | null;
  intensity?: string | null;
}

/** Coverage / probability words that mean "expect it", as opposed to chance / slight_chance / isolated. */
const EXPECTED = new Set(['likely', 'definite', 'occasional', 'periods', 'frequent', 'intermittent', 'numerous', 'widespread', 'scattered', 'areas', 'patchy', 'brief']);

/**
 * NWS weather list + sky cover -> the WMO code family this app uses (labels and hazard rules):
 * freezing rain 66/67, freezing drizzle 56, thunderstorms 95, snow 71/73/75, snow showers 85/86,
 * sleet 77, rain 61/63/65, rain showers 80/81/82, drizzle 51/53/55, fog 45 (freezing / ice fog 48).
 * With no expected weather: sky cover < 25 % clear (0), < 50 % 1, < 88 % 2, else overcast (3);
 * null when sky cover is unknown too. When several are listed the most hazardous wins.
 */
export function nwsWeatherCode(items: NwsWeatherItem[] | null | undefined, skyCoverPct: number | null): number | null {
  let best = 0;
  let code: number | null = null;
  for (const it of items ?? []) {
    const w = it?.weather;
    if (!w || !EXPECTED.has(String(it.coverage ?? ''))) continue;
    const heavy = it.intensity === 'heavy';
    const mod = it.intensity === 'moderate';
    const pick = (light: number, moderate: number, hvy: number) => (heavy ? hvy : mod ? moderate : light);
    let rank = 0;
    let c = 0;
    if (w === 'freezing_rain') [rank, c] = [9, heavy ? 67 : 66];
    else if (w === 'freezing_drizzle') [rank, c] = [8, heavy ? 57 : 56];
    else if (w === 'thunderstorms') [rank, c] = [7, 95];
    else if (w === 'snow' || w === 'blowing_snow') [rank, c] = [6, pick(71, 73, 75)];
    else if (w === 'snow_showers') [rank, c] = [6, heavy ? 86 : 85];
    else if (w === 'sleet' || w === 'ice_pellets' || w === 'hail') [rank, c] = [5, 77];
    else if (w === 'rain') [rank, c] = [4, pick(61, 63, 65)];
    else if (w === 'rain_showers') [rank, c] = [4, pick(80, 81, 82)];
    else if (w === 'drizzle') [rank, c] = [3, pick(51, 53, 55)];
    else if (w === 'freezing_fog' || w === 'ice_fog') [rank, c] = [2, 48];
    else if (w === 'fog') [rank, c] = [2, 45];
    if (rank > best) {
      best = rank;
      code = c;
    }
  }
  if (code != null) return code;
  if (skyCoverPct == null) return null;
  return skyCoverPct < 25 ? 0 : skyCoverPct < 50 ? 1 : skyCoverPct < 88 ? 2 : 3;
}

export interface NwsGridpointProps {
  updateTime?: string;
  validTimes?: string;
  elevation?: { unitCode?: string; value?: number | null };
  [layer: string]: unknown;
}

/**
 * Raw gridpoint properties -> hourly series on a UTC hour axis spanning every layer that has data.
 * Returns null if no usable layer is present.
 */
export function parseNwsGridpoint(props: NwsGridpointProps): HourlySeries | null {
  const L = (name: string) => props[name] as Layer | undefined;
  const names = ['temperature', 'windSpeed', 'windGust', 'windDirection', 'probabilityOfPrecipitation', 'quantitativePrecipitation', 'snowfallAmount', 'visibility', 'skyCover', 'weather'];
  let lo = Infinity;
  let hi = -Infinity;
  for (const n of names) {
    for (const v of L(n)?.values ?? []) {
      const span = parseValidTime(v.validTime);
      if (!span) continue;
      if (span[0] < lo) lo = span[0];
      if (span[1] > hi) hi = span[1];
    }
  }
  if (!(hi > lo)) return null;
  const t0 = Math.floor(lo / HOUR) * HOUR;
  const n = Math.min(24 * 12, Math.floor((hi - t0) / HOUR) + 1);
  const blank = () => new Array<number | null>(n).fill(null);
  const s: HourlySeries = {
    timesUtcMs: Array.from({ length: n }, (_, i) => t0 + i * HOUR),
    tempC: blank(),
    precipMm: blank(),
    precipProbPct: blank(),
    snowfallCm: blank(),
    windKph: blank(),
    gustKph: blank(),
    windDirDeg: blank(),
    weatherCode: blank(),
    visibilityM: blank(),
  };
  fillInstant(s.tempC, t0, L('temperature'), 'temp');
  fillInstant(s.windKph, t0, L('windSpeed'), 'speed');
  fillInstant(s.gustKph, t0, L('windGust'), 'speed');
  fillInstant(s.windDirDeg, t0, L('windDirection'), 'angle');
  fillInstant(s.precipProbPct, t0, L('probabilityOfPrecipitation'), 'percent');
  fillInstant(s.visibilityM, t0, L('visibility'), 'length_m');
  fillAccumulation(s.precipMm, t0, L('quantitativePrecipitation'), 1);
  fillAccumulation(s.snowfallCm, t0, L('snowfallAmount'), 0.1);

  const sky = blank();
  fillInstant(sky, t0, L('skyCover'), 'percent');
  const wx: (NwsWeatherItem[] | null)[] = new Array(n).fill(null);
  for (const v of L('weather')?.values ?? []) {
    const span = parseValidTime(v.validTime);
    if (!span || !Array.isArray(v.value)) continue;
    for (let t = Math.ceil(span[0] / HOUR) * HOUR; t < span[1]; t += HOUR) {
      const i = (t - t0) / HOUR;
      if (i >= 0 && i < n) wx[i] = v.value as NwsWeatherItem[];
    }
  }
  for (let i = 0; i < n; i++) s.weatherCode[i] = wx[i] == null && sky[i] == null ? null : nwsWeatherCode(wx[i], sky[i]);

  const any = [s.tempC, s.windKph, s.gustKph, s.precipMm].some((a) => a.some((v) => v != null));
  return any ? s : null;
}

/* ------------------------------------------------------------------- fetch */

/** Cached `/points` answer. `cell` is null outside NWS coverage. */
export interface NwsPointInfo {
  cell: string | null; // "MFR/113,29"
  timezone: string | null;
  /** "forecast/CAZ081", "county/CAC093", "fire/CAZ281": the same ids alerts.ts matches on. */
  zones: string[];
}

/** The `/points` lookup for a location if this session already has it (shared with alerts.ts). */
export function cachedNwsPoint(lat: number, lng: number): NwsPointInfo | undefined {
  return cacheGet<NwsPointInfo>(`np|${coordKey(lat, lng)}`);
}

interface CachedCell {
  fetchedAtMs: number;
  updateUtcMs: number | null;
  gridLat: number;
  gridLng: number;
  elevationM: number | null;
  series: HourlySeries;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; reason: string };

/* Same-origin proxy first (edge-cached, sends a User-Agent), then api.weather.gov directly. */
export const NWS_PROXY_BASE = '/api/nws';
export const NWS_DIRECT_BASE = 'https://api.weather.gov';
/** Proxy failures in a row (where the direct request then worked) before the proxy is skipped for the session. */
const PROXY_STRIKES = 3;
let proxyBase: string | null = NWS_PROXY_BASE;
let proxyStrikes = 0;
let proxyDown = false;

/** Use another proxy path, or null to always go direct (Node scripts). Resets the "proxy is down" memory. */
export function setNwsProxyBase(base: string | null): void {
  proxyBase = base ? base.replace(/\/$/, '') : null;
  proxyStrikes = 0;
  proxyDown = false;
}
/** True once the proxy has been given up on for this session. */
export const nwsProxyIsDown = (): boolean => proxyDown;

/**
 * GET JSON from NWS: `path` is everything after the host, e.g. "/points/41.42,-122.39".
 * Tries the proxy; if that is unreachable, times out, or answers non-2xx or non-JSON, tries
 * api.weather.gov directly (so an upstream 404 is confirmed at the source, not taken from the proxy).
 * After three proxy failures in a row that the direct request recovered from, or one response that is
 * not JSON at all, the proxy is skipped for the rest of the session so requests are not doubled.
 * Rejects like getJson (error.status for HTTP errors, error.timedOut for timeouts); aborts propagate.
 */
export async function nwsGetJson(path: string, signal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
  if (proxyBase && !proxyDown) {
    try {
      const value = await getJson(proxyBase + path, signal, timeoutMs);
      proxyStrikes = 0;
      return value;
    } catch (e) {
      if (signal?.aborted) throw e;
      const direct = await getJson(NWS_DIRECT_BASE + path, signal, timeoutMs); // throws if NWS itself fails
      const notJson = e instanceof SyntaxError;
      if (notJson || ++proxyStrikes >= PROXY_STRIKES) proxyDown = true;
      return direct;
    }
  }
  return getJson(NWS_DIRECT_BASE + path, signal, timeoutMs);
}

/** nwsGetJson with one retry on network errors and 5xx (api.weather.gov returns intermittent 500 / 503). Aborts propagate. */
async function nwsGet(path: string, signal: AbortSignal): Promise<Outcome<unknown> & { status?: number }> {
  let reason = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return { ok: true, value: await nwsGetJson(path, signal) };
    } catch (e) {
      if (signal.aborted) throw e;
      const status = (e as { status?: number }).status;
      reason = e instanceof Error ? e.message : String(e);
      const timedOut = (e as { timedOut?: boolean }).timedOut;
      if (timedOut || (status != null && status < 500)) return { ok: false, reason, status };
      if (attempt === 0) await new Promise((r) => setTimeout(r, 400));
    }
  }
  return { ok: false, reason };
}

async function lookupPoint(lat: number, lng: number, signal: AbortSignal): Promise<Outcome<NwsPointInfo>> {
  const key = `np|${coordKey(lat, lng)}`;
  const hit = cacheGet<NwsPointInfo>(key);
  if (hit) return { ok: true, value: hit };
  const res = await nwsGet(`/points/${roundCoord(lat)},${roundCoord(lng)}`, signal);
  let info: NwsPointInfo;
  if (res.ok) {
    const p = ((res.value as { properties?: Record<string, unknown> }).properties ?? {}) as Record<string, unknown>;
    const zones: string[] = [];
    for (const u of [p.forecastZone, p.county, p.fireWeatherZone]) {
      const m = /\/zones\/([a-z]+)\/([A-Z0-9]+)$/.exec(String(u ?? ''));
      if (m) zones.push(`${m[1]}/${m[2]}`);
    }
    const ok = typeof p.gridId === 'string' && Number.isFinite(p.gridX) && Number.isFinite(p.gridY);
    info = { cell: ok ? `${p.gridId}/${p.gridX},${p.gridY}` : null, timezone: typeof p.timeZone === 'string' ? p.timeZone : null, zones };
  } else if (res.status === 404) {
    info = { cell: null, timezone: null, zones: [] }; // outside NWS coverage: a stable answer, cache it
  } else {
    return { ok: false, reason: res.reason };
  }
  cachePut(key, info);
  return { ok: true, value: info };
}

async function loadCell(cell: string, signal: AbortSignal): Promise<Outcome<CachedCell>> {
  const key = `ng|${cell}`;
  const hit = cacheGet<CachedCell>(key);
  if (hit && Date.now() - hit.fetchedAtMs < CELL_TTL_MS) return { ok: true, value: hit };
  // Path built from office + cell, not from the absolute URL in the /points answer, so it stays on the proxy.
  const res = await nwsGet(`/gridpoints/${cell}`, signal);
  if (!res.ok) return { ok: false, reason: res.reason };
  const feature = res.value as { geometry?: { type?: string; coordinates?: number[][][] } | null; properties?: NwsGridpointProps };
  const props = feature.properties ?? {};
  const series = parseNwsGridpoint(props);
  if (!series) return { ok: false, reason: 'gridpoint has no forecast data' };
  let gridLat = NaN;
  let gridLng = NaN;
  const ring = feature.geometry?.type === 'Polygon' ? feature.geometry.coordinates?.[0] : undefined;
  if (ring && ring.length > 1) {
    const pts = ring.slice(0, -1);
    gridLng = pts.reduce((s, p) => s + p[0], 0) / pts.length;
    gridLat = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  }
  const update = Date.parse(String(props.updateTime ?? ''));
  const elev = props.elevation;
  const value: CachedCell = {
    fetchedAtMs: Date.now(),
    updateUtcMs: Number.isNaN(update) ? null : update,
    gridLat,
    gridLng,
    elevationM: elev && typeof elev.value === 'number' && String(elev.unitCode ?? '').endsWith(':m') ? elev.value : null,
    series,
  };
  cachePut(key, value);
  return { ok: true, value };
}

/**
 * Hourly NWS forecasts for a list of points (index-aligned), in the same shape as fetchPointForecasts.
 *
 * Two requests per distinct location the first time (`/points`, then `/gridpoints`), fewer when samples
 * share a grid cell; `/points` answers are cached for the session and gridpoint data for an hour, so a
 * departure-time change makes no requests. Requests go to the same-origin proxy first, then to
 * api.weather.gov directly (see nwsGetJson). Six in flight, 15 s timeout each, one retry on 5xx, 75 s
 * budget overall: when it runs out the points that have loaded are returned with status 'partial'.
 * Points outside the US, or whose requests fail, are null. Never rejects except with AbortError when
 * the caller aborts. `onProgress(done, total)` counts two requests per distinct point.
 *
 * `meta.modelRunUtcMs` is the OLDEST office issue time (`updateTime`) among the cells used; offices
 * update independently. `meta.coverageStart/End` is the window every returned forecast has wind for.
 */
export async function fetchNwsPointForecasts(
  points: { lat: number; lng: number }[],
  callerSignal?: AbortSignal,
  onProgress?: ProgressFn,
): Promise<{ forecasts: (PointForecast | null)[]; meta: ForecastMeta; status: 'ready' | 'partial' | 'unavailable'; note: string }> {
  const budget = new AbortController();
  const onAbort = () => budget.abort();
  callerSignal?.addEventListener('abort', onAbort, { once: true });
  if (callerSignal?.aborted) budget.abort();
  const timer = setTimeout(() => budget.abort(), TOTAL_BUDGET_MS);
  const signal = budget.signal;

  const keys = points.map((p) => coordKey(p.lat, p.lng));
  const uniq = [...new Set(keys)];
  const infos = new Map<string, NwsPointInfo>();
  const cells = new Map<string, CachedCell>();
  const reasons: string[] = [];
  let timedOut = false;
  // Progress counts two network units per distinct point: its lookup and its grid cell.
  const progress = progressReporter(onProgress, uniq.length * 2);
  try {
    const byKey = new Map(points.map((p, i) => [keys[i], p]));
    // Each point is taken all the way to its forecast before the next starts, so that when the
    // budget runs out the points already handled are complete rather than all half done.
    const cellLoads = new Map<string, Promise<Outcome<CachedCell>>>();
    await mapLimit(uniq, CONCURRENCY, async (key) => {
      const p = byKey.get(key)!;
      const r = await lookupPoint(p.lat, p.lng, signal);
      progress.add();
      if (!r.ok) {
        reasons.push(r.reason);
        progress.add();
        return;
      }
      infos.set(key, r.value);
      const cell = r.value.cell;
      if (cell) {
        let load = cellLoads.get(cell);
        if (!load) {
          load = loadCell(cell, signal);
          cellLoads.set(cell, load);
        }
        const c = await load;
        if (c.ok) cells.set(cell, c.value);
        else reasons.push(c.reason);
      }
      progress.add();
    });
  } catch (e) {
    if (callerSignal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (signal.aborted) timedOut = true;
    else reasons.push(e instanceof Error ? e.message : String(e));
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onAbort);
  }
  progress.finish();

  const now = Date.now();
  const built = new Map<string, PointForecast | null>();
  let outsideUs = 0;
  let failed = 0;
  for (const key of uniq) {
    const info = infos.get(key);
    const cell = info?.cell ? cells.get(info.cell) : undefined;
    if (!info || !cell) {
      if (info && !info.cell) outsideUs++;
      else failed++;
      built.set(key, null);
      continue;
    }
    const [lat, lng] = key.split(',').map(Number);
    const timezone = info.timezone || 'UTC';
    let utcOffsetS = 0;
    try {
      utcOffsetS = Math.round(tzOffsetMs(now, timezone) / 1000);
    } catch {
      /* unknown zone id: leave 0 */
    }
    built.set(key, {
      lat,
      lng,
      gridLat: Number.isFinite(cell.gridLat) ? cell.gridLat : lat,
      gridLng: Number.isFinite(cell.gridLng) ? cell.gridLng : lng,
      elevationM: cell.elevationM,
      timezone,
      utcOffsetS,
      series: cell.series,
      fetchedAtMs: cell.fetchedAtMs,
    });
  }
  const forecasts = keys.map((k) => built.get(k) ?? null);

  let covStart: number | null = null;
  let covEnd: number | null = null;
  let oldestIssue: number | null = null;
  let oldestFetch: number | null = null;
  const offices = new Set<string>();
  for (const [id, c] of cells) {
    offices.add(id.split('/')[0]);
    const s = c.series;
    let a = 0;
    let b = s.timesUtcMs.length - 1;
    while (a <= b && s.windKph[a] == null && s.gustKph[a] == null) a++;
    while (b >= a && s.windKph[b] == null && s.gustKph[b] == null) b--;
    if (a <= b) {
      covStart = covStart == null ? s.timesUtcMs[a] : Math.max(covStart, s.timesUtcMs[a]);
      covEnd = covEnd == null ? s.timesUtcMs[b] : Math.min(covEnd, s.timesUtcMs[b]);
    }
    if (c.updateUtcMs != null) oldestIssue = oldestIssue == null ? c.updateUtcMs : Math.min(oldestIssue, c.updateUtcMs);
    oldestFetch = oldestFetch == null ? c.fetchedAtMs : Math.min(oldestFetch, c.fetchedAtMs);
  }

  const have = uniq.length - outsideUs - failed;
  const status = have === 0 ? 'unavailable' : outsideUs + failed > 0 ? 'partial' : 'ready';
  const problems: string[] = [];
  if (outsideUs > 0) problems.push(`${outsideUs} of ${uniq.length} points outside NWS coverage`);
  if (failed > 0) {
    const limit = `${TOTAL_BUDGET_MS / 1000} s limit`;
    problems.push(
      timedOut && have > 0
        ? `${have} of ${uniq.length} points loaded (${limit})`
        : `${failed} of ${uniq.length} points failed (${timedOut ? limit : (reasons[0] ?? 'request failed')})`,
    );
  }
  const officeList = [...offices].sort().join(', ');
  let note: string;
  if (status === 'unavailable') {
    note = uniq.length === 0 ? 'No route points.' : outsideUs === uniq.length ? 'NWS covers the US only.' : `NWS forecast unavailable: ${problems.join('; ')}.`;
  } else {
    note = problems.length ? `${problems.join('; ')}.` : `Offices ${officeList}`;
  }
  return {
    forecasts,
    meta: {
      source: officeList ? `NWS gridpoint forecast, offices ${officeList}` : 'NWS gridpoint forecast',
      modelRunUtcMs: oldestIssue,
      fetchedAtMs: oldestFetch ?? now,
      coverageStartUtcMs: covStart,
      coverageEndUtcMs: covEnd,
      attribution: NWS_ATTRIBUTION,
    },
    status,
    note,
  };
}
