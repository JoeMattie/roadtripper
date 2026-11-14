/**
 * Routing entry point: provider selection, caching, and TomTom -> OSRM fallback.
 * The rest of the app only imports from here.
 */
import type { RouteProvider, RouteRequest, RouteResult } from '../../types';
import { osrmProvider } from './osrm';
import { TomTomNotConfiguredError, createTomTomProvider } from './tomtom';

const QUARTER_HOUR_MS = 15 * 60_000;
/** v2: routes now carry coarse directions; older cached routes do not, so they are refetched. */
const STORAGE_PREFIX = 'roadtripper.route.v2:';
const MAX_STORED_ROUTES = 3; // a long route is ~1 MB of sessionStorage
/** OSRM results never change with time of day; traffic-aware results go stale quickly. */
const TTL_MS = { osrm: 24 * 3_600_000, tomtom: 30 * 60_000 } as const;
/** After a TomTom failure, stop retrying it for a while so every scrub of the departure time does not re-fail. */
const TOMTOM_BACKOFF_MS = 2 * 60_000;
/** A server with no key will not grow one mid-session; ask again only occasionally. */
const TOMTOM_NOT_CONFIGURED_BACKOFF_MS = 30 * 60_000;

const tomtomProvider = createTomTomProvider();
let tomtomDownUntilMs = 0;
let tomtomLastError = '';
let tomtomNotConfigured = false;

/**
 * TomTom (through the same-origin /api/tomtom proxy, which holds the key) when the non-secret build
 * flag VITE_TRAFFIC_ROUTING is 'tomtom', else the OSRM baseline. No API key exists client-side.
 */
export function getRouteProvider(): RouteProvider {
  return import.meta.env.VITE_TRAFFIC_ROUTING === 'tomtom' ? tomtomProvider : osrmProvider;
}

/** Cache key: provider + coords rounded to ~11 m (+ departure rounded to 15 min when it matters). */
export function routeCacheKey(provider: RouteProvider, req: RouteRequest): string {
  const pts = req.points.map((p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`).join(';');
  const dep = provider.departureSensitive ? `@${Math.round(req.departureUtcMs / QUARTER_HOUR_MS)}` : '';
  return `${provider.id}|${pts}${dep}`;
}

const memory = new Map<string, Promise<RouteResult>>();

function isFresh(r: RouteResult): boolean {
  return Date.now() - r.fetchedAtMs < TTL_MS[r.provider];
}

function storage(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

function storedKeys(s: Storage): string[] {
  const keys: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (k?.startsWith(STORAGE_PREFIX)) keys.push(k);
  }
  return keys;
}

function readStored(key: string): RouteResult | null {
  const s = storage();
  if (!s) return null;
  try {
    const raw = s.getItem(STORAGE_PREFIX + key);
    if (!raw) return null;
    const r = JSON.parse(raw) as RouteResult;
    if (!r?.legs?.length || !isFresh(r)) {
      s.removeItem(STORAGE_PREFIX + key);
      return null;
    }
    return r;
  } catch {
    return null;
  }
}

function writeStored(key: string, result: RouteResult): void {
  const s = storage();
  if (!s) return;
  const fetchedAt = (k: string): number => {
    try {
      return (JSON.parse(s.getItem(k) ?? '{}') as Partial<RouteResult>).fetchedAtMs ?? 0;
    } catch {
      return 0;
    }
  };
  try {
    const payload = JSON.stringify(result);
    const others = storedKeys(s)
      .filter((k) => k !== STORAGE_PREFIX + key)
      .sort((a, b) => fetchedAt(a) - fetchedAt(b)); // oldest first
    while (others.length >= MAX_STORED_ROUTES) s.removeItem(others.shift()!);
    for (;;) {
      try {
        s.setItem(STORAGE_PREFIX + key, payload);
        return;
      } catch {
        // Quota: evict our own oldest entry and retry; give up when there is nothing left to evict.
        const victim = others.shift();
        if (!victim) return;
        s.removeItem(victim);
      }
    }
  } catch {
    /* storage unavailable: the in-memory cache still works */
  }
}

function isAbort(err: unknown, signal?: AbortSignal): boolean {
  return !!signal?.aborted || (err instanceof DOMException && err.name === 'AbortError');
}

async function cached(provider: RouteProvider, req: RouteRequest, signal?: AbortSignal): Promise<RouteResult> {
  const key = routeCacheKey(provider, req);

  const inMemory = memory.get(key);
  if (inMemory) {
    try {
      const r = await inMemory;
      if (isFresh(r)) return r;
    } catch {
      /* the request that populated this entry failed or was aborted by its own caller; refetch */
    }
    if (memory.get(key) === inMemory) memory.delete(key);
  }

  const stored = readStored(key);
  if (stored) {
    memory.set(key, Promise.resolve(stored));
    return stored;
  }

  const pending = provider.route(req, signal);
  memory.set(key, pending);
  try {
    const result = await pending;
    writeStored(key, result);
    return result;
  } catch (err) {
    if (memory.get(key) === pending) memory.delete(key);
    throw err;
  }
}


/**
 * Fetch (or reuse) the route for a request. With TomTom routing enabled, a TomTom failure (including
 * a proxy that has no key configured) falls back to the
 * OSRM baseline and the returned `note` says so; the result's `provider` is then 'osrm' and
 * `trafficAware` is false, so the UI never labels a baseline as traffic-adjusted.
 */
export async function fetchRoute(req: RouteRequest, signal?: AbortSignal): Promise<RouteResult> {
  const provider = getRouteProvider();
  if (provider.id === 'osrm') return cached(osrmProvider, req, signal);

  if (Date.now() >= tomtomDownUntilMs) {
    try {
      return await cached(provider, req, signal);
    } catch (err) {
      if (isAbort(err, signal)) throw err;
      tomtomNotConfigured = err instanceof TomTomNotConfiguredError;
      tomtomDownUntilMs = Date.now() + (tomtomNotConfigured ? TOMTOM_NOT_CONFIGURED_BACKOFF_MS : TOMTOM_BACKOFF_MS);
      tomtomLastError = (err instanceof Error ? err.message : String(err)).slice(0, 200);
    }
  }

  const baseline = await cached(osrmProvider, req, signal);
  const reason = tomtomNotConfigured ? 'no TomTom key on the server' : tomtomLastError || 'unknown error';
  return { ...baseline, note: `TomTom unavailable (${reason}); using OSRM free-flow.` };
}

/** Test hook: drop every cached route and forget TomTom failures. */
export function clearRouteCache(): void {
  memory.clear();
  tomtomDownUntilMs = 0;
  tomtomLastError = '';
  tomtomNotConfigured = false;
  const s = storage();
  if (!s) return;
  try {
    for (const k of storedKeys(s)) s.removeItem(k);
  } catch {
    /* ignore */
  }
}
