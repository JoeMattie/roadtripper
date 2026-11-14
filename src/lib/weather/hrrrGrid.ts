/**
 * Forecast grid for the animated map layer from NOAA HRRR (3 km, hourly, CONUS), continued with GFS
 * 0.25 degree beyond HRRR's horizon. Drop-in alternative to grid.ts `fetchWeatherGrid`: same WeatherGrid
 * shape. Model approximation: NOT radar.
 *
 * HRRR is a Lambert conformal GRIB product of about 130 MB per forecast hour, so it is decoded, rotated
 * to earth-relative winds and regridded server-side by the `roadtripper-hrrr` Modal app
 * (modal/hrrr_service.py). This module talks to it through the same-origin proxy `/api/hrrr/*`, which
 * adds the access key:
 *
 *   GET /api/hrrr/latest
 *     -> { token, hrrr, hrrrExt, gfs, coverage: { startUtc, endUtc, hrrrEndUtc }, ... }
 *     `token` names the model runs in use, e.g. "2026111404-2026111400-2026111400"
 *     (newest HRRR run, newest 48 h HRRR run, newest GFS run).
 *   GET /api/hrrr/grid?south=&west=&north=&east=&start=&end=&step=&run=<token>
 *     whole-degree box, start / end as YYYYMMDDHH (UTC), step in degrees. With `run` the response is
 *     immutable and byte-identical per URL, so the edge and the browser cache it. Parameters are always
 *     sent in this order.
 *
 * Response ("RTG1", little endian): "RTG1", uint32 header length, JSON header (padded to 4 bytes), then
 * a zlib stream. Inflated, it holds one int16 plane per header.fields entry, nT * nLat * nLng values in
 * [t][lat ascending][lng ascending] order, byte-shuffled (all low bytes, then all high bytes) and, when
 * field.predictor is "time", stored as differences from the previous frame (int16 wraparound).
 * value = q * field.scale; q == field.nodata means no data. Fields: windU / windV (km/h, eastward /
 * northward, direction of motion), gustKph, precipMm (mm in the hour ending at each time), tempC.
 * The header lists, per frame, which model run it came from.
 */
import type { TripTimeline, WeatherGrid } from '../../types';
import { planGrid } from './grid';

const HOUR = 3_600_000;

/** Same-origin proxy path; the Worker (and the Vite dev proxy) forwards it to the Modal app with the key. */
export const HRRR_PROXY_BASE = '/api/hrrr';
export const HRRR_GRID_ATTRIBUTION = 'NOAA HRRR / GFS via NOAA Open Data';
export const HRRR_GRID_DEFAULTS = { stepDeg: 0.1 } as const;
/** Margin around the route's bounding box for the unmasked layer. */
export const HRRR_BOX_PAD_KM = 150;
/** What the service can fill: its GFS window (HRRR's CONUS domain lies inside it). */
export const HRRR_SERVICE_BOX = { south: 20, north: 55, west: -135, east: -59 } as const;
/**
 * Lattice nodes x hourly frames per request. Responses measure 2.3 to 3.0 bytes per node-frame (finer
 * lattices compress better), so this keeps a download at or under about 2 MB.
 */
export const HRRR_NODE_FRAME_BUDGET = 700_000;

/** Lattice spacings the service accepts. */
export const HRRR_STEPS = [0.05, 0.1, 0.125, 0.2, 0.25] as const;

/** Hours requested either side of the trip (clamped to what the model runs cover). */
const PAD_HOURS = 6;
/** Service limit on the window length, in hourly frames. */
const MAX_WINDOW_HOURS = 132;
const LATEST_TIMEOUT_MS = 20_000;
/** Generous: a request for a run that is not cached yet makes the service ingest it first (up to about a minute). */
const GRID_TIMEOUT_MS = 100_000;

let baseUrl: string = HRRR_PROXY_BASE;

/** Point the fetcher somewhere else (tests). */
export function setHrrrBaseUrl(url: string): void {
  baseUrl = url.replace(/\/$/, '');
}

/* ------------------------------------------------------------------- types */

export interface HrrrGridSource {
  model: 'hrrr' | 'gfs';
  /** YYYYMMDDHH, UTC. */
  run: string;
  runUtcMs: number;
  label: string;
}

/** WeatherGrid plus where each frame came from. */
export interface HrrrWeatherGrid extends WeatherGrid {
  sources: HrrrGridSource[];
  /** Per entry of timesUtcMs: index into `sources`, or -1 for an hour no run covered. */
  frameSource: number[];
  /** Run token the grid was built from. */
  runToken: string;
  /** Whole-degree box that was requested (planHrrrRequest's box). The lattice spans it unless corridorKm trimmed it. */
  box: HrrrBox;
}

export interface HrrrLatest {
  token: string;
  coverage: { startUtc: string; endUtc: string; hrrrEndUtc: string | null };
}

interface RtgField {
  name: string;
  scale: number;
  nodata: number;
  predictor?: string;
}

interface RtgHeader {
  format: string;
  token: string;
  stepDeg: number;
  nLat: number;
  nLng: number;
  lat0: number;
  lng0: number;
  times: string[];
  sources: { model: string; run: string; runUtc: string; label: string }[];
  frameSource: number[];
  frameForecastHour: number[];
  fields: RtgField[];
  payload: { compression: string; bytes: number; rawBytes: number };
}

/** A decoded /grid response on the service's own lattice (the whole requested box, no corridor mask). */
export interface HrrrGridResponse {
  header: RtgHeader;
  lats: number[];
  lngs: number[];
  timesUtcMs: number[];
  /** Physical values per field name, [t][lat][lng] flattened, NaN where no data. */
  fields: Record<string, Float32Array>;
}

/* ---------------------------------------------------------------- decoding */

const r4 = (v: number) => Math.round(v * 1e4) / 1e4;

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('HRRR grid: this browser cannot decompress the response (no DecompressionStream)');
  }
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Decode an RTG1 response body. Throws an Error describing what is wrong with it. */
export async function decodeHrrrGrid(body: ArrayBuffer | Uint8Array): Promise<HrrrGridResponse> {
  const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
  if (bytes.length < 8 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== 'RTG1') {
    throw new Error('HRRR grid: response is not in RTG1 format');
  }
  const headerLen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true);
  if (8 + headerLen > bytes.length) throw new Error('HRRR grid: truncated response header');
  let header: RtgHeader;
  try {
    header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headerLen))) as RtgHeader;
  } catch {
    throw new Error('HRRR grid: unreadable response header');
  }
  const { nLat, nLng } = header;
  const nT = header.times?.length ?? 0;
  if (!(nLat > 0 && nLng > 0 && nT > 0) || !Array.isArray(header.fields) || header.payload?.compression !== 'zlib') {
    throw new Error('HRRR grid: unsupported response header');
  }
  const payload = bytes.subarray(8 + headerLen);
  if (payload.length !== header.payload.bytes) {
    throw new Error(`HRRR grid: truncated response (${payload.length} of ${header.payload.bytes} payload bytes)`);
  }
  let raw: Uint8Array;
  try {
    raw = await inflate(payload);
  } catch (e) {
    throw new Error(`HRRR grid: could not decompress the response (${e instanceof Error ? e.message : String(e)})`);
  }
  const frame = nLat * nLng;
  const n = nT * frame;
  if (raw.length !== header.fields.length * n * 2) throw new Error('HRRR grid: payload size does not match its header');

  const fields: Record<string, Float32Array> = {};
  const q = new Int16Array(n);
  header.fields.forEach((f, k) => {
    const lo = k * 2 * n;
    const hi = lo + n;
    for (let i = 0; i < n; i++) q[i] = raw[lo + i] | (raw[hi + i] << 8);
    // Int16Array assignment wraps modulo 2^16, which undoes the encoder's wrapped differences.
    if (f.predictor === 'time') for (let i = frame; i < n; i++) q[i] = q[i] + q[i - frame];
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = q[i] === f.nodata ? NaN : q[i] * f.scale;
    fields[f.name] = out;
  });
  const lats: number[] = [];
  const lngs: number[] = [];
  for (let i = 0; i < nLat; i++) lats.push(r4(header.lat0 + i * header.stepDeg));
  for (let j = 0; j < nLng; j++) lngs.push(r4(header.lng0 + j * header.stepDeg));
  const timesUtcMs = header.times.map((t) => Date.parse(t));
  if (timesUtcMs.some((t) => !Number.isFinite(t))) throw new Error('HRRR grid: unreadable frame times');
  return { header, lats, lngs, timesUtcMs, fields };
}

/* ----------------------------------------------------------------- request */

const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 13).replace(/[-T]/g, '');
const runMs = (run: string) => Date.UTC(+run.slice(0, 4), +run.slice(4, 6) - 1, +run.slice(6, 8), +run.slice(8, 10));

export interface HrrrGridQuery {
  south: number;
  west: number;
  north: number;
  east: number;
  startUtcMs: number;
  endUtcMs: number;
  stepDeg: number;
  token: string;
}

/** Path and query of a grid request, parameters in the canonical order (it is the cache key). */
export function hrrrGridUrl(q: HrrrGridQuery): string {
  return (
    `${baseUrl}/grid?south=${q.south}&west=${q.west}&north=${q.north}&east=${q.east}` +
    `&start=${stamp(q.startUtcMs)}&end=${stamp(q.endUtcMs)}&step=${q.stepDeg}&run=${encodeURIComponent(q.token)}`
  );
}

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

/** fetch with a timeout; AbortError when the caller aborts, a descriptive Error for everything else. */
async function request(url: string, what: string, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
  if (signal?.aborted) throw abortError();
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, timeoutMs);
  const onAbort = () => ctl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) {
      let detail = '';
      try {
        const j = (await res.json()) as { error?: { message?: string } };
        if (j?.error?.message) detail = `: ${j.error.message}`;
      } catch {
        /* not JSON */
      }
      throw new Error(`HRRR ${what} failed (HTTP ${res.status})${detail}`);
    }
    // Read the body here so the timeout and the caller's abort also cover the download.
    const buf = await res.arrayBuffer();
    return new Response(buf, { status: res.status, headers: res.headers });
  } catch (e) {
    if (signal?.aborted) throw abortError();
    if (timedOut) throw new Error(`HRRR ${what} timed out after ${Math.round(timeoutMs / 1000)} s`);
    if (e instanceof Error && e.message.startsWith('HRRR ')) throw e;
    throw new Error(`HRRR ${what} failed: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function fetchHrrrLatest(signal?: AbortSignal): Promise<HrrrLatest> {
  const res = await request(`${baseUrl}/latest`, 'run lookup', LATEST_TIMEOUT_MS, signal);
  let j: HrrrLatest;
  try {
    j = (await res.json()) as HrrrLatest;
  } catch {
    throw new Error('HRRR run lookup failed: response is not JSON (is the /api/hrrr proxy configured?)');
  }
  if (typeof j?.token !== 'string' || !j.coverage?.startUtc || !j.coverage?.endUtc) {
    throw new Error('HRRR run lookup failed: unexpected response');
  }
  return j;
}

function snapStep(step: number | undefined): number {
  const want = step ?? HRRR_GRID_DEFAULTS.stepDeg;
  let best: number = HRRR_STEPS[0];
  for (const s of HRRR_STEPS) if (Math.abs(s - want) < Math.abs(best - want)) best = s;
  return best;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Sources that fed at least one frame, best first: HRRR runs newest first, then GFS. */
function sourcesInUse(h: RtgHeader): { model: string; run: string; lastFh: number }[] {
  const used: { model: string; run: string; lastFh: number }[] = [];
  h.sources.forEach((s, i) => {
    let lastFh = -1;
    h.frameSource.forEach((src, t) => {
      if (src === i) lastFh = Math.max(lastFh, h.frameForecastHour[t]);
    });
    if (lastFh >= 0) used.push({ model: s.model === 'gfs' ? 'gfs' : 'hrrr', run: s.run, lastFh });
  });
  // Not the header's order: bodies cached before the service fixed its ordering list sources by first frame.
  return used.sort((a, b) => (a.model === b.model ? (a.run < b.run ? 1 : -1) : a.model === 'hrrr' ? -1 : 1));
}

/**
 * "NOAA HRRR 3 km, run Nov 14 05Z to +18 h, then 00Z to +31 h, then GFS 00Z to +60 h": the runs in
 * order of preference, each with the last forecast hour taken from it. The date is repeated only when
 * it changes. (Hours before the newest run's first forecast hour come from the older run.)
 */
function describeSources(h: RtgHeader): string {
  let lastDay = '';
  const when = (run: string) => {
    const d = new Date(runMs(run));
    const day = `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
    const text = `${day === lastDay ? '' : `${day} `}${run.slice(8, 10)}Z`;
    lastDay = day;
    return text;
  };
  const parts: string[] = [];
  let prevModel = '';
  for (const s of sourcesInUse(h)) {
    const span = `${when(s.run)} to +${s.lastFh} h`;
    if (parts.length === 0) parts.push(`${s.model === 'gfs' ? 'NOAA GFS 0.25°' : 'NOAA HRRR 3 km'}, run ${span}`);
    else parts.push(s.model === prevModel ? span : `GFS ${span}`);
    prevModel = s.model;
  }
  return parts.join(', then ');
}

export interface HrrrBox {
  south: number;
  west: number;
  north: number;
  east: number;
}

export interface HrrrGridOptions {
  /**
   * Finest lattice step wanted. Default: 0.1 for the route-derived box, 0.05 when `box` is given.
   * The step actually used is coarser if the box needs it (see planHrrrRequest).
   */
  stepDeg?: number;
  /** Opt-in corridor mask as in grid.ts: lattice trimmed to the route, nodes farther than this are NaN. Ignores `box`. */
  corridorKm?: number;
  /** Area to load (e.g. the map viewport) instead of the route-derived box. Snapped outward to whole degrees. No mask. */
  box?: HrrrBox;
}

/** What fetchHrrrWeatherGrid would request for a timeline and options. */
export interface HrrrRequestPlan {
  /** Whole degrees, inside HRRR_SERVICE_BOX. */
  box: HrrrBox;
  stepDeg: number;
  /** Whole UTC hours, inclusive. Before clamping to the model coverage, which only /latest knows. */
  startUtcMs: number;
  endUtcMs: number;
  /** Lattice nodes in the box at stepDeg. */
  nodes: number;
  /** Hourly frames from start to end. */
  frames: number;
}

function snapBox(b: HrrrBox): HrrrBox {
  const S = HRRR_SERVICE_BOX;
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  let south = clamp(Math.floor(b.south + 1e-9), S.south, S.north);
  let north = clamp(Math.ceil(b.north - 1e-9), S.south, S.north);
  let west = clamp(Math.floor(b.west + 1e-9), S.west, S.east);
  let east = clamp(Math.ceil(b.east - 1e-9), S.west, S.east);
  // A box outside the service area (or thinner than a degree) still becomes a valid one-degree request.
  if (north <= south) {
    south = Math.min(south, S.north - 1);
    north = south + 1;
  }
  if (east <= west) {
    west = Math.min(west, S.east - 1);
    east = west + 1;
  }
  return { south, west, north, east };
}

function routeBox(timeline: TripTimeline): HrrrBox | null {
  const pts = timeline.samples.length ? timeline.samples : timeline.path.coords.map(([lng, lat]) => ({ lat, lng }));
  if (pts.length === 0) return null;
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
  const padLat = HRRR_BOX_PAD_KM / 111.2;
  const padLng = HRRR_BOX_PAD_KM / (111.2 * Math.max(0.2, Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180)));
  return snapBox({ south: minLat - padLat, north: maxLat + padLat, west: minLng - padLng, east: maxLng + padLng });
}

const nodesIn = (b: HrrrBox, step: number) => (Math.round((b.north - b.south) / step) + 1) * (Math.round((b.east - b.west) / step) + 1);

/**
 * What fetchHrrrWeatherGrid would request, without fetching. Pure: depends only on the timeline and
 * options, so two calls agree and a caller can tell whether a grid it holds already covers a new view
 * (its `box` contains the planned box and its `stepDeg` is no coarser than the planned one).
 *
 * Box: `opts.box` snapped outward to whole degrees and clamped to HRRR_SERVICE_BOX; without it, the
 * route's bounding box padded by HRRR_BOX_PAD_KM. (With `opts.corridorKm`: the corridor lattice's box.)
 * Window: departure - 6 h to arrival + 6 h in whole hours, at most 132 frames.
 * Step: the finest of HRRR_STEPS, not finer than `opts.stepDeg` (default 0.05 with a box, 0.1 without),
 * whose nodes x frames is within HRRR_NODE_FRAME_BUDGET, which keeps the download near 2 MB or less.
 * If even 0.25 degrees is over budget (most of the country, or a multi-day trip), the window shrinks
 * instead: first the 6 h padding, then the end of the trip, so the frames kept start at departure.
 * null if there is no route and no box.
 */
export function planHrrrRequest(timeline: TripTimeline, opts?: HrrrGridOptions): HrrrRequestPlan | null {
  const depH = Math.floor(timeline.departUtcMs / HOUR) * HOUR;
  const arrH = Math.max(depH, Math.ceil(timeline.arriveUtcMs / HOUR) * HOUR);
  let startUtcMs = depH - PAD_HOURS * HOUR;
  let endUtcMs = Math.min(arrH + PAD_HOURS * HOUR, startUtcMs + (MAX_WINDOW_HOURS - 1) * HOUR);
  const framesOf = () => Math.round((endUtcMs - startUtcMs) / HOUR) + 1;

  if (opts?.corridorKm != null) {
    const stepDeg = snapStep(opts.stepDeg);
    const layout = planGrid(timeline, { stepDeg, corridorKm: opts.corridorKm, maxCells: Number.MAX_SAFE_INTEGER });
    if (layout.cells.length === 0 || layout.stepDeg !== stepDeg) return null;
    const box = snapBox({
      south: layout.lats[0],
      north: layout.lats[layout.lats.length - 1],
      west: layout.lngs[0],
      east: layout.lngs[layout.lngs.length - 1],
    });
    return { box, stepDeg, startUtcMs, endUtcMs, nodes: nodesIn(box, stepDeg), frames: framesOf() };
  }

  const box = opts?.box ? snapBox(opts.box) : routeBox(timeline);
  if (!box) return null;
  const finest = snapStep(opts?.stepDeg ?? (opts?.box ? 0.05 : HRRR_GRID_DEFAULTS.stepDeg));
  let stepDeg: number = HRRR_STEPS[HRRR_STEPS.length - 1];
  for (const s of HRRR_STEPS) {
    if (s < finest) continue;
    if (nodesIn(box, s) * framesOf() <= HRRR_NODE_FRAME_BUDGET) {
      stepDeg = s;
      break;
    }
  }
  const nodes = nodesIn(box, stepDeg);
  const maxFrames = Math.max(1, Math.floor(HRRR_NODE_FRAME_BUDGET / nodes));
  if (framesOf() > maxFrames) {
    const tripFrames = Math.round((arrH - depH) / HOUR) + 1;
    if (maxFrames >= tripFrames) {
      const extra = maxFrames - tripFrames;
      const before = Math.min(PAD_HOURS, Math.floor(extra / 2));
      startUtcMs = depH - before * HOUR;
      endUtcMs = arrH + Math.min(PAD_HOURS, extra - before) * HOUR;
    } else {
      startUtcMs = depH;
      endUtcMs = depH + (maxFrames - 1) * HOUR;
    }
  }
  return { box, stepDeg, startUtcMs, endUtcMs, nodes, frames: framesOf() };
}

/**
 * HRRR / GFS forecast grid for the trip window, hourly, UTC, clamped to what the current model runs
 * cover. What is requested (box, lattice step, window) is exactly planHrrrRequest(timeline, opts):
 *  - default: the whole box around the route (route bounds + 150 km), every node keeps its data;
 *  - `opts.box`: that area instead (the map viewport), at a step that fits its size;
 *  - `opts.corridorKm`: the grid.ts convention, lattice trimmed to the route corridor and masked.
 * The returned grid carries `box` and `stepDeg`.
 *
 * Two requests: the run lookup, then one immutable grid download (2 MB at most, see the planner).
 * `onProgress(done, total)` reports those steps. Rejects with an Error that says what went wrong (the
 * caller falls back to another source), or with an AbortError if `signal` aborts.
 */
export async function fetchHrrrWeatherGrid(
  timeline: TripTimeline,
  opts?: HrrrGridOptions,
  signal?: AbortSignal,
  onProgress?: (done: number, total: number) => void,
): Promise<HrrrWeatherGrid> {
  const TOTAL = 3;
  onProgress?.(0, TOTAL);
  const plan = planHrrrRequest(timeline, opts);
  if (!plan) throw new Error('HRRR grid: the trip has no route to cover');
  const { stepDeg } = plan;
  const { south, west, north, east } = plan.box;
  const corridorKm = opts?.corridorKm;
  const layout = corridorKm == null ? null : planGrid(timeline, { stepDeg, corridorKm, maxCells: Number.MAX_SAFE_INTEGER });

  const latest = await fetchHrrrLatest(signal);
  onProgress?.(1, TOTAL);

  const covStart = Date.parse(latest.coverage.startUtc);
  const covEnd = Date.parse(latest.coverage.endUtc);
  const startUtcMs = Math.max(plan.startUtcMs, covStart);
  const endUtcMs = Math.min(plan.endUtcMs, covEnd);
  if (!(endUtcMs >= startUtcMs)) {
    throw new Error(
      `HRRR grid: the trip window is outside the forecast range (${latest.coverage.startUtc} to ${latest.coverage.endUtc})`,
    );
  }
  const url = hrrrGridUrl({ south, west, north, east, startUtcMs, endUtcMs, stepDeg, token: latest.token });
  const res = await request(url, 'grid download', GRID_TIMEOUT_MS, signal);
  const body = await res.arrayBuffer();
  onProgress?.(2, TOTAL);
  const got = await decodeHrrrGrid(body);
  if (signal?.aborted) throw abortError();
  const h = got.header;
  if (Math.abs(h.stepDeg - stepDeg) > 1e-9) throw new Error('HRRR grid: response has a different lattice step than requested');

  // Output lattice: the corridor layout (a sub-rectangle of the response), or the whole response box.
  const lats = layout ? layout.lats : got.lats;
  const lngs = layout ? layout.lngs : got.lngs;
  const latOff = Math.round((lats[0] - h.lat0) / stepDeg);
  const lngOff = Math.round((lngs[0] - h.lng0) / stepDeg);
  const nLat = lats.length;
  const nLng = lngs.length;
  if (latOff < 0 || lngOff < 0 || latOff + nLat > h.nLat || lngOff + nLng > h.nLng) {
    throw new Error('HRRR grid: response does not cover the requested box');
  }

  // Regular hourly axis from the first to the last frame returned (an hour no run covered stays NaN).
  const t0 = got.timesUtcMs[0];
  const tN = got.timesUtcMs[got.timesUtcMs.length - 1];
  const timesUtcMs: number[] = [];
  for (let t = t0; t <= tN; t += HOUR) timesUtcMs.push(t);
  const nT = timesUtcMs.length;
  const frameSource = new Array<number>(nT).fill(-1);

  const frame = nLat * nLng;
  const size = nT * frame;
  const mk = () => new Float32Array(size).fill(NaN);
  // The freshest run in use (newest HRRR run, or the GFS run when no HRRR frame was used).
  const primary = sourcesInUse(h)[0];
  const grid: HrrrWeatherGrid = {
    lats,
    lngs,
    timesUtcMs,
    precipMm: mk(),
    windKph: mk(),
    gustKph: mk(),
    windU: mk(),
    windV: mk(),
    tempC: mk(),
    stepDeg,
    cellCount: layout ? layout.cells.length : 0,
    meta: {
      source: `${describeSources(h)}, ${stepDeg}° grid`,
      modelRunUtcMs: primary ? runMs(primary.run) : null,
      fetchedAtMs: Date.now(),
      coverageStartUtcMs: t0,
      coverageEndUtcMs: tN,
      attribution: HRRR_GRID_ATTRIBUTION,
    },
    sources: h.sources.map((s) => ({
      model: s.model === 'gfs' ? 'gfs' : 'hrrr',
      run: s.run,
      runUtcMs: runMs(s.run),
      label: s.label,
    })),
    frameSource,
    runToken: h.token,
    box: plan.box,
  };

  const u = got.fields.windU;
  const v = got.fields.windV;
  const gust = got.fields.gustKph;
  const precip = got.fields.precipMm;
  const temp = got.fields.tempC;
  if (!u || !v || !gust || !precip || !temp) throw new Error('HRRR grid: response is missing a field');
  const srcFrame = h.nLat * h.nLng;
  // Full box: nodes that have data in any frame (the box can reach past the model domain).
  const hasData = layout ? null : new Uint8Array(frame);
  got.timesUtcMs.forEach((tMs, k) => {
    const t = Math.round((tMs - t0) / HOUR);
    if (t < 0 || t >= nT) return;
    frameSource[t] = h.frameSource[k] ?? -1;
    if (layout) {
      for (const [a, b] of layout.cells) {
        const src = k * srcFrame + (a + latOff) * h.nLng + (b + lngOff);
        const dst = (t * nLat + a) * nLng + b;
        const uu = u[src];
        const vv = v[src];
        grid.windU[dst] = uu;
        grid.windV[dst] = vv;
        grid.windKph[dst] = Math.hypot(uu, vv);
        grid.gustKph[dst] = gust[src];
        grid.precipMm[dst] = precip[src];
        grid.tempC[dst] = temp[src];
      }
      return;
    }
    // Same lattice as the response: copy whole frames.
    const src0 = k * srcFrame;
    const dst0 = t * frame;
    grid.windU.set(u.subarray(src0, src0 + frame), dst0);
    grid.windV.set(v.subarray(src0, src0 + frame), dst0);
    grid.gustKph.set(gust.subarray(src0, src0 + frame), dst0);
    grid.precipMm.set(precip.subarray(src0, src0 + frame), dst0);
    grid.tempC.set(temp.subarray(src0, src0 + frame), dst0);
    for (let i = 0; i < frame; i++) {
      const uu = u[src0 + i];
      const vv = v[src0 + i];
      grid.windKph[dst0 + i] = Math.hypot(uu, vv);
      if (uu === uu) hasData![i] = 1;
    }
  });
  if (hasData) {
    let n = 0;
    for (let i = 0; i < frame; i++) n += hasData[i];
    grid.cellCount = n;
  }
  onProgress?.(TOTAL, TOTAL);
  return grid;
}
