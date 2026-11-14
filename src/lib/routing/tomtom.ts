/**
 * TomTom Routing API v1 adapter (calculateRoute). Only used when the build flag
 * VITE_TRAFFIC_ROUTING is 'tomtom'.
 *
 * The API key never reaches the browser. Requests go to a same-origin proxy (`/api/tomtom/<TomTom
 * path and query, without the key param>`), which adds the key server-side and returns TomTom's
 * status and body unchanged, or 503 `{ "error": "tomtom_not_configured" }` when it has no key.
 *
 * Written against https://docs.tomtom.com/routing-api/documentation/tomtom-maps/v1/calculate-route
 * and unit-tested with a fixture. The request and response shapes were also checked once against
 * the live API (San Diego to Portland, direct and via Weed).
 *
 * Time precision (checked live): leg summaries only give leg totals, but with
 * extendedRouteRepresentation=travelTime the route also carries `progress`: TomTom's own cumulative
 * travel time at a subset of polyline points (172 points on San Diego to Portland, roughly every
 * 10 km, denser in towns). When that is present and consistent we anchor times on those points
 * (timePrecision 'segment') and only interpolate by distance BETWEEN anchors, and the note says so.
 * Without it we fall back to leg totals spread by distance (timePrecision 'leg'). Either way we
 * never invent a per-segment split of a traffic delay.
 *
 * travelMode stays `car`: an RV is not a TomTom `truck` (that mode wants dimensions/weight and
 * applies commercial restrictions). RV pace is modelled downstream by TripPlan.speedFactor.
 */
import type { LngLat, RouteDirection, RouteLeg, RouteProvider, RouteRequest, RouteResult } from '../../types';
import { type RawStep, coarseDirections, signLabel } from './directions';
import { fmtDuration, fmtLocal } from '../format';
import { haversineM } from '../timeline';
import { limitVertices, withTimeout } from './osrm';

/** Same-origin proxy in front of https://api.tomtom.com. */
export const TOMTOM_PROXY_BASE = '/api/tomtom';

/** The proxy is up but has no TOMTOM_API_KEY, so retrying soon is pointless. */
export class TomTomNotConfiguredError extends Error {
  constructor() {
    super('the server has no TomTom key configured');
    this.name = 'TomTomNotConfiguredError';
  }
}
export const TOMTOM_ATTRIBUTION = 'Routing and traffic estimate © TomTom.';
const REQUEST_TIMEOUT_MS = 30_000;
/** departAt must not be in the past; anything closer than this is sent as "now". */
const MIN_LEAD_MS = 2 * 60_000;

const round1 = (v: number): number => Math.round(v * 10) / 10;

interface TomTomSummary {
  lengthInMeters?: number;
  travelTimeInSeconds?: number;
  trafficDelayInSeconds?: number;
  noTrafficTravelTimeInSeconds?: number;
  historicTrafficTravelTimeInSeconds?: number;
  liveTrafficIncidentsTravelTimeInSeconds?: number;
  departureTime?: string;
  arrivalTime?: string;
}
interface TomTomResponse {
  routes?: {
    summary?: TomTomSummary;
    /** Present with extendedRouteRepresentation. pointIndex counts across all legs' points. */
    progress?: { pointIndex?: number; travelTimeInSeconds?: number; distanceInMeters?: number }[];
    legs?: { summary?: TomTomSummary; points?: { latitude: number; longitude: number }[] }[];
    /** Present with instructionsType. */
    guidance?: { instructions?: TomTomInstruction[] };
  }[];
  detailedError?: { code?: string; message?: string };
  /** Proxy errors are a string code; TomTom gateway errors are an object. */
  error?: string | { description?: string };
}

/** One guidance instruction (instructionsType=text). Field names as seen in live responses. */
interface TomTomInstruction {
  /** Metres from the start of the route, continuing across legs. */
  routeOffsetInMeters?: number;
  point?: { latitude?: number; longitude?: number };
  /** LOCATION_DEPARTURE | LOCATION_WAYPOINT | LOCATION_ARRIVAL | TURN | ROAD_CHANGE | DIRECTION_INFO */
  instructionType?: string;
  /** Already in sign style with direction: ["I-5 N", "CA-99 N"]. */
  roadNumbers?: string[];
  street?: string;
  exitNumber?: string;
  signpostText?: string;
  /** DEPART, KEEP_LEFT, KEEP_RIGHT, MOTORWAY_EXIT_RIGHT, ENTER_FREEWAY, FOLLOW, STRAIGHT, TURN_LEFT, ... */
  maneuver?: string;
}

/** TomTom guidance as provider-neutral raw steps. */
export function tomtomRawSteps(instructions: TomTomInstruction[]): RawStep[] {
  const out: RawStep[] = [];
  let legIndex = 0;
  for (const i of instructions) {
    const lat = i.point?.latitude;
    const lng = i.point?.longitude;
    if (typeof lat !== 'number' || typeof lng !== 'number' || typeof i.routeOffsetInMeters !== 'number') continue;
    const man = i.maneuver ?? '';
    const type: RawStep['type'] =
      i.instructionType === 'LOCATION_DEPARTURE'
        ? 'depart'
        : i.instructionType === 'LOCATION_WAYPOINT'
          ? 'waypoint'
          : i.instructionType === 'LOCATION_ARRIVAL'
            ? 'arrive'
            : 'maneuver';
    out.push({
      distM: i.routeOffsetInMeters,
      lat,
      lng,
      legIndex,
      type,
      roads: (i.roadNumbers ?? []).map((r) => signLabel(r)).filter((r): r is string => r != null),
      street: i.street?.trim() || null,
      towards: i.signpostText?.trim() || null,
      exit: i.exitNumber?.trim() || null,
      via: /EXIT/.test(man)
        ? 'exit'
        : man === 'KEEP_LEFT'
          ? 'fork-left'
          : man === 'KEEP_RIGHT'
            ? 'fork-right'
            : /^ENTER_|MERGE/.test(man)
              ? 'merge'
              : man === 'FOLLOW' || man === 'STRAIGHT' || man === 'DEPART'
                ? 'continue'
                : 'turn',
    });
    if (type === 'waypoint') legIndex++;
  }
  return out;
}

/** RFC 3339 with an explicit UTC offset, the form shown in TomTom's docs. */
export function toDepartAt(utcMs: number): string {
  return new Date(utcMs).toISOString().replace(/\.\d{3}Z$/, '+00:00');
}

export function tomtomUrl(
  req: RouteRequest,
  nowMs: number = Date.now(),
  baseUrl: string = TOMTOM_PROXY_BASE,
): string {
  const locations = req.points.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join(':');
  const params = new URLSearchParams({
    traffic: 'true',
    travelMode: 'car',
    routeType: 'fastest',
    computeTravelTimeFor: 'all',
    routeRepresentation: 'polyline',
    // Guidance for the coarse directions list (adds about 20 kB to a 730 kB response).
    instructionsType: 'text',
    language: 'en-US',
  });
  // Ask for TomTom's cumulative time/distance at points along the polyline (`progress`).
  params.append('extendedRouteRepresentation', 'travelTime');
  params.append('extendedRouteRepresentation', 'distance');
  if (req.departureUtcMs - nowMs >= MIN_LEAD_MS) params.set('departAt', toDepartAt(req.departureUtcMs));
  // Digits, '.', '-', ',' and ':' are all legal in a URL path, so the locations go in unencoded
  // (nothing for a proxy to double-encode).
  return `${baseUrl.replace(/\/+$/, '')}/routing/1/calculateRoute/${locations}/json?${params}`;
}

/**
 * Parse a calculateRoute response (computeTravelTimeFor=all, routeRepresentation=polyline).
 * `requestedDepartureUtcMs` is what the plan asked for; the departure TomTom actually computed for
 * is read from summary.departureTime when present.
 */
export function parseTomTomResponse(
  json: unknown,
  requestedDepartureUtcMs: number,
  fetchedAtMs: number = Date.now(),
  pointLabels: string[] = [],
): RouteResult {
  const data = json as TomTomResponse;
  if (data?.detailedError) {
    throw new Error(`TomTom: ${data.detailedError.message || data.detailedError.code || 'routing error'}`);
  }
  const route = data?.routes?.[0];
  if (!route?.legs?.length) throw new Error('TomTom: no route returned');

  // Provider time at every vertex (indexed across all legs), interpolated between `progress`
  // anchors by distance along the polyline. null when progress is absent or does not line up.
  const allCoords: LngLat[] = route.legs.flatMap((l) => (l.points ?? []).map((p): LngLat => [p.longitude, p.latitude]));
  const anchors = (route.progress ?? []).filter(
    (p): p is { pointIndex: number; travelTimeInSeconds: number } =>
      Number.isInteger(p.pointIndex) && typeof p.travelTimeInSeconds === 'number',
  );
  let vertexTimeS: Float64Array | null = null;
  const anchorsOk =
    anchors.length >= 3 &&
    anchors[0].pointIndex === 0 &&
    anchors[anchors.length - 1].pointIndex === allCoords.length - 1 &&
    anchors.every(
      (a, i) =>
        i === 0 ||
        (a.pointIndex > anchors[i - 1].pointIndex && a.travelTimeInSeconds >= anchors[i - 1].travelTimeInSeconds),
    );
  if (anchorsOk) {
    const g = new Float64Array(allCoords.length);
    for (let i = 1; i < allCoords.length; i++) g[i] = g[i - 1] + haversineM(allCoords[i - 1], allCoords[i]);
    vertexTimeS = new Float64Array(allCoords.length);
    for (let k = 1; k < anchors.length; k++) {
      const a = anchors[k - 1];
      const b = anchors[k];
      const span = g[b.pointIndex] - g[a.pointIndex];
      for (let i = a.pointIndex; i <= b.pointIndex; i++) {
        const f = span > 0 ? (g[i] - g[a.pointIndex]) / span : (i - a.pointIndex) / (b.pointIndex - a.pointIndex);
        vertexTimeS[i] = a.travelTimeInSeconds + f * (b.travelTimeInSeconds - a.travelTimeInSeconds);
      }
    }
    // Leg ends must agree with the leg summaries (they did to the second live); otherwise distrust it.
    let off = 0;
    for (const leg of route.legs) {
      const n = leg.points?.length ?? 0;
      const fromProgress = n > 0 ? vertexTimeS[off + n - 1] - vertexTimeS[off] : 0;
      const reported = leg.summary?.travelTimeInSeconds ?? NaN;
      if (!(Math.abs(fromProgress - reported) <= Math.max(30, reported * 0.02))) {
        vertexTimeS = null;
        break;
      }
      off += n;
    }
  }

  let legOffset = 0;
  const legs: RouteLeg[] = route.legs.map((leg, li) => {
    const pts = leg.points ?? [];
    const off = legOffset;
    legOffset += pts.length;
    const travelS = leg.summary?.travelTimeInSeconds;
    if (pts.length < 1 || travelS == null) throw new Error(`TomTom: leg ${li} has no geometry or travel time`);
    const coords: LngLat[] = pts.map((p) => [p.longitude, p.latitude]);

    const geomDist = new Array<number>(coords.length);
    geomDist[0] = 0;
    for (let i = 1; i < coords.length; i++) geomDist[i] = geomDist[i - 1] + haversineM(coords[i - 1], coords[i]);
    const geomTotal = geomDist[coords.length - 1];
    const lengthM = leg.summary?.lengthInMeters ?? geomTotal;

    const last = coords.length - 1;
    const frac = (i: number) => (geomTotal > 0 ? geomDist[i] / geomTotal : i === last ? 1 : 0);
    const cumDistM = coords.map((_, i) => round1(frac(i) * lengthM));
    let cumTimeS: number[];
    const legProgressS = vertexTimeS ? vertexTimeS[off + last] - vertexTimeS[off] : 0;
    if (vertexTimeS && legProgressS > 0) {
      // Anchored on TomTom's progress points; rescaled (by well under 2%) to end on the leg total.
      const scale = travelS / legProgressS;
      const vt = vertexTimeS;
      cumTimeS = coords.map((_, i) => round1((vt[off + i] - vt[off]) * scale));
    } else {
      // Only the leg total is real. Spread it by distance: constant speed within the leg.
      cumTimeS = coords.map((_, i) => round1(frac(i) * travelS));
    }
    return { coords, cumDistM, cumTimeS, distanceM: cumDistM[last], durationS: cumTimeS[last] };
  });

  const sumLegs = (pick: (s: TomTomSummary) => number | undefined): number | undefined => {
    let total = 0;
    for (const leg of route.legs!) {
      const v = leg.summary ? pick(leg.summary) : undefined;
      if (v == null) return undefined;
      total += v;
    }
    return total;
  };
  const noTrafficDurationS =
    route.summary?.noTrafficTravelTimeInSeconds ?? sumLegs((s) => s.noTrafficTravelTimeInSeconds);

  const parsedDeparture = route.summary?.departureTime ? Date.parse(route.summary.departureTime) : NaN;
  const computedForDepartureUtcMs = Number.isFinite(parsedDeparture) ? parsedDeparture : requestedDepartureUtcMs;

  const thinned = limitVertices(legs);
  const durationS = round1(thinned.reduce((s, l) => s + l.durationS, 0));
  // Verified live: TomTom's own trafficDelayInSeconds only counts live incidents and is 0 for a
  // future departure even when the historic-traffic model adds 30+ minutes. The delay that matters
  // for planning is predicted time minus free-flow time, so report that when free-flow is known.
  const trafficDelayS =
    noTrafficDurationS != null
      ? Math.max(0, round1(durationS - noTrafficDurationS))
      : (route.summary?.trafficDelayInSeconds ?? sumLegs((s) => s.trafficDelayInSeconds));

  const anchored = vertexTimeS != null;
  let note = `TomTom traffic for a ${fmtLocal(computedForDepartureUtcMs)} departure`;
  if (noTrafficDurationS != null) {
    const extraS = durationS - noTrafficDurationS;
    const amount = Math.abs(extraS) >= 3600 ? fmtDuration(Math.abs(extraS)) : `${Math.round(Math.abs(extraS) / 60)} min`;
    note += extraS >= 0 ? `: +${amount} over free flow` : `: ${amount} under free flow`;
  }
  note += '.';
  if (!anchored) note += ' Times within each leg are estimated.';
  if (Math.abs(computedForDepartureUtcMs - requestedDepartureUtcMs) > 5 * 60_000) {
    note += ` Planned departure ${fmtLocal(requestedDepartureUtcMs)} is in the past.`;
  }

  // Directions are a nicety: never let odd guidance fail the route.
  let directions: RouteDirection[] | undefined;
  try {
    const coarse = coarseDirections(
      tomtomRawSteps(route.guidance?.instructions ?? []),
      legs.reduce((sum, l) => sum + l.distanceM, 0),
      pointLabels,
    );
    if (coarse.length >= 2) directions = coarse;
  } catch {
    directions = undefined;
  }

  return {
    provider: 'tomtom',
    trafficAware: true,
    timePrecision: anchored ? 'segment' : 'leg',
    note,
    legs: thinned,
    distanceM: round1(thinned.reduce((s, l) => s + l.distanceM, 0)),
    durationS,
    noTrafficDurationS,
    trafficDelayS,
    computedForDepartureUtcMs,
    fetchedAtMs,
    attribution: TOMTOM_ATTRIBUTION,
    ...(directions ? { directions } : {}),
  };
}

export function createTomTomProvider(baseUrl: string = TOMTOM_PROXY_BASE): RouteProvider {
  return {
    id: 'tomtom',
    departureSensitive: true,
    async route(req: RouteRequest, signal?: AbortSignal): Promise<RouteResult> {
      if (req.points.length < 2) throw new Error('A route needs an origin and a destination.');
      const res = await fetch(tomtomUrl(req, Date.now(), baseUrl), { signal: withTimeout(signal, REQUEST_TIMEOUT_MS) });
      let json: TomTomResponse | null = null;
      try {
        json = (await res.json()) as TomTomResponse;
      } catch {
        /* auth and quota errors come back as non-JSON bodies */
      }
      if (!res.ok) {
        if (res.status === 503 && json?.error === 'tomtom_not_configured') throw new TomTomNotConfiguredError();
        const proxyError = typeof json?.error === 'string' ? json.error : json?.error?.description;
        const detail = json?.detailedError?.message || json?.detailedError?.code || proxyError;
        const hint =
          res.status === 403 ? ' (key rejected or quota exceeded)' : res.status === 429 ? ' (rate limited)' : '';
        throw new Error(`TomTom returned HTTP ${res.status}${hint}${detail ? `: ${detail}` : ''}`);
      }
      return parseTomTomResponse(json, req.departureUtcMs, Date.now(), req.points.map((p) => p.label));
    },
  };
}
