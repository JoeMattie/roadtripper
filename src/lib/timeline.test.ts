import { describe, expect, it } from 'vitest';
import type { LngLat, Place, RouteLeg, RouteResult, RouteTown, TripPlan } from '../types';
import { fmtLocal, utcMsToWallTime, wallTimeToUtcMs } from './format';
import { isDark } from './sun';
import { defaultPlan, nextFridayAt } from './presets';
import { bearingDeg, buildTimeline, hasDrivingDays, haversineM, nearestSampleIndex, timeAtDist, vehicleAt } from './timeline';

const HOUR_MS = 3_600_000;

/** Straight leg due north along a meridian, with a slow first half and a fast second half. */
function makeLeg(startLat: number, lengthKm: number, nSeg = 200): RouteLeg {
  const lng = -122;
  const coords: LngLat[] = [];
  const cumDistM: number[] = [];
  const cumTimeS: number[] = [];
  const segM = (lengthKm * 1000) / nSeg;
  let t = 0;
  for (let i = 0; i <= nSeg; i++) {
    coords.push([lng, startLat + (i * segM) / 111_195]);
    cumDistM.push(i * segM);
    cumTimeS.push(t);
    t += segM / (i < nSeg / 2 ? 20 : 30); // 20 m/s then 30 m/s
  }
  return { coords, cumDistM, cumTimeS, distanceM: lengthKm * 1000, durationS: cumTimeS[nSeg] };
}

function makeRoute(legs: RouteLeg[]): RouteResult {
  return {
    provider: 'osrm',
    trafficAware: false,
    timePrecision: 'segment',
    note: 'test',
    legs,
    distanceM: legs.reduce((s, l) => s + l.distanceM, 0),
    durationS: legs.reduce((s, l) => s + l.durationS, 0),
    fetchedAtMs: 0,
    attribution: 'test',
  };
}

const place = (label: string, lat: number): Place => ({ label, lat, lng: -122, timezone: 'America/Los_Angeles' });

// Friday 2026-11-13 22:00 PST = Saturday 06:00 UTC.
const DEPART = wallTimeToUtcMs('2026-11-13T22:00');

// Leg 1: 300 km, leg 2: 200 km. Second leg starts exactly where the first ends.
const leg1 = makeLeg(40, 300);
const leg2 = makeLeg(leg1.coords[leg1.coords.length - 1][1], 200);
const route2 = makeRoute([leg1, leg2]);
const route1 = makeRoute([makeLeg(40, 500)]);

function plan(over: Partial<TripPlan> = {}, stopMinutes = 0): TripPlan {
  return {
    origin: place('A', 40),
    destination: place('C', 44.5),
    waypoints: [{ id: 'wp1', place: place('B', 42.7), stopMinutes }],
    departureUtcMs: DEPART,
    speedFactor: 1,
    ...over,
  };
}

describe('geometry helpers', () => {
  it('haversineM and bearingDeg', () => {
    expect(haversineM([0, 0], [0, 1])).toBeCloseTo(111_195, -2);
    expect(haversineM([-117.1611, 32.7157], [-122.6784, 45.5152]) / 1000).toBeCloseTo(1501, -1);
    expect(bearingDeg([0, 0], [0, 1])).toBeCloseTo(0);
    expect(bearingDeg([0, 0], [1, 0])).toBeCloseTo(90);
    expect(bearingDeg([0, 1], [0, 0])).toBeCloseTo(180);
    expect(bearingDeg([1, 0], [0, 0])).toBeCloseTo(270);
  });
});

describe('buildTimeline', () => {
  it('concatenates legs without duplicating the waypoint vertex when there is no stop', () => {
    const tl = buildTimeline(plan(), route2);
    expect(tl.path.coords.length).toBe(leg1.coords.length + leg2.coords.length - 1);
    expect(tl.stops).toEqual([]);
    expect(tl.totalDistM).toBeCloseTo(500_000, 3);
    expect(tl.driveDurationS).toBeCloseTo(route2.durationS, 6);
    expect(tl.stopDurationS).toBe(0);
    expect(tl.departUtcMs).toBe(DEPART);
    expect(tl.arriveUtcMs).toBeCloseTo(DEPART + route2.durationS * 1000, 3);
    for (let i = 1; i < tl.path.tMs.length; i++) {
      expect(tl.path.tMs[i]).toBeGreaterThanOrEqual(tl.path.tMs[i - 1]);
      expect(tl.path.distM[i]).toBeGreaterThanOrEqual(tl.path.distM[i - 1]);
    }
  });

  it('a stop inserts a duplicate vertex and shifts every downstream ETA, but nothing upstream', () => {
    const base = buildTimeline(plan(), route2);
    const stopped = buildTimeline(plan({}, 45), route2);
    const dwellMs = 45 * 60_000;

    expect(stopped.path.coords.length).toBe(base.path.coords.length + 1);
    expect(stopped.stops).toHaveLength(1);
    const stop = stopped.stops[0];
    expect(stop.waypointId).toBe('wp1');
    expect(stop.label).toBe('B');
    expect(stop.distM).toBeCloseTo(300_000, 3);
    expect(stop.arriveUtcMs).toBeCloseTo(DEPART + leg1.durationS * 1000, 3);
    expect(stop.departUtcMs - stop.arriveUtcMs).toBe(dwellMs);

    // The dwell is two consecutive vertices at the same coord and distance.
    const k = leg1.coords.length - 1;
    expect(stopped.path.coords[k + 1]).toEqual(stopped.path.coords[k]);
    expect(stopped.path.distM[k + 1]).toBe(stopped.path.distM[k]);
    expect(stopped.path.tMs[k + 1] - stopped.path.tMs[k]).toBe(dwellMs);

    expect(stopped.arriveUtcMs - base.arriveUtcMs).toBeCloseTo(dwellMs, 3);
    expect(stopped.stopDurationS).toBe(45 * 60);
    expect(stopped.driveDurationS).toBeCloseTo(base.driveDurationS, 6);

    expect(stopped.samples.length).toBe(base.samples.length);
    stopped.samples.forEach((s, i) => {
      const b = base.samples[i];
      expect([s.lat, s.lng, s.distM]).toEqual([b.lat, b.lng, b.distM]);
      // The sample AT the stop carries the arrival time, so it is not shifted either.
      const expectedShift = s.distM > stop.distM ? dwellMs : 0;
      expect(s.etaUtcMs - b.etaUtcMs).toBeCloseTo(expectedShift, 3);
    });
  });

  it('speedFactor scales drive time by 1/speedFactor and leaves stops alone', () => {
    const base = buildTimeline(plan({}, 30), route2);
    const slow = buildTimeline(plan({ speedFactor: 0.8 }, 30), route2);
    expect(slow.driveDurationS).toBeCloseTo(base.driveDurationS / 0.8, 6);
    expect(slow.stopDurationS).toBe(base.stopDurationS);
    expect(slow.arriveUtcMs - slow.departUtcMs).toBeCloseTo((base.driveDurationS / 0.8 + 1800) * 1000, 3);
    expect(slow.stops[0].arriveUtcMs - DEPART).toBeCloseTo((leg1.durationS / 0.8) * 1000, 3);
    // Per-vertex, not just the total: check a mid-leg vertex.
    expect(slow.path.tMs[50] - DEPART).toBeCloseTo((base.path.tMs[50] - DEPART) / 0.8, 3);
    // Sample locations do not depend on pace.
    expect(slow.samples.map((s) => [s.lat, s.lng])).toEqual(base.samples.map((s) => [s.lat, s.lng]));
  });

  it('samples are distance-based: start, end, every waypoint, default 25 km spacing', () => {
    const tl = buildTimeline(plan({}, 20), route2);
    const dists = tl.samples.map((s) => s.distM);
    expect(dists[0]).toBe(0);
    expect(dists[dists.length - 1]).toBeCloseTo(500_000, 3);
    expect(dists.some((d) => Math.abs(d - 300_000) < 1)).toBe(true);
    expect(tl.samples.length).toBe(21); // 0, 25, ..., 500 km; the waypoint coincides with 300 km
    tl.samples.forEach((s, i) => {
      expect(s.index).toBe(i);
      if (i > 0) {
        expect(s.distM).toBeGreaterThan(dists[i - 1]);
        expect(s.distM - dists[i - 1]).toBeLessThanOrEqual(25_000 + 1e-6);
        expect(s.etaUtcMs).toBeGreaterThan(tl.samples[i - 1].etaUtcMs);
      }
      expect(s.etaUtcMs).toBeCloseTo(timeAtDist(tl, s.distM), 6);
      expect(s.legIndex).toBe(s.distM <= 300_000 + 1 ? 0 : 1);
    });

    const wide = buildTimeline(plan(), route2, { sampleSpacingM: 100_000 });
    expect(wide.samples.map((s) => Math.round(s.distM / 1000))).toEqual([0, 100, 200, 300, 400, 500]);

    // A waypoint that is off the grid gets its own sample; a grid point right next to an anchor is dropped.
    const odd = buildTimeline(plan(), makeRoute([makeLeg(40, 310), makeLeg(42.7879, 190)]), {
      sampleSpacingM: 100_000,
    });
    expect(odd.samples.map((s) => Math.round(s.distM / 1000))).toEqual([0, 100, 200, 310, 400, 500]);
  });

  it('shifting departure by 1 h keeps every sample location and shifts every ETA by exactly 1 h', () => {
    const a = buildTimeline(plan({ speedFactor: 0.9 }, 30), route2);
    const b = buildTimeline(plan({ speedFactor: 0.9, departureUtcMs: DEPART + HOUR_MS }, 30), route2);
    expect(b.samples.length).toBe(a.samples.length);
    b.samples.forEach((s, i) => {
      expect(s.lat).toBe(a.samples[i].lat);
      expect(s.lng).toBe(a.samples[i].lng);
      expect(s.distM).toBe(a.samples[i].distM);
      expect(s.legIndex).toBe(a.samples[i].legIndex);
      expect(s.etaUtcMs - a.samples[i].etaUtcMs).toBeCloseTo(HOUR_MS, 3);
    });
    expect(b.arriveUtcMs - a.arriveUtcMs).toBeCloseTo(HOUR_MS, 3);
    expect(b.stops[0].arriveUtcMs - a.stops[0].arriveUtcMs).toBeCloseTo(HOUR_MS, 3);
  });

  it('a 10 PM Pacific departure crosses midnight into Saturday local time', () => {
    const tl = buildTimeline(plan({ waypoints: [] }), route1);
    expect(new Date(DEPART).toISOString()).toBe('2026-11-14T06:00:00.000Z');
    expect(fmtLocal(tl.departUtcMs)).toMatch(/^Fri,? 10:00 PM PST$/);

    // 500 km at 20 then 30 m/s = 12500 s + 8333.3 s = 5 h 47 m 13 s.
    expect(tl.driveDurationS).toBeCloseTo(250_000 / 20 + 250_000 / 30, 3);
    expect(fmtLocal(tl.arriveUtcMs)).toMatch(/^Sat,? 3:47 AM PST$/);

    // First half is 20 m/s = 72 km/h, so the 144 km mark is exactly midnight local.
    const midnight = wallTimeToUtcMs('2026-11-14T00:00');
    expect(timeAtDist(tl, 144_000)).toBeCloseTo(midnight, 3);
    const before = tl.samples.filter((s) => s.etaUtcMs < midnight);
    const after = tl.samples.filter((s) => s.etaUtcMs >= midnight);
    expect(before.length).toBe(6); // 0..125 km
    expect(fmtLocal(before[before.length - 1].etaUtcMs)).toMatch(/^Fri,? 11:\d\d PM PST$/);
    expect(fmtLocal(after[0].etaUtcMs)).toMatch(/^Sat,? 12:\d\d AM PST$/);

    // An 11 PM departure moves the midnight crossing 72 km earlier along the road.
    const later = buildTimeline(plan({ waypoints: [], departureUtcMs: DEPART + HOUR_MS }), route1);
    expect(timeAtDist(later, 72_000)).toBeCloseTo(midnight, 3);
    expect(vehicleAt(later, midnight).distM).toBeCloseTo(72_000, 3);
  });

  it('tolerates a plan/route mismatch and a bad speedFactor', () => {
    const tl = buildTimeline(plan({ waypoints: [], speedFactor: 0 }), route2);
    expect(tl.stops).toEqual([]);
    expect(tl.driveDurationS).toBeCloseTo(route2.durationS, 6);
  });
});

describe('timeAtDist', () => {
  it('interpolates, clamps, and returns arrival time at a stop', () => {
    const tl = buildTimeline(plan({}, 60), route2);
    expect(timeAtDist(tl, -5)).toBe(DEPART);
    expect(timeAtDist(tl, 0)).toBe(DEPART);
    expect(timeAtDist(tl, 1e9)).toBe(tl.arriveUtcMs);
    expect(timeAtDist(tl, 300_000)).toBeCloseTo(tl.stops[0].arriveUtcMs, 3);
    expect(timeAtDist(tl, 300_001)).toBeGreaterThan(tl.stops[0].departUtcMs);
    // 36 km at 20 m/s = 30 min (falls between vertices: segments are 1.5 km).
    expect(timeAtDist(tl, 36_700)).toBeCloseTo(DEPART + (36_700 / 20) * 1000, 3);
  });
});

describe('vehicleAt', () => {
  const tl = buildTimeline(plan({ speedFactor: 0.9 }, 30), route2);
  const stop = tl.stops[0];

  it('clamps before departure and after arrival', () => {
    const before = vehicleAt(tl, DEPART - 5 * HOUR_MS);
    expect(before.phase).toBe('before');
    expect(before.distM).toBe(0);
    expect(before.remainingDistM).toBeCloseTo(500_000, 3);
    expect(before.lat).toBeCloseTo(40, 6);
    expect(before.speedKph).toBe(0);
    expect(before.sampleCursor).toBe(0);
    expect(before.bearingDeg).toBeCloseTo(0, 3);
    expect(before.stoppedAt).toBeNull();

    const after = vehicleAt(tl, tl.arriveUtcMs + HOUR_MS);
    expect(after.phase).toBe('arrived');
    expect(after.distM).toBeCloseTo(500_000, 3);
    expect(after.remainingDistM).toBe(0);
    expect(after.speedKph).toBe(0);
    expect(after.sampleCursor).toBe(tl.samples.length - 1);
    expect(after.bearingDeg).toBeCloseTo(0, 3);
    expect(vehicleAt(tl, tl.arriveUtcMs).phase).toBe('arrived');
  });

  it('drives, stops, and drives again with the right phases and speeds', () => {
    expect(vehicleAt(tl, DEPART).phase).toBe('driving');

    const early = vehicleAt(tl, DEPART + 10 * 60_000);
    expect(early.phase).toBe('driving');
    expect(early.speedKph).toBeCloseTo(72 * 0.9, 3); // 20 m/s scaled by speedFactor
    expect(early.distM).toBeCloseTo(600 * 20 * 0.9, 3);
    expect(early.remainingDistM).toBeCloseTo(500_000 - early.distM, 6);
    expect(early.bearingDeg).toBeCloseTo(0, 3);
    expect(early.lat).toBeCloseTo(40 + early.distM / 111_195, 5);

    const dwell = vehicleAt(tl, stop.arriveUtcMs + 10 * 60_000);
    expect(dwell.phase).toBe('stopped');
    expect(dwell.stoppedAt?.waypointId).toBe('wp1');
    expect(dwell.speedKph).toBe(0);
    expect(dwell.distM).toBeCloseTo(300_000, 3);
    expect(dwell.bearingDeg).toBeCloseTo(0, 3);
    expect(dwell.sampleCursor).toBe(12); // the 300 km sample
    expect(vehicleAt(tl, stop.arriveUtcMs).phase).toBe('stopped');
    expect(vehicleAt(tl, stop.arriveUtcMs - 1).phase).toBe('driving');
    expect(vehicleAt(tl, stop.departUtcMs).phase).toBe('driving');

    const late = vehicleAt(tl, tl.arriveUtcMs - 10 * 60_000);
    expect(late.phase).toBe('driving');
    expect(late.speedKph).toBeCloseTo(108 * 0.9, 3);
  });

  it('distance is monotonic over the whole trip and sampleCursor tracks distance', () => {
    let prevDist = -1;
    let prevCursor = -1;
    const startMs = DEPART - 10 * 60_000;
    const endMs = tl.arriveUtcMs + 10 * 60_000;
    for (let t = startMs; t <= endMs; t += 37_000) {
      const v = vehicleAt(tl, t);
      expect(v.distM).toBeGreaterThanOrEqual(prevDist);
      expect(v.sampleCursor).toBeGreaterThanOrEqual(prevCursor);
      expect(v.distM + v.remainingDistM).toBeCloseTo(500_000, 3);
      const lo = tl.samples[Math.floor(v.sampleCursor)];
      const hi = tl.samples[Math.ceil(v.sampleCursor)];
      expect(v.distM).toBeGreaterThanOrEqual(lo.distM - 1e-6);
      expect(v.distM).toBeLessThanOrEqual(hi.distM + 1e-6);
      prevDist = v.distM;
      prevCursor = v.sampleCursor;
    }
    expect(prevDist).toBeCloseTo(500_000, 3);
    // Halfway between two samples -> cursor x.5
    const mid = vehicleAt(tl, timeAtDist(tl, 37_500));
    expect(mid.sampleCursor).toBeCloseTo(1.5, 6);
  });

  it('agrees with timeAtDist', () => {
    for (const d of [1, 12_345, 149_999, 299_000, 301_000, 499_999]) {
      expect(vehicleAt(tl, timeAtDist(tl, d)).distM).toBeCloseTo(d, 3);
    }
  });
});

describe('nearestSampleIndex', () => {
  it('finds the closest sample', () => {
    const tl = buildTimeline(plan(), route2);
    expect(nearestSampleIndex(tl, 40, -122)).toBe(0);
    expect(nearestSampleIndex(tl, 60, -122)).toBe(tl.samples.length - 1);
    const s = tl.samples[7];
    expect(nearestSampleIndex(tl, s.lat + 0.01, s.lng - 0.3)).toBe(7);
  });
});

describe('driving days', () => {
  const wall = (ms: number) => utcMsToWallTime(ms, 'America/Los_Angeles');
  /** No stretch of the path is driven in the dark (checked at both ends of every moving segment). */
  const drivesOnlyInLight = (tl: ReturnType<typeof buildTimeline>) => {
    const { coords, distM, tMs } = tl.path;
    for (let i = 1; i < coords.length; i++) {
      if (distM[i] === distM[i - 1]) continue;
      // A second of slack either side: the dusk split lands on the dark side by under a second.
      expect(isDark(tMs[i - 1] + 1000, coords[i - 1][1], coords[i - 1][0])).toBe(false);
      expect(isDark(tMs[i] - 1000, coords[i][1], coords[i][0])).toBe(false);
    }
  };

  it('leaves a plain plan alone', () => {
    const a = buildTimeline(plan({}, 30), route2);
    const b = buildTimeline(plan({ days: { daylightOnly: false, maxDriveHours: null, startMinutes: 480 } }, 30), route2);
    expect(hasDrivingDays(plan())).toBe(false);
    expect(b.path).toEqual(a.path);
    expect(b.stops).toEqual(a.stops);
  });

  it('daylight only: a departure in the dark waits at the start for first light', () => {
    const tl = buildTimeline(plan({ waypoints: [], days: { daylightOnly: true, maxDriveHours: null, startMinutes: 480 } }), route1);
    expect(tl.stops).toHaveLength(1);
    const wait = tl.stops[0];
    expect(wait.distM).toBe(0);
    expect(wait.label).toBe('A');
    expect(wait.overnight).toEqual({ night: 1, reason: 'dark' });
    expect(wait.arriveUtcMs).toBe(DEPART);
    // Civil dawn at 40 N in mid-November is a little before 6:30 AM PST. First light, not the 8 AM day start.
    expect(wall(wait.departUtcMs)).toMatch(/^2026-11-14T06:[0-3]\d$/);
    expect(isDark(wait.departUtcMs, 40, -122)).toBe(false);
    expect(isDark(wait.departUtcMs - 60_000, 40, -122)).toBe(true);
    expect(tl.driveDurationS).toBeCloseTo(route1.durationS, 6);
    expect(tl.arriveUtcMs).toBeCloseTo(wait.departUtcMs + route1.durationS * 1000, 3);
    // The start sample is passed when the vehicle leaves, so its forecast is for first light.
    expect(tl.samples[0].etaUtcMs).toBe(wait.departUtcMs);
    drivesOnlyInLight(tl);
  });

  it('daylight only: parks at dusk on the road and goes on the next morning', () => {
    const depart = wallTimeToUtcMs('2026-11-14T14:00');
    const base = buildTimeline(plan({ waypoints: [], departureUtcMs: depart }), route1);
    const tl = buildTimeline(
      plan({ waypoints: [], departureUtcMs: depart, days: { daylightOnly: true, maxDriveHours: null, startMinutes: 480 } }),
      route1,
    );
    expect(tl.stops).toHaveLength(1);
    const night = tl.stops[0];
    expect(night.overnight).toEqual({ night: 1, reason: 'dark' });
    expect(night.label).toBe('Night 1');
    expect(night.waypointId).toBe('night-1');
    expect(night.distM).toBeGreaterThan(0);
    expect(night.distM).toBeLessThan(500_000);
    expect(wall(night.arriveUtcMs)).toMatch(/^2026-11-14T17:/); // civil dusk, about 5:15 PM
    expect(wall(night.departUtcMs)).toBe('2026-11-15T08:00'); // later days start at 8 AM
    expect(tl.driveDurationS).toBeCloseTo(base.driveDurationS, 6);
    expect(tl.stopDurationS * 1000).toBeCloseTo(night.departUtcMs - night.arriveUtcMs, 3);
    drivesOnlyInLight(tl);

    // Mid-segment split: a vertex was added where it got dark, so distances stay monotonic and samples do not move.
    expect(tl.samples.map((s) => [s.lat, s.lng, s.distM])).toEqual(base.samples.map((s) => [s.lat, s.lng, s.distM]));
    for (let i = 1; i < tl.path.tMs.length; i++) {
      expect(tl.path.tMs[i]).toBeGreaterThanOrEqual(tl.path.tMs[i - 1]);
      expect(tl.path.distM[i]).toBeGreaterThanOrEqual(tl.path.distM[i - 1]);
    }
    // Samples past the night are reached the next day.
    const after = tl.samples.filter((s) => s.distM > night.distM);
    expect(after.length).toBeGreaterThan(0);
    for (const s of after) expect(s.etaUtcMs).toBeGreaterThan(night.departUtcMs);

    const v = vehicleAt(tl, night.arriveUtcMs + 5 * HOUR_MS);
    expect(v.phase).toBe('stopped');
    expect(v.stoppedAt?.overnight?.reason).toBe('dark');
  });

  it('a daily driving limit ends the day after that many hours behind the wheel', () => {
    const depart = wallTimeToUtcMs('2026-11-14T08:00');
    const tl = buildTimeline(
      plan({ departureUtcMs: depart, days: { daylightOnly: false, maxDriveHours: 2, startMinutes: 7 * 60 + 30 } }, 60),
      route2,
    );
    // Leg 1 is about 3.5 hours and B is 1.5 hours past the limit, too far to reach: the night is on the road.
    const night = tl.stops.find((s) => s.overnight);
    expect(night?.overnight).toEqual({ night: 1, reason: 'hours' });
    expect(night!.label).toBe('Night 1');
    expect(night!.arriveUtcMs - depart).toBeCloseTo(2 * HOUR_MS, -3);
    expect(night!.distM).toBeLessThan(300_000);
    expect(wall(night!.departUtcMs)).toBe('2026-11-15T07:30');
    // Day 2 reaches B after 1.5 hours; the limit falls half an hour later, so the day ends at B.
    const b = tl.stops.find((s) => s.waypointId === 'wp1');
    expect(b!.arriveUtcMs).toBeGreaterThan(night!.departUtcMs);
    expect(b!.overnight).toEqual({ night: 2, reason: 'hours' });
    expect(tl.driveDurationS).toBeCloseTo(route2.durationS, 6);
  });

  it('a waypoint within half an hour past the limit is where the day ends', () => {
    const depart = wallTimeToUtcMs('2026-11-14T08:00');
    const tl = buildTimeline(
      plan({ departureUtcMs: depart, days: { daylightOnly: false, maxDriveHours: 3, startMinutes: 7 * 60 + 30 } }, 60),
      route2,
    );
    // B is 28 minutes past the 3-hour limit: drive on, and B's one-hour stop becomes the night.
    expect(tl.stops).toHaveLength(1);
    const b = tl.stops[0];
    expect(b.waypointId).toBe('wp1');
    expect(b.overnight).toEqual({ night: 1, reason: 'hours' });
    expect(b.arriveUtcMs - depart).toBeCloseTo(leg1.durationS * 1000, -3);
    expect(wall(b.departUtcMs)).toBe('2026-11-15T07:30');
  });

  it('several days: one night per limit, numbered in order', () => {
    const depart = wallTimeToUtcMs('2026-11-14T08:00');
    const tl = buildTimeline(plan({ waypoints: [], departureUtcMs: depart, days: { daylightOnly: false, maxDriveHours: 2, startMinutes: 480 } }), route1);
    const nights = tl.stops.filter((s) => s.overnight);
    expect(nights.map((s) => s.overnight!.night)).toEqual([1, 2]);
    expect(nights.map((s) => wall(s.departUtcMs))).toEqual(['2026-11-15T08:00', '2026-11-16T08:00']);
  });

  it('a waypoint marked overnight stays until the next day starts', () => {
    const depart = wallTimeToUtcMs('2026-11-14T12:00');
    const p = plan({ departureUtcMs: depart, days: { daylightOnly: false, maxDriveHours: null, startMinutes: 9 * 60 } }, 30);
    p.waypoints = [{ ...p.waypoints[0], overnight: true }];
    expect(hasDrivingDays(p)).toBe(true);
    const tl = buildTimeline(p, route2);
    expect(tl.stops).toHaveLength(1);
    const s = tl.stops[0];
    expect(s.waypointId).toBe('wp1');
    expect(s.label).toBe('B');
    expect(s.overnight).toEqual({ night: 1, reason: 'planned' });
    expect(wall(s.departUtcMs)).toBe('2026-11-15T09:00');
  });

  it('an overnight waypoint without driving-day settings starts the next day at 8 AM', () => {
    const p = plan({ departureUtcMs: wallTimeToUtcMs('2026-11-14T12:00') });
    p.waypoints = [{ ...p.waypoints[0], overnight: true }];
    const tl = buildTimeline(p, route2);
    expect(wall(tl.stops[0].departUtcMs)).toBe('2026-11-15T08:00');
  });

  it('daylight only: a stop that runs into the dark becomes the night there', () => {
    // Arrive at B (3.5 h) around 4 PM and stop 90 minutes: dusk (about 5:15) falls during the stop.
    const depart = wallTimeToUtcMs('2026-11-14T12:30');
    const tl = buildTimeline(plan({ departureUtcMs: depart, days: { daylightOnly: true, maxDriveHours: null, startMinutes: null } }, 90), route2);
    expect(tl.stops).toHaveLength(1);
    const s = tl.stops[0];
    expect(s.waypointId).toBe('wp1');
    expect(s.overnight).toEqual({ night: 1, reason: 'dark' });
    expect(wall(s.departUtcMs)).toMatch(/^2026-11-15T06:/); // first light
    drivesOnlyInLight(tl);
  });
});

describe('ending the day in a town', () => {
  const wall = (ms: number) => utcMsToWallTime(ms, 'America/Los_Angeles');
  const DAYLIGHT = { daylightOnly: true, maxDriveHours: null, startMinutes: 480 };
  const depart = wallTimeToUtcMs('2026-11-14T14:00');
  const p = plan({ waypoints: [], departureUtcMs: depart, days: DAYLIGHT });
  // Where the day ends with no towns known: on the road at dusk, about 234 km in (still in the 72 km/h half).
  const bare = buildTimeline(p, route1);
  const D = bare.stops[0].distM;
  const dusk = bare.stops[0].arriveUtcMs;
  const town = (name: string, distM: number, population = 5000): RouteTown => ({
    name,
    population,
    lat: 40 + distM / 111_195,
    lng: -122,
    distM,
    offRouteM: 500,
  });
  const night = (towns: RouteTown[]) => buildTimeline(p, route1, { towns }).stops[0];

  it('stops at a town just before dark rather than one well after', () => {
    // 20 min back versus about 27 min on in the dark (counted double).
    const s = night([town('Behind', D - 24_000), town('Ahead', D + 40_000)]);
    expect(s.label).toBe('Behind');
    expect(s.distM).toBe(D - 24_000);
    expect(s.overnight).toEqual({ night: 1, reason: 'dark' });
    expect(dusk - s.arriveUtcMs).toBeCloseTo(20 * 60_000, -4);
    expect(wall(s.departUtcMs)).toBe('2026-11-15T08:00');
  });

  it('drives on after dark to a town when the last one is far back', () => {
    const tl = buildTimeline(p, route1, { towns: [town('Far back', D - 180_000), town('Ahead', D + 40_000)] });
    const s = tl.stops[0];
    expect(s.label).toBe('Ahead');
    expect(s.distM).toBe(D + 40_000);
    const after = s.arriveUtcMs - dusk;
    expect(after).toBeGreaterThan(20 * 60_000);
    expect(after).toBeLessThan(60 * 60_000);
    // Samples are still where they were.
    expect(tl.samples.map((x) => x.distM)).toEqual(bare.samples.map((x) => x.distM));
  });

  it('cuts the day short when no town is reachable within an hour after dark', () => {
    const s = night([town('Behind', D - 60_000), town('Too far', D + 150_000)]);
    expect(s.label).toBe('Behind');
    expect(dusk - s.arriveUtcMs).toBeCloseTo(50 * 60_000, -4);
  });

  it('parks on the road when no town is within reach either way', () => {
    const s = night([town('Morning', 20_000), town('Too far', D + 150_000)]);
    expect(s.label).toBe('Night 1');
    expect(s.distM).toBe(D);
  });

  it('prefers a town to a hamlet a little closer', () => {
    const s = night([town('Hamlet', D - 12_000, 600), town('Town', D - 30_000)]);
    expect(s.label).toBe('Town');
  });

  it('arrives instead of stopping when the destination is within an hour after dark', () => {
    // Leaving at noon, dusk falls about 35 minutes before the 5.8-hour drive ends.
    const noon = buildTimeline({ ...p, departureUtcMs: wallTimeToUtcMs('2026-11-14T12:00') }, route1);
    expect(noon.stops).toEqual([]);
    expect(noon.arriveUtcMs - wallTimeToUtcMs('2026-11-14T12:00')).toBeCloseTo(route1.durationS * 1000, 3);
  });

  it('numbers later nights after a town night correctly', () => {
    const p2 = { ...p, days: { daylightOnly: true, maxDriveHours: 2, startMinutes: 480 } };
    const tl = buildTimeline(p2, route1, { towns: [town('T1', 120_000), town('T2', 260_000), town('T3', 400_000)] });
    const nights = tl.stops.filter((x) => x.overnight);
    expect(nights.map((x) => x.overnight!.night)).toEqual(nights.map((_, i) => i + 1));
    expect(nights.every((x) => ['T1', 'T2', 'T3'].includes(x.label) || /^Night \d$/.test(x.label))).toBe(true);
    for (let i = 1; i < tl.path.tMs.length; i++) expect(tl.path.tMs[i]).toBeGreaterThanOrEqual(tl.path.tMs[i - 1]);
  });
});

describe('presets', () => {
  it('nextFridayAt picks the upcoming Friday in Pacific time', () => {
    const friEvening = wallTimeToUtcMs('2026-11-13T22:00');
    // Wednesday -> this Friday.
    expect(nextFridayAt(22, wallTimeToUtcMs('2026-11-11T09:00'))).toBe(friEvening);
    // Friday morning -> today.
    expect(nextFridayAt(22, wallTimeToUtcMs('2026-11-13T08:00'))).toBe(friEvening);
    expect(nextFridayAt(23, wallTimeToUtcMs('2026-11-13T22:30'))).toBe(friEvening + HOUR_MS);
    // Friday after the time has passed -> next week.
    expect(nextFridayAt(22, wallTimeToUtcMs('2026-11-13T22:30'))).toBe(wallTimeToUtcMs('2026-11-20T22:00'));
    // Saturday 05:00 UTC is still Friday 9 PM Pacific.
    expect(nextFridayAt(22, Date.UTC(2026, 10, 14, 5, 0))).toBe(friEvening);
    // Across the spring-forward weekend the wall-clock hour is preserved (PDT = UTC-7).
    expect(new Date(nextFridayAt(22, wallTimeToUtcMs('2026-03-09T12:00'))).toISOString()).toBe(
      '2026-03-14T05:00:00.000Z',
    );
  });

  it('defaultPlan is San Diego to Portland, Friday 10 PM Pacific, RV pace', () => {
    const p = defaultPlan(wallTimeToUtcMs('2026-11-11T09:00'));
    expect(p.origin.label).toMatch(/San Diego/);
    expect(p.destination.label).toMatch(/Portland/);
    expect(p.waypoints).toEqual([]);
    expect(p.speedFactor).toBe(0.9);
    expect(fmtLocal(p.departureUtcMs)).toMatch(/^Fri,? 10:00 PM PST$/);
  });
});
