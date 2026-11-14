/**
 * Trip timeline engine. Pure: no network, no clocks.
 *
 * Turns a provider route (drive seconds per vertex, per leg) plus a plan (departure, speedFactor,
 * stops) into one polyline with an absolute UTC time at every vertex, and a set of DISTANCE-based
 * samples whose locations depend only on the route geometry and waypoints, never on departure time,
 * speedFactor, or stop durations. The weather cache relies on that stability.
 */
import type {
  LngLat,
  RouteResult,
  RouteSample,
  StopEvent,
  TripPlan,
  TripTimeline,
  VehicleState,
} from '../types';

const EARTH_RADIUS_M = 6371008.8;
const DEG = Math.PI / 180;

/** Great-circle distance in metres between two [lng, lat] points. */
export function haversineM(a: LngLat, b: LngLat): number {
  const lat1 = a[1] * DEG;
  const lat2 = b[1] * DEG;
  const dLat = lat2 - lat1;
  const dLng = (b[0] - a[0]) * DEG;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Initial compass bearing from a to b, degrees clockwise from north in [0, 360). */
export function bearingDeg(a: LngLat, b: LngLat): number {
  const lat1 = a[1] * DEG;
  const lat2 = b[1] * DEG;
  const dLng = (b[0] - a[0]) * DEG;
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  const deg = Math.atan2(y, x) / DEG;
  return (deg + 360) % 360;
}

/** First index i with arr[i] >= v (arr ascending). Returns arr.length if none. */
function lowerBound(arr: ArrayLike<number>, v: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** First index i with arr[i] > v (arr ascending). Returns arr.length if none. */
function upperBound(arr: ArrayLike<number>, v: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const round5 = (v: number): number => Math.round(v * 1e5) / 1e5;

/** Position at a distance along the path. Depends only on coords/distM, so it is departure-independent. */
function positionAtDist(path: TripTimeline['path'], distM: number): LngLat {
  const n = path.coords.length;
  if (n === 0) return [0, 0];
  const i = lowerBound(path.distM, distM);
  if (i <= 0) return path.coords[0];
  if (i >= n) return path.coords[n - 1];
  const d0 = path.distM[i - 1];
  const d1 = path.distM[i];
  const f = d1 > d0 ? (distM - d0) / (d1 - d0) : 0;
  const a = path.coords[i - 1];
  const b = path.coords[i];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}

/**
 * Time (UTC ms) the vehicle first reaches `distM` metres from the trip start.
 * At a stop location this is the ARRIVAL time, not the departure. Clamped to the trip.
 */
export function timeAtDist(timeline: TripTimeline, distM: number): number {
  const { distM: dist, tMs } = timeline.path;
  const n = dist.length;
  if (n === 0) return timeline.departUtcMs;
  const i = lowerBound(dist, distM);
  if (i <= 0) return tMs[0];
  if (i >= n) return tMs[n - 1];
  const d0 = dist[i - 1];
  const d1 = dist[i];
  if (d1 <= d0) return tMs[i];
  const f = (distM - d0) / (d1 - d0);
  return tMs[i - 1] + (tMs[i] - tMs[i - 1]) * f;
}

export function buildTimeline(
  plan: TripPlan,
  route: RouteResult,
  opts: { sampleSpacingM?: number } = {},
): TripTimeline {
  const spacingM = Math.max(500, opts.sampleSpacingM ?? 25_000);
  const speedFactor = Number.isFinite(plan.speedFactor) && plan.speedFactor > 0 ? plan.speedFactor : 1;

  const coords: LngLat[] = [];
  const distM: number[] = [];
  const tMs: number[] = [];
  const stops: StopEvent[] = [];
  /** Trip distance at the end of each leg (i.e. at each waypoint, then the destination). */
  const legEndDistM: number[] = [];

  let distOffsetM = 0;
  let clockMs = plan.departureUtcMs;
  let driveMs = 0;
  let stopMs = 0;

  const legs = route.legs.filter((l) => l.coords.length > 0);
  legs.forEach((leg, li) => {
    const n = leg.coords.length;
    const legStartMs = clockMs;
    // The first vertex of every later leg is the waypoint we are already standing on.
    for (let k = li === 0 ? 0 : 1; k < n; k++) {
      coords.push(leg.coords[k]);
      distM.push(distOffsetM + leg.cumDistM[k]);
      tMs.push(legStartMs + (leg.cumTimeS[k] * 1000) / speedFactor);
    }
    if (li === 0 && n === 1 && coords.length === 0) coords.push(leg.coords[0]);

    const legDriveMs = (leg.cumTimeS[n - 1] * 1000) / speedFactor;
    distOffsetM += leg.cumDistM[n - 1];
    clockMs = legStartMs + legDriveMs;
    driveMs += legDriveMs;
    legEndDistM.push(distOffsetM);

    // Leg li ends at waypoint li (the last leg ends at the destination).
    const wp = li < legs.length - 1 ? plan.waypoints[li] : undefined;
    if (wp && wp.stopMinutes > 0 && coords.length > 0) {
      const dwellMs = wp.stopMinutes * 60_000;
      const at = coords[coords.length - 1];
      stops.push({
        waypointId: wp.id,
        label: wp.place.label,
        lat: at[1],
        lng: at[0],
        distM: distOffsetM,
        arriveUtcMs: clockMs,
        departUtcMs: clockMs + dwellMs,
      });
      clockMs += dwellMs;
      stopMs += dwellMs;
      // Dwell = duplicate vertex: same place, later time.
      coords.push(at);
      distM.push(distOffsetM);
      tMs.push(clockMs);
    }
  });

  const totalDistM = distOffsetM;
  const path = { coords, distM, tMs };

  const timeline: TripTimeline = {
    plan,
    route,
    path,
    samples: [],
    stops,
    departUtcMs: plan.departureUtcMs,
    arriveUtcMs: tMs.length > 0 ? tMs[tMs.length - 1] : plan.departureUtcMs,
    totalDistM,
    driveDurationS: driveMs / 1000,
    stopDurationS: stopMs / 1000,
  };

  // ---- distance-based samples -------------------------------------------------------------
  // Anchors: start, every waypoint (whether or not it has a dwell, so toggling a stop's duration
  // does not move samples), and the end. Between them, a fixed grid at k * spacing from the start.
  // Grid points that land too close to an anchor are dropped rather than nudged.
  if (coords.length > 0) {
    const anchors = [0, ...legEndDistM];
    const minGapM = spacingM * 0.2;
    const sampleDists = [...anchors];
    for (let d = spacingM; d < totalDistM; d += spacingM) {
      if (anchors.every((a) => Math.abs(a - d) >= minGapM)) sampleDists.push(d);
    }
    sampleDists.sort((a, b) => a - b);

    let prev = -Infinity;
    for (const d of sampleDists) {
      if (d - prev < 1) continue; // zero-length legs etc.
      prev = d;
      const [lng, lat] = positionAtDist(path, d);
      const legIndex = Math.min(Math.max(0, legEndDistM.length - 1), lowerBound(legEndDistM, d));
      const sample: RouteSample = {
        index: timeline.samples.length,
        lat: round5(lat),
        lng: round5(lng),
        distM: d,
        etaUtcMs: timeAtDist(timeline, d),
        legIndex,
      };
      timeline.samples.push(sample);
    }
  }

  return timeline;
}

/** Bearing of path segment i -> i+1, skipping zero-length segments (dwells, duplicate vertices). */
function segmentBearing(coords: LngLat[], i: number): number {
  const n = coords.length;
  const differs = (a: LngLat, b: LngLat) => a[0] !== b[0] || a[1] !== b[1];
  for (let j = i; j >= 0 && j + 1 < n; j--) {
    if (differs(coords[j], coords[j + 1])) return bearingDeg(coords[j], coords[j + 1]);
  }
  for (let j = Math.max(0, i + 1); j + 1 < n; j++) {
    if (differs(coords[j], coords[j + 1])) return bearingDeg(coords[j], coords[j + 1]);
  }
  return 0;
}

function sampleCursorAt(samples: RouteSample[], distM: number): number {
  const n = samples.length;
  if (n <= 1) return 0;
  // largest j with samples[j].distM <= distM
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (samples[mid].distM <= distM) lo = mid;
    else hi = mid - 1;
  }
  if (lo >= n - 1) return n - 1;
  const d0 = samples[lo].distM;
  const d1 = samples[lo + 1].distM;
  const f = d1 > d0 ? Math.min(1, Math.max(0, (distM - d0) / (d1 - d0))) : 0;
  return lo + f;
}

/** Vehicle state at an instant. Clamps to the origin before departure and the destination after arrival. */
export function vehicleAt(timeline: TripTimeline, tMs: number): VehicleState {
  const { coords, distM, tMs: times } = timeline.path;
  const n = coords.length;
  const total = timeline.totalDistM;

  const fixed = (i: number, phase: VehicleState['phase'], bearingIdx: number): VehicleState => ({
    tMs,
    lat: n ? coords[i][1] : 0,
    lng: n ? coords[i][0] : 0,
    distM: n ? distM[i] : 0,
    remainingDistM: n ? Math.max(0, total - distM[i]) : 0,
    bearingDeg: n ? segmentBearing(coords, bearingIdx) : 0,
    speedKph: 0,
    stoppedAt: null,
    phase,
    sampleCursor: n ? sampleCursorAt(timeline.samples, distM[i]) : 0,
  });

  if (n === 0 || tMs < times[0]) return fixed(0, 'before', 0);
  if (tMs >= times[n - 1]) return fixed(n - 1, 'arrived', n - 2);

  // times[i] <= tMs < times[i + 1]; upperBound guarantees a strictly positive segment duration.
  const i = upperBound(times, tMs) - 1;
  const t0 = times[i];
  const t1 = times[i + 1];
  const f = (tMs - t0) / (t1 - t0);
  const a = coords[i];
  const b = coords[i + 1];
  const d = distM[i] + (distM[i + 1] - distM[i]) * f;
  const segDistM = distM[i + 1] - distM[i];

  let stoppedAt: StopEvent | null = null;
  if (segDistM === 0) {
    stoppedAt = timeline.stops.find((s) => tMs >= s.arriveUtcMs && tMs < s.departUtcMs) ?? null;
  }

  return {
    tMs,
    lat: a[1] + (b[1] - a[1]) * f,
    lng: a[0] + (b[0] - a[0]) * f,
    distM: d,
    remainingDistM: Math.max(0, total - d),
    bearingDeg: segmentBearing(coords, i),
    speedKph: (segDistM / (t1 - t0)) * 3600, // m/ms -> km/h
    stoppedAt,
    phase: stoppedAt ? 'stopped' : 'driving',
    sampleCursor: sampleCursorAt(timeline.samples, d),
  };
}

/** Index of the sample closest to a point (e.g. a map click). -1 if the timeline has no samples. */
export function nearestSampleIndex(timeline: TripTimeline, lat: number, lng: number): number {
  let best = -1;
  let bestD = Infinity;
  const cosLat = Math.cos(lat * DEG);
  for (const s of timeline.samples) {
    const dy = s.lat - lat;
    const dx = (s.lng - lng) * cosLat;
    const d = dx * dx + dy * dy;
    if (d < bestD) {
      bestD = d;
      best = s.index;
    }
  }
  return best;
}
