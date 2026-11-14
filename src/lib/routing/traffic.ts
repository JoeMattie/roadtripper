/**
 * Traffic profile for the departure-time optimizer: the provider's predicted WHOLE-TRIP travel time
 * for a list of candidate departures.
 *
 * One TomTom calculateRoute request per departure through the same-origin /api/tomtom proxy, with
 * routeRepresentation=summaryOnly so no geometry comes back (checked live: about 0.8 kB for a
 * direct route and 1.2 kB with one waypoint, against ~750 kB for the full polyline). travelMode,
 * routeType and waypoint handling match the main adapter, so totals are comparable with the plotted
 * route. Like the main adapter, these are drive times only: stop dwell at waypoints is not included
 * and does not delay the later legs' traffic.
 */
import type { Place, TrafficPoint, TrafficProfile } from '../../types';
import { getRouteProvider } from './index';
import { withTimeout } from './osrm';
import { TOMTOM_PROXY_BASE, toDepartAt } from './tomtom';

const QUARTER_HOUR_MS = 15 * 60_000;
const CONCURRENCY = 4;
/**
 * TomTom throttles by queries per second. The figure is not on the pricing page; measured through
 * the dev proxy, an unpaced 25-request burst at concurrency 4 got HTTP 429 on 15 of them (about 4
 * to 5 per second got through). Request STARTS are therefore spaced, whatever the concurrency, and
 * a 429 is retried after a pause.
 */
const pacing = { minIntervalMs: 300, retryBaseMs: 1000, maxRetryWaitMs: 5000 };
const MAX_RETRIES = 2;
const REQUEST_TIMEOUT_MS = 20_000;
const CACHE_TTL_MS = 30 * 60_000;
/** TomTom rejects a departAt in the past. */
const MIN_LEAD_MS = 2 * 60_000;

interface SummaryResponse {
  routes?: { summary?: { travelTimeInSeconds?: number; noTrafficTravelTimeInSeconds?: number } }[];
  detailedError?: { code?: string; message?: string };
  error?: string | { description?: string };
}

class NotConfigured extends Error {}
class RateLimited extends Error {
  retryAfterMs: number | null;
  constructor(retryAfterMs: number | null) {
    super('TomTom returned HTTP 429 (rate limited)');
    this.retryAfterMs = retryAfterMs;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Shared across calls: the next moment a request may start. Monotonic clock, not wall time. */
let nextSlotMs = 0;
async function takeSlot(signal?: AbortSignal): Promise<void> {
  const now = performance.now();
  const at = Math.max(now, nextSlotMs);
  nextSlotMs = at + pacing.minIntervalMs;
  await sleep(at - now, signal);
}

const cache = new Map<string, { point: TrafficPoint; fetchedAtMs: number }>();

/** True when a departure-sensitive provider is active (same condition as getRouteProvider() returning TomTom). */
export function trafficProfileAvailable(): boolean {
  return getRouteProvider().departureSensitive;
}

/** Departures are snapped to 15 minutes so the Worker's URL cache and the in-memory cache both hit. */
export function roundDeparture(utcMs: number): number {
  return Math.round(utcMs / QUARTER_HOUR_MS) * QUARTER_HOUR_MS;
}

export function trafficSummaryUrl(points: Place[], departureUtcMs: number, baseUrl: string = TOMTOM_PROXY_BASE): string {
  const locations = points.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join(':');
  const params = new URLSearchParams({
    traffic: 'true',
    travelMode: 'car',
    routeType: 'fastest',
    computeTravelTimeFor: 'all',
    routeRepresentation: 'summaryOnly',
    departAt: toDepartAt(departureUtcMs),
  });
  return `${baseUrl.replace(/\/+$/, '')}/routing/1/calculateRoute/${locations}/json?${params}`;
}

function abortError(signal?: AbortSignal): unknown {
  return signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
}

/** Paced fetch with up to MAX_RETRIES retries on 429 (Retry-After if given, else 1 s then 2 s). */
async function fetchPointPaced(points: Place[], departureUtcMs: number, signal?: AbortSignal): Promise<TrafficPoint> {
  for (let attempt = 0; ; attempt++) {
    await takeSlot(signal);
    if (signal?.aborted) throw abortError(signal);
    try {
      return await fetchPoint(points, departureUtcMs, signal);
    } catch (err) {
      if (!(err instanceof RateLimited) || attempt >= MAX_RETRIES || signal?.aborted) throw err;
      const wait = Math.min(pacing.maxRetryWaitMs, err.retryAfterMs ?? pacing.retryBaseMs * 2 ** attempt);
      // Everyone backs off, not just this request: push the shared slot out too.
      nextSlotMs = Math.max(nextSlotMs, performance.now() + wait);
      await sleep(wait, signal);
    }
  }
}

async function fetchPoint(points: Place[], departureUtcMs: number, signal?: AbortSignal): Promise<TrafficPoint> {
  const res = await fetch(trafficSummaryUrl(points, departureUtcMs), {
    signal: withTimeout(signal, REQUEST_TIMEOUT_MS),
  });
  let json: SummaryResponse | null = null;
  try {
    json = (await res.json()) as SummaryResponse;
  } catch {
    /* non-JSON error body */
  }
  if (res.status === 503 && json?.error === 'tomtom_not_configured') throw new NotConfigured();
  if (res.status === 429) {
    const after = Number(res.headers.get('retry-after')); // seconds; the HTTP-date form is ignored
    throw new RateLimited(Number.isFinite(after) && after > 0 ? after * 1000 : null);
  }
  if (!res.ok) throw new Error(`TomTom returned HTTP ${res.status}`);
  const s = json?.routes?.[0]?.summary;
  const travelTimeS = s?.travelTimeInSeconds;
  const noTrafficTravelTimeS = s?.noTrafficTravelTimeInSeconds;
  if (typeof travelTimeS !== 'number' || typeof noTrafficTravelTimeS !== 'number') {
    throw new Error('TomTom summary is missing travel times');
  }
  return {
    departureUtcMs,
    travelTimeS,
    noTrafficTravelTimeS,
    // Same definition as RouteResult.trafficDelayS: TomTom's own trafficDelayInSeconds only counts
    // live incidents and is 0 for future departures.
    delayS: Math.max(0, travelTimeS - noTrafficTravelTimeS),
  };
}

/**
 * Predicted whole-trip travel time for each departure. Never throws for provider problems: failed
 * departures are omitted ('partial'), and no usable data at all is 'unavailable' with a reason in
 * `note`. Only an abort rejects (AbortError). Returned departures are the 15-minute-rounded times
 * that were actually requested, deduplicated and ascending.
 */
export async function fetchTrafficProfile(
  points: Place[],
  departuresUtcMs: number[],
  signal?: AbortSignal,
): Promise<TrafficProfile> {
  const now = Date.now();
  const unavailable = (note: string): TrafficProfile => ({ points: [], status: 'unavailable', note, fetchedAtMs: now });

  if (signal?.aborted) throw abortError(signal);
  if (!trafficProfileAvailable()) {
    return unavailable('No traffic data without TomTom.');
  }
  if (points.length < 2) return unavailable('Needs an origin and a destination.');

  const requested = [...new Set(departuresUtcMs.filter(Number.isFinite).map(roundDeparture))].sort((a, b) => a - b);
  const future = requested.filter((d) => d - now >= MIN_LEAD_MS);
  const skippedPast = requested.length - future.length;
  if (future.length === 0) {
    return unavailable(requested.length === 0 ? 'No departure times to check.' : 'All departure times are in the past.');
  }

  const routeKey = points.map((p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`).join(';');
  const results = new Map<number, TrafficPoint>();
  const queue: number[] = [];
  for (const d of future) {
    const hit = cache.get(`${routeKey}@${d}`);
    if (hit && now - hit.fetchedAtMs < CACHE_TTL_MS) results.set(d, hit.point);
    else queue.push(d);
  }

  let notConfigured = false;
  let lastError = '';
  const worker = async (): Promise<void> => {
    for (;;) {
      if (signal?.aborted) throw abortError(signal);
      if (notConfigured) return;
      const d = queue.shift();
      if (d === undefined) return;
      try {
        const point = await fetchPointPaced(points, d, signal);
        results.set(d, point);
        cache.set(`${routeKey}@${d}`, { point, fetchedAtMs: Date.now() });
      } catch (err) {
        if (signal?.aborted) throw abortError(signal);
        if (err instanceof NotConfigured) notConfigured = true;
        else lastError = err instanceof Error ? err.message : String(err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));

  if (notConfigured) {
    return unavailable('No TomTom key on the server.');
  }
  const ok = future.filter((d) => results.has(d)).map((d) => results.get(d)!);
  if (ok.length === 0) {
    return unavailable(`All TomTom requests failed (${lastError || 'unknown error'}).`);
  }

  const failed = future.length - ok.length;
  const parts = [`Checked ${ok.length} departure time${ok.length === 1 ? '' : 's'}.`];
  if (failed > 0) parts.push(`${failed} failed (${lastError || 'request failed'}).`);
  if (skippedPast > 0) parts.push(`${skippedPast} in the past skipped.`);

  return { points: ok, status: failed > 0 ? 'partial' : 'ok', note: parts.join(' '), fetchedAtMs: Date.now() };
}

/** Test hook. */
export function clearTrafficCache(): void {
  cache.clear();
  nextSlotMs = 0;
}

/** Test hook: override request spacing and retry waits (milliseconds). */
export function setTrafficPacing(next: Partial<typeof pacing>): void {
  Object.assign(pacing, next);
}
