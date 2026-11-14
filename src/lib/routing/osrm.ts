/**
 * OSRM adapter (public demo server, keyless). Free-flow baseline only: no traffic, and departure
 * time has no effect on the result. Also hosts the leg helpers shared with the TomTom adapter.
 */
import type { LngLat, RouteDirection, RouteLeg, RouteProvider, RouteRequest, RouteResult } from '../../types';
import { type RawStep, coarseDirections, roadBase, signLabel } from './directions';
import { bearingDeg } from '../timeline';

export const OSRM_BASE_URL = 'https://router.project-osrm.org';
export const OSRM_NOTE = 'Free-flow estimate (OSRM). No traffic.';
export const OSRM_ATTRIBUTION = 'Routing: OSRM demo server. Road data © OpenStreetMap contributors.';

/** Keep the whole trip polyline under this many vertices (map + timeline + sessionStorage budget). */
export const MAX_ROUTE_VERTICES = 15_000;
const REQUEST_TIMEOUT_MS = 30_000;

const round1 = (v: number): number => Math.round(v * 10) / 10;

/** Abort when either the caller aborts or the timeout elapses. */
export function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal | undefined {
  const timeout = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;
  if (!signal) return timeout;
  if (!timeout) return signal;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal;
}

/**
 * Drop vertices closer than `minSpacingM` to the previously kept one, unless the road turns there.
 * Kept vertices retain their original cumulative distance/time, so leg totals and the time at any
 * kept vertex are exact; only the drawn shape between kept vertices is straightened.
 */
export function thinLeg(leg: RouteLeg, minSpacingM: number, turnDeg = 12): RouteLeg {
  const n = leg.coords.length;
  if (n <= 2 || minSpacingM <= 0) return leg;
  const keep: number[] = [0];
  let last = 0;
  for (let i = 1; i < n - 1; i++) {
    const farEnough = leg.cumDistM[i] - leg.cumDistM[last] >= minSpacingM;
    let turns = false;
    if (!farEnough && leg.cumDistM[i] > leg.cumDistM[last] && leg.cumDistM[i + 1] > leg.cumDistM[i]) {
      const inB = bearingDeg(leg.coords[last], leg.coords[i]);
      const outB = bearingDeg(leg.coords[i], leg.coords[i + 1]);
      turns = Math.abs(((outB - inB + 540) % 360) - 180) >= turnDeg;
    }
    if (farEnough || turns) {
      keep.push(i);
      last = i;
    }
  }
  keep.push(n - 1);
  return {
    ...leg,
    coords: keep.map((i) => leg.coords[i]),
    cumDistM: keep.map((i) => leg.cumDistM[i]),
    cumTimeS: keep.map((i) => leg.cumTimeS[i]),
  };
}

/** Thin all legs with progressively coarser spacing until the total vertex count fits the budget. */
export function limitVertices(legs: RouteLeg[], maxVertices = MAX_ROUTE_VERTICES): RouteLeg[] {
  const count = (ls: RouteLeg[]) => ls.reduce((s, l) => s + l.coords.length, 0);
  if (count(legs) <= maxVertices) return legs;
  let out = legs;
  for (const spacing of [50, 100, 150, 250, 400, 700, 1200, 2500]) {
    out = legs.map((l) => thinLeg(l, spacing));
    if (count(out) <= maxVertices) return out;
  }
  // Pathological (very long trip): give up on preserving turns.
  for (const spacing of [2500, 5000, 10_000, 25_000]) {
    out = legs.map((l) => thinLeg(l, spacing, 181));
    if (count(out) <= maxVertices) break;
  }
  return out;
}

interface OsrmLeg {
  distance: number;
  duration: number;
  annotation?: { duration?: number[]; distance?: number[] };
  steps?: OsrmStep[];
}
/** With steps=true. `ref` is the route number ("I 5", "I 5; US 99 Hist"), `destinations` the sign text. */
interface OsrmStep {
  distance?: number;
  name?: string;
  ref?: string;
  destinations?: string;
  exits?: string;
  maneuver?: { type?: string; modifier?: string; location?: number[] } | null;
}

/** Sign text: "I 5 North: Los Angeles", "I 5 Truck North, CA 14 Truck", or just "City Center, South Waterfront". */
function parseDestinations(text: string | undefined): { roads: string[]; towards: string | null } {
  const t = (text ?? '').trim();
  if (!t) return { roads: [], towards: null };
  const colon = t.indexOf(':');
  const routePart = colon >= 0 ? t.slice(0, colon) : t;
  const roads = routePart
    .split(/[,;]/)
    .map((x) => signLabel(x))
    .filter((x): x is string => x != null);
  const rest = colon >= 0 ? t.slice(colon + 1).trim() : roads.length > 0 ? '' : t;
  const towards = rest.split(/[,;]/).map((x) => x.trim()).filter(Boolean).slice(0, 2).join(', ');
  return { roads, towards: towards || null };
}

/** OSRM steps (all legs) as provider-neutral raw steps. Distances accumulate across legs. */
export function osrmRawSteps(legs: OsrmLeg[]): RawStep[] {
  const out: RawStep[] = [];
  /** Road -> label with its direction, learnt from sign text ("I 5 North"); `ref` never has one. */
  const withDirection = new Map<string, string>();
  let distM = 0;
  legs.forEach((leg, legIndex) => {
    for (const s of leg.steps ?? []) {
      const m = s.maneuver ?? {};
      const loc = m.location;
      const dest = parseDestinations(s.destinations);
      for (const r of dest.roads) if (r !== roadBase(r)) withDirection.set(roadBase(r), r);
      let roads = (s.ref ?? '')
        .split(';')
        .map((x) => signLabel(x))
        .filter((x): x is string => x != null);
      // A ramp has no ref of its own; its sign says which highway it leads to.
      if (roads.length === 0 && /ramp|fork/.test(m.type ?? '')) roads = dest.roads;
      roads = roads.map((r) => (r === roadBase(r) ? (withDirection.get(r) ?? r) : r));
      const type = m.type ?? '';
      const mod = m.modifier ?? '';
      if (loc) {
        out.push({
          distM,
          lat: loc[1],
          lng: loc[0],
          legIndex,
          type: type === 'arrive' ? (legIndex < legs.length - 1 ? 'waypoint' : 'arrive') : type === 'depart' && legIndex === 0 ? 'depart' : 'maneuver',
          roads,
          street: s.name?.trim() || null,
          towards: dest.towards,
          exit: s.exits?.trim() || null,
          via:
            type === 'off ramp'
              ? 'exit'
              : type === 'fork'
                ? mod.includes('left')
                  ? 'fork-left'
                  : 'fork-right'
                : type === 'merge' || type === 'on ramp'
                  ? 'merge'
                  : type === 'new name' || type === 'continue' || type === 'depart'
                    ? 'continue'
                    : 'turn',
        });
      }
      distM += Math.max(0, s.distance ?? 0);
    }
  });
  return out;
}
interface OsrmResponse {
  code?: string;
  message?: string;
  routes?: { distance: number; duration: number; geometry?: { coordinates?: LngLat[] }; legs?: OsrmLeg[] }[];
}

/**
 * Parse an OSRM `route` response requested with overview=full, geometries=geojson and
 * annotations=duration,distance.
 *
 * Shape verified against the live demo server: the route has ONE geometry for the whole trip, and
 * each leg's annotation arrays hold one entry per segment, so leg i covers
 * coordinates[offset .. offset + annotation.duration.length] and consecutive legs share a vertex.
 *
 * The annotation durations sum to slightly less than leg.duration (about 0.1% on San Diego to
 * Portland: the leg total also includes turn costs), so cumulative times are scaled to end exactly
 * on the leg's reported duration. Distances already match to the metre.
 */
export function parseOsrmResponse(json: unknown, fetchedAtMs: number = Date.now(), pointLabels: string[] = []): RouteResult {
  const data = json as OsrmResponse;
  if (!data || data.code !== 'Ok' || !data.routes?.length) {
    throw new Error(`OSRM: ${data?.message || data?.code || 'no route returned'}`);
  }
  const r = data.routes[0];
  const all = r.geometry?.coordinates;
  if (!all?.length || !r.legs?.length) throw new Error('OSRM: response has no geometry');

  let offset = 0;
  const legs: RouteLeg[] = r.legs.map((leg, li) => {
    const segDur = leg.annotation?.duration;
    const segDist = leg.annotation?.distance;
    if (!segDur || !segDist || segDur.length !== segDist.length) {
      throw new Error('OSRM: response is missing per-segment annotations');
    }
    const nSeg = segDur.length;
    if (offset + nSeg > all.length - 1) {
      throw new Error(`OSRM: leg ${li} annotations do not line up with the geometry`);
    }
    const coords = all.slice(offset, offset + nSeg + 1);
    offset += nSeg;

    const cumDistM = new Array<number>(nSeg + 1);
    const cumTimeS = new Array<number>(nSeg + 1);
    cumDistM[0] = 0;
    cumTimeS[0] = 0;
    let d = 0;
    let t = 0;
    for (let i = 0; i < nSeg; i++) {
      d += Math.max(0, segDist[i]);
      t += Math.max(0, segDur[i]);
      cumDistM[i + 1] = d;
      cumTimeS[i + 1] = t;
    }
    const tScale = t > 0 && leg.duration > 0 ? leg.duration / t : 1;
    const dScale = d > 0 && leg.distance > 0 ? leg.distance / d : 1;
    for (let i = 1; i <= nSeg; i++) {
      cumDistM[i] = round1(cumDistM[i] * dScale);
      cumTimeS[i] = round1(cumTimeS[i] * tScale);
    }
    return { coords, cumDistM, cumTimeS, distanceM: cumDistM[nSeg], durationS: cumTimeS[nSeg] };
  });

  const thinned = limitVertices(legs);
  const distanceM = round1(thinned.reduce((s, l) => s + l.distanceM, 0));
  // Directions are a nicety: never let odd guidance fail the route.
  let directions: RouteDirection[] | undefined;
  try {
    const coarse = coarseDirections(osrmRawSteps(r.legs), distanceM, pointLabels);
    if (coarse.length >= 2) directions = coarse;
  } catch {
    directions = undefined;
  }
  return {
    provider: 'osrm',
    trafficAware: false,
    timePrecision: 'segment',
    note: OSRM_NOTE,
    legs: thinned,
    distanceM,
    durationS: round1(thinned.reduce((s, l) => s + l.durationS, 0)),
    fetchedAtMs,
    attribution: OSRM_ATTRIBUTION,
    ...(directions ? { directions } : {}),
  };
}

export function osrmUrl(req: RouteRequest): string {
  const coords = req.points.map((p) => `${p.lng.toFixed(5)},${p.lat.toFixed(5)}`).join(';');
  return `${OSRM_BASE_URL}/route/v1/driving/${coords}?overview=full&geometries=geojson&annotations=duration,distance&steps=true`;
}

export const osrmProvider: RouteProvider = {
  id: 'osrm',
  departureSensitive: false,
  async route(req: RouteRequest, signal?: AbortSignal): Promise<RouteResult> {
    if (req.points.length < 2) throw new Error('A route needs an origin and a destination.');
    const res = await fetch(osrmUrl(req), { signal: withTimeout(signal, REQUEST_TIMEOUT_MS) });
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      /* non-JSON error body (rate limit / gateway) */
    }
    if (!res.ok && !(json as OsrmResponse | null)?.code) {
      throw new Error(`OSRM demo server returned HTTP ${res.status}`);
    }
    return parseOsrmResponse(json, Date.now(), req.points.map((p) => p.label));
  },
};
