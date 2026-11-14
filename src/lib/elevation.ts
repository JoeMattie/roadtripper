/**
 * Elevation profile along the route and detection of sustained steep grades.
 *
 * Source: Mapzen / AWS Open Data "Terrain Tiles" (terrarium PNG encoding) on S3. Keyless, no quota,
 * `Access-Control-Allow-Origin: *` (verified). Chosen over Open-Meteo's `/v1/elevation`, which was
 * verified to cost one quota unit PER COORDINATE (X-RateLimit-Cost 100.0 for 100 points, 100 points
 * max per request): a 1,750 km route at this module's spacing would cost about 3,500 units of the
 * 600 / minute, 5,000 / hour allowance that the forecasts share.
 *
 * Tiles are 256 x 256 8-bit RGB PNGs, elevation = R * 256 + G + B / 256 - 32768 metres. They are
 * decoded here (DecompressionStream + PNG unfiltering) rather than through a canvas, so the same code
 * runs in the browser and in Node, and canvas colour management cannot alter the values.
 */
import type { ElevationProfile, GradeSegment, LngLat, RouteResult } from '../types';

export const TERRAIN_TILE_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
export const ELEVATION_SOURCE = 'Mapzen Terrain Tiles (AWS Open Data), zoom 9';
export const ELEVATION_NOTE = 'Grades from a 240 m terrain model.';

/**
 * Zoom 9 is about 234 m per pixel at 40 N. Measured on I-5 San Diego to Portland (1,741 km):
 *   zoom 11: 145 tiles, 16.1 MB, 9 segments (reference)
 *   zoom 10:  74 tiles,  3.8 MB, 8 segments (drops one marginal 4.7 % descent)
 *   zoom  9:  37 tiles,  2.7 MB, all 9 reference segments within about 0.5 % average grade, plus one more real climb
 *   zoom  8:  18 tiles,  1.6 MB, same segments but grades drift (up to 1.2 % average, 2 % maximum)
 * Zoom 9 is the coarsest that keeps the list intact, and is light enough for a phone on cellular.
 */
const ZOOM = 9;
const TILE = 256;
/** Distance between profile samples. Free at this source; fine enough for a 2 km grade window. */
export const ELEVATION_SPACING_M = 500;
const TILE_CONCURRENCY = 8;
const TILE_TIMEOUT_MS = 15_000;
const TOTAL_BUDGET_MS = 45_000;

/** Grade detection parameters, tuned on I-5 San Diego to Portland (see detectGradeSegments). */
export const GRADE_PARAMS = {
  /** Elevation is first averaged over this window to suppress DEM noise. */
  smoothWindowM: 1500,
  /** Grade is the slope across this window, centred on each sample. */
  gradeWindowM: 2000,
  /** A sample is "steep" when |grade| is at least this, percent. */
  thresholdPct: 4,
  /** Steep runs of the same sign separated by less than this are merged. */
  mergeGapM: 1500,
  /** Runs shorter than this are dropped. */
  minLengthM: 2000,
} as const;

/* ------------------------------------------------------------------ PNG */

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Decode a terrarium PNG (8-bit RGB or RGBA, non-interlaced) to elevations in metres, row-major. */
export async function decodeTerrariumPng(buf: ArrayBuffer): Promise<{ width: number; height: number; elevM: Float32Array }> {
  const d = new Uint8Array(buf);
  const dv = new DataView(buf);
  if (d.length < 33 || dv.getUint32(0) !== 0x89504e47 || dv.getUint32(4) !== 0x0d0a1a0a) throw new Error('not a PNG');
  let width = 0;
  let height = 0;
  let bpp = 0;
  const idat: Uint8Array[] = [];
  let total = 0;
  for (let pos = 8; pos + 12 <= d.length; ) {
    const len = dv.getUint32(pos);
    const type = String.fromCharCode(d[pos + 4], d[pos + 5], d[pos + 6], d[pos + 7]);
    const body = pos + 8;
    if (type === 'IHDR') {
      width = dv.getUint32(body);
      height = dv.getUint32(body + 4);
      const depth = d[body + 8];
      const colour = d[body + 9];
      const interlace = d[body + 12];
      if (depth !== 8 || (colour !== 2 && colour !== 6) || interlace !== 0) {
        throw new Error(`unsupported PNG format (depth ${depth}, colour type ${colour}, interlace ${interlace})`);
      }
      bpp = colour === 2 ? 3 : 4;
    } else if (type === 'IDAT') {
      idat.push(d.subarray(body, body + len));
      total += len;
    } else if (type === 'IEND') {
      break;
    }
    pos = body + len + 4;
  }
  if (!width || !height || !bpp || !idat.length) throw new Error('incomplete PNG');
  const packed = new Uint8Array(total);
  let off = 0;
  for (const c of idat) {
    packed.set(c, off);
    off += c.length;
  }
  const raw = await inflate(packed);
  const stride = width * bpp;
  if (raw.length < (stride + 1) * height) throw new Error('truncated PNG data');

  const elevM = new Float32Array(width * height);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    for (let i = 0; i < stride; i++) {
      const x = raw[rowStart + 1 + i];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v: number;
      switch (filter) {
        case 0:
          v = x;
          break;
        case 1:
          v = x + a;
          break;
        case 2:
          v = x + b;
          break;
        case 3:
          v = x + ((a + b) >> 1);
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default:
          throw new Error(`bad PNG filter ${filter}`);
      }
      cur[i] = v & 255;
    }
    for (let px = 0; px < width; px++) {
      const i = px * bpp;
      elevM[y * width + px] = cur[i] * 256 + cur[i + 1] + cur[i + 2] / 256 - 32768;
    }
    const t = prev;
    prev = cur;
    cur = t;
  }
  return { width, height, elevM };
}

/* ---------------------------------------------------------------- sampling */

const DEG = Math.PI / 180;

/**
 * Points every `spacingM` along the whole trip (all legs joined), plus the final point.
 * Distances are metres from trip start, on the same scale as TripTimeline distances (leg cumDistM).
 */
export function sampleRoute(route: RouteResult, spacingM: number = ELEVATION_SPACING_M): { distM: number[]; coords: LngLat[] } {
  const coords: LngLat[] = [];
  const dist: number[] = [];
  let offset = 0;
  for (const leg of route.legs) {
    for (let i = 0; i < leg.coords.length; i++) {
      const dd = offset + (leg.cumDistM[i] ?? 0);
      if (coords.length && dd <= dist[dist.length - 1]) continue; // duplicate vertex (e.g. leg joint)
      coords.push(leg.coords[i]);
      dist.push(dd);
    }
    offset += leg.distanceM;
  }
  const out = { distM: [] as number[], coords: [] as LngLat[] };
  if (coords.length === 0) return out;
  const total = dist[dist.length - 1];
  let j = 0;
  for (let s = 0; s < total; s += spacingM) {
    while (j < dist.length - 2 && dist[j + 1] < s) j++;
    const span = dist[j + 1] - dist[j];
    const f = span > 0 ? Math.min(1, Math.max(0, (s - dist[j]) / span)) : 0;
    out.distM.push(s);
    out.coords.push(
      coords.length > 1
        ? [coords[j][0] + (coords[j + 1][0] - coords[j][0]) * f, coords[j][1] + (coords[j + 1][1] - coords[j][1]) * f]
        : coords[0],
    );
  }
  if (out.distM.length === 0 || total > out.distM[out.distM.length - 1]) {
    out.distM.push(total);
    out.coords.push(coords[coords.length - 1]);
  }
  return out;
}

/** Fractional tile-pixel position of a coordinate at ZOOM (web mercator). */
function pixelOf(lng: number, lat: number, zoom: number): { px: number; py: number } {
  const n = 2 ** zoom * TILE;
  const s = Math.sin(Math.max(-85.05, Math.min(85.05, lat)) * DEG);
  return { px: ((lng + 180) / 360) * n, py: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n };
}

/* --------------------------------------------------------- grade detection */

/** Centred moving average over `windowM` for evenly spaced samples (window shrinks at the ends). */
export function smoothElevation(elevM: number[], spacingM: number, windowM: number): number[] {
  const half = Math.max(0, Math.round(windowM / spacingM / 2));
  const n = elevM.length;
  const pre = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + elevM[i];
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - half);
    const b = Math.min(n - 1, i + half);
    out[i] = (pre[b + 1] - pre[a]) / (b - a + 1);
  }
  return out;
}

/**
 * Sustained steep stretches. `distM` must be ascending and (except possibly the last sample) evenly
 * spaced; `coords` gives the midpoint position for each segment.
 *
 * Method: smooth elevation over 1.5 km, take the slope across a centred 2 km window at every sample,
 * mark samples with |grade| >= 4 %, merge same-direction runs separated by under 1.5 km, drop runs
 * shorter than 2 km. Reported grades come from the smoothed profile, so a posted "6 %" grade usually
 * shows as 4.5 to 6 % here. With these values the model finds the I-5 Tejon Pass / Grapevine grades,
 * the Siskiyou Summit grades and the southern Oregon passes, and stays quiet through the Central
 * Valley and the Willamette Valley.
 */
export function detectGradeSegments(
  distM: number[],
  elevM: number[],
  coords: LngLat[],
  params: Partial<typeof GRADE_PARAMS> = {},
): GradeSegment[] {
  const p = { ...GRADE_PARAMS, ...params };
  const n = distM.length;
  if (n < 3) return [];
  const spacing = distM[1] - distM[0];
  if (!(spacing > 0)) return [];
  const sm = smoothElevation(elevM, spacing, p.smoothWindowM);
  const half = Math.max(1, Math.round(p.gradeWindowM / spacing / 2));
  const grade = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - half);
    const b = Math.min(n - 1, i + half);
    const run = distM[b] - distM[a];
    grade[i] = run > 0 ? ((sm[b] - sm[a]) / run) * 100 : 0;
  }

  // Runs of steep samples with one sign.
  const runs: { a: number; b: number; sign: number }[] = [];
  for (let i = 0; i < n; i++) {
    const sign = grade[i] >= p.thresholdPct ? 1 : grade[i] <= -p.thresholdPct ? -1 : 0;
    if (!sign) continue;
    const last = runs[runs.length - 1];
    if (last && last.sign === sign && distM[i] - distM[last.b] <= Math.max(spacing, p.mergeGapM)) {
      // Merge across a short gap only if the gap did not reverse direction.
      let reversed = false;
      for (let k = last.b + 1; k < i; k++) if (grade[k] * sign < 0) reversed = true;
      if (!reversed) {
        last.b = i;
        continue;
      }
    }
    runs.push({ a: i, b: i, sign });
  }

  const out: GradeSegment[] = [];
  for (const r of runs) {
    const startDistM = distM[r.a];
    const endDistM = distM[r.b];
    const len = endDistM - startDistM;
    if (len < p.minLengthM) continue;
    let maxGrade = 0;
    let peak = -Infinity;
    for (let i = r.a; i <= r.b; i++) {
      if (Math.abs(grade[i]) > maxGrade) maxGrade = Math.abs(grade[i]);
      if (sm[i] > peak) peak = sm[i];
    }
    const change = sm[r.b] - sm[r.a];
    const mid = coords[(r.a + r.b) >> 1] ?? coords[r.a];
    out.push({
      kind: r.sign > 0 ? 'climb' : 'descent',
      startDistM,
      endDistM,
      avgGradePct: Math.round((change / len) * 1000) / 10,
      maxGradePct: Math.round(maxGrade * 10) / 10,
      elevChangeM: Math.round(change),
      peakElevM: Math.round(peak),
      lat: mid[1],
      lng: mid[0],
    });
  }
  return out;
}

/* ------------------------------------------------------------------- fetch */

const memCache = new Map<string, ElevationProfile>();
const STORAGE_PREFIX = 'rt.elev1.';

/** Cache key from the geometry alone: vertex count, length and a hash of about 200 vertices. */
export function routeGeometryKey(route: RouteResult): string {
  let h = 2166136261;
  let count = 0;
  const mix = (v: number) => {
    h ^= Math.round(v * 1e5);
    h = Math.imul(h, 16777619);
  };
  for (const leg of route.legs) {
    const step = Math.max(1, Math.floor(leg.coords.length / 100));
    for (let i = 0; i < leg.coords.length; i += step) {
      mix(leg.coords[i][0]);
      mix(leg.coords[i][1]);
    }
    const last = leg.coords[leg.coords.length - 1];
    if (last) {
      mix(last[0]);
      mix(last[1]);
    }
    count += leg.coords.length;
  }
  return `${count}.${Math.round(route.distanceM)}.${(h >>> 0).toString(36)}`;
}

function storageGet(key: string): ElevationProfile | undefined {
  try {
    if (typeof sessionStorage === 'undefined') return undefined;
    const raw = sessionStorage.getItem(STORAGE_PREFIX + key);
    return raw ? (JSON.parse(raw) as ElevationProfile) : undefined;
  } catch {
    return undefined;
  }
}
function storagePut(key: string, value: ElevationProfile): void {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
  } catch {
    /* quota: memory cache only */
  }
}

/** Test hook. */
export function clearElevationCache(): void {
  memCache.clear();
}

async function fetchTile(zoom: number, x: number, y: number, signal: AbortSignal): Promise<Float32Array> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) ctl.abort();
    const timer = setTimeout(() => ctl.abort(), TILE_TIMEOUT_MS);
    try {
      const res = await fetch(`${TERRAIN_TILE_URL}/${zoom}/${x}/${y}.png`, { signal: ctl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const tile = await decodeTerrariumPng(await res.arrayBuffer());
      if (tile.width !== TILE || tile.height !== TILE) throw new Error(`unexpected tile size ${tile.width}x${tile.height}`);
      return tile.elevM;
    } catch (e) {
      if (signal.aborted) throw e;
      lastErr = ctl.signal.aborted ? new Error(`no response within ${TILE_TIMEOUT_MS / 1000} s`) : e;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * Elevation every 500 m along the route, with sustained steep segments detected.
 * Cached by route geometry (memory + sessionStorage; about 46 kB for a 1,750 km route), so it is
 * fetched once per route no matter how departure time, stops or pace change.
 * Rejects with a plain-language Error if the terrain tiles cannot be loaded (each tile has a 15 s
 * timeout and one retry, the whole fetch a 45 s budget), or with AbortError if the caller aborts.
 */
export async function fetchElevationProfile(
  route: RouteResult,
  signal?: AbortSignal,
  opts?: { zoom?: number },
): Promise<ElevationProfile> {
  const zoom = opts?.zoom ?? ZOOM;
  const key = `${routeGeometryKey(route)}.z${zoom}`;
  const hit = memCache.get(key) ?? storageGet(key);
  if (hit) {
    memCache.set(key, hit);
    return hit;
  }
  const { distM, coords } = sampleRoute(route, ELEVATION_SPACING_M);
  if (coords.length < 2) throw new Error('Elevation unavailable: the route has no geometry.');

  // Which tiles are needed (bilinear sampling can touch the neighbour across a tile edge).
  const pix = coords.map(([lng, lat]) => pixelOf(lng, lat, zoom));
  const need = new Map<string, [number, number]>();
  const maxPx = 2 ** zoom * TILE - 1;
  for (const { px, py } of pix) {
    const x0 = Math.floor(px - 0.5);
    const y0 = Math.floor(py - 0.5);
    for (const gx of [x0, x0 + 1]) {
      for (const gy of [y0, y0 + 1]) {
        const cx = Math.min(maxPx, Math.max(0, gx));
        const cy = Math.min(maxPx, Math.max(0, gy));
        const tx = Math.floor(cx / TILE);
        const ty = Math.floor(cy / TILE);
        need.set(`${tx}/${ty}`, [tx, ty]);
      }
    }
  }

  const budget = new AbortController();
  const onAbort = () => budget.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) budget.abort();
  const timer = setTimeout(() => budget.abort(), TOTAL_BUDGET_MS);
  const tiles = new Map<string, Float32Array>();
  try {
    const list = [...need.entries()];
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const [k, [tx, ty]] = list[next++];
        tiles.set(k, await fetchTile(zoom, tx, ty, budget.signal));
      }
    };
    await Promise.all(Array.from({ length: Math.min(TILE_CONCURRENCY, list.length) }, worker));
  } catch (e) {
    budget.abort(); // stop the other workers
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const why = e instanceof Error && e.name !== 'AbortError' ? e.message : `terrain tiles did not load within ${TOTAL_BUDGET_MS / 1000} s`;
    throw new Error(`Elevation unavailable: ${why} (terrain tiles, ${need.size} needed).`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }

  const at = (gx: number, gy: number): number => {
    const cx = Math.min(maxPx, Math.max(0, gx));
    const cy = Math.min(maxPx, Math.max(0, gy));
    const t = tiles.get(`${Math.floor(cx / TILE)}/${Math.floor(cy / TILE)}`)!;
    return t[(cy % TILE) * TILE + (cx % TILE)];
  };
  const elevM = pix.map(({ px, py }) => {
    // Pixel centres sit at +0.5.
    const fx = px - 0.5;
    const fy = py - 0.5;
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const u = fx - x0;
    const v = fy - y0;
    const e =
      at(x0, y0) * (1 - u) * (1 - v) + at(x0 + 1, y0) * u * (1 - v) + at(x0, y0 + 1) * (1 - u) * v + at(x0 + 1, y0 + 1) * u * v;
    return Math.round(e * 10) / 10;
  });

  const profile: ElevationProfile = {
    distM,
    elevM,
    spacingM: ELEVATION_SPACING_M,
    segments: detectGradeSegments(distM, elevM, coords),
    source: ELEVATION_SOURCE,
    note: ELEVATION_NOTE,
    fetchedAtMs: Date.now(),
  };
  memCache.set(key, profile);
  storagePut(key, profile);
  return profile;
}
