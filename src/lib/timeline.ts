/**
 * Trip timeline engine. Pure: no network, no clocks.
 *
 * Turns a provider route (drive seconds per vertex, per leg) plus a plan (departure, speedFactor,
 * stops) into one polyline with an absolute UTC time at every vertex, and a set of DISTANCE-based
 * samples whose locations depend only on the route geometry and waypoints, never on departure time,
 * speedFactor, or stop durations. The weather cache relies on that stability.
 */
import type {
  DrivingDays,
  LngLat,
  Place,
  RouteResult,
  RouteTown,
  RouteSample,
  StopEvent,
  TripPlan,
  TripTimeline,
  VehicleState,
} from '../types';
import { DEFAULT_TZ, utcMsToWallTime, wallTimeToUtcMs } from './format';
import { DARK_SUN_ALTITUDE_DEG, lightAtOrAfter, sunAltitudeDeg } from './sun';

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

const HOUR_MS = 3_600_000;
/** Shortest night after a driving-limit stop or a planned overnight: the next day starts at least this long after. */
const MIN_NIGHT_MS = 6 * HOUR_MS;
/**
 * Fastest the sun's altitude can change, degrees per minute, as seen from a moving vehicle: 0.25 for
 * the earth's rotation plus a margin for the vehicle's own travel. Lets the daylight check skip vertices.
 */
const SUN_RATE_DEG_PER_MIN = 0.3;
/** Upper bound on overnight stops, so a schedule that can never be met cannot loop forever. */
const MAX_NIGHTS = 60;

/** The driving-day rules for a plan, or null when it drives straight through. */
interface DayRules {
  daylightOnly: boolean;
  maxDriveMs: number;
  startMinutes: number | null;
}

/** Start time for later days when the plan has overnight stops but no driving-day settings. */
export const DEFAULT_DAY_START_MINUTES = 8 * 60;

/** Driving-day settings that change nothing: day and night, no limit, later days at 8 AM. */
export const NO_DRIVING_DAYS: DrivingDays = { daylightOnly: false, maxDriveHours: null, startMinutes: DEFAULT_DAY_START_MINUTES };

/** The plan with daylight-only driving switched on or off. */
export function withDaylightOnly(plan: TripPlan, daylightOnly: boolean): TripPlan {
  if (!!plan.days?.daylightOnly === daylightOnly) return plan;
  return { ...plan, days: { ...(plan.days ?? NO_DRIVING_DAYS), daylightOnly } };
}

function dayRules(plan: TripPlan): DayRules | null {
  const d = plan.days;
  const maxH = d?.maxDriveHours;
  const maxDriveMs = maxH != null && Number.isFinite(maxH) && maxH > 0 ? maxH * HOUR_MS : Infinity;
  const daylightOnly = !!d?.daylightOnly;
  const planned = plan.waypoints.some((w) => w.overnight);
  if (!daylightOnly && maxDriveMs === Infinity && !planned) return null;
  const sm = d ? d.startMinutes : DEFAULT_DAY_START_MINUTES;
  const startMinutes = sm != null && Number.isFinite(sm) ? Math.min(24 * 60 - 1, Math.max(0, Math.round(sm))) : null;
  return { daylightOnly, maxDriveMs, startMinutes };
}

/** True when the plan has driving days (daylight only, a daily limit, or a planned overnight). */
export function hasDrivingDays(plan: TripPlan): boolean {
  return dayRules(plan) !== null;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * When the next driving day starts, no earlier than `earliestMs`: the day's start time in `tz` (or
 * first light), moved on to first light if it is still dark then and the plan drives in daylight only.
 * Null if none of the next few days works (a start time after dusk, or polar night).
 */
function nextDayStart(rules: DayRules, earliestMs: number, lat: number, lng: number, tz: string): number | null {
  const [y, m, d] = utcMsToWallTime(earliestMs, tz).slice(0, 10).split('-').map(Number);
  for (let k = 0; k < 4; k++) {
    const day = new Date(Date.UTC(y, m - 1, d + k));
    const date = `${day.getUTCFullYear()}-${pad2(day.getUTCMonth() + 1)}-${pad2(day.getUTCDate())}`;
    let start: number | null;
    if (rules.startMinutes == null) {
      start = lightAtOrAfter(wallTimeToUtcMs(`${date}T00:00`, tz), lat, lng, 86_400_000);
    } else {
      const hm = `${pad2(Math.floor(rules.startMinutes / 60))}:${pad2(rules.startMinutes % 60)}`;
      start = wallTimeToUtcMs(`${date}T${hm}`, tz);
      if (rules.daylightOnly) start = lightAtOrAfter(start, lat, lng, 86_400_000);
    }
    if (start != null && start >= earliestMs) return start;
  }
  return null;
}

/** Where a day must end, decided by `chooseNightStop` and replayed on the next pass. */
interface NightPick {
  distM: number;
  label: string;
  reason: 'dark' | 'hours';
  /** The destination is close enough: drive on and arrive instead of stopping. */
  arrive?: boolean;
}

/** Thrown inside a pass when a night should fall at a town already passed: the pass is re-run with it. */
class Replan {
  readonly night: number;
  readonly pick: NightPick;
  constructor(night: number, pick: NightPick) {
    this.night = night;
    this.pick = pick;
  }
}

/** How far a day may run on, or be cut back, to end in a town. */
export const NIGHT_STOP = {
  /** Driving after dark to reach a town, at most. Twice as costly as stopping early when choosing. */
  darkOverrunMs: HOUR_MS,
  /** Driving past the day's hour limit to reach a town, at most. */
  hoursOverrunMs: 30 * 60_000,
  /** Stopping this much before dark (or the limit), at most, to end in a town. */
  darkCutbackMs: 3 * HOUR_MS,
  hoursCutbackMs: 2 * HOUR_MS,
  /** A place this small counts as `smallTownPenaltyMs` worse: fewer places to stay. */
  smallTownPopulation: 1000,
  smallTownPenaltyMs: 20 * 60_000,
} as const;

export function buildTimeline(
  plan: TripPlan,
  route: RouteResult,
  opts: { sampleSpacingM?: number; towns?: RouteTown[] } = {},
): TripTimeline {
  const spacingM = Math.max(500, opts.sampleSpacingM ?? 25_000);
  const speedFactor = Number.isFinite(plan.speedFactor) && plan.speedFactor > 0 ? plan.speedFactor : 1;
  const rules = dayRules(plan);
  const legs = route.legs.filter((l) => l.coords.length > 0);

  // Whole-trip drive time by distance (no stops), for timing a town ahead of where the day would end.
  const gDist: number[] = [];
  const gTime: number[] = [];
  /** Trip distance of each plan point after the origin: waypoints, then the destination. */
  const planDistM: number[] = [];
  {
    let dOff = 0;
    let tOff = 0;
    for (const leg of legs) {
      for (let k = 0; k < leg.coords.length; k++) {
        gDist.push(dOff + leg.cumDistM[k]);
        gTime.push(tOff + (leg.cumTimeS[k] * 1000) / speedFactor);
      }
      dOff += leg.cumDistM[leg.coords.length - 1];
      tOff += (leg.cumTimeS[leg.coords.length - 1] * 1000) / speedFactor;
      planDistM.push(dOff);
    }
  }
  const driveTimeAt = (d: number) => {
    const i = lowerBound(gDist, d);
    if (i <= 0) return gTime[0] ?? 0;
    if (i >= gDist.length) return gTime[gTime.length - 1];
    const d0 = gDist[i - 1];
    const d1 = gDist[i];
    return d1 > d0 ? gTime[i - 1] + ((gTime[i] - gTime[i - 1]) * (d - d0)) / (d1 - d0) : gTime[i];
  };
  const totalM = planDistM[planDistM.length - 1] ?? 0;
  // Places a day can end: towns near the road, the waypoints, and the destination (by arriving).
  const candidates: { distM: number; label: string; small: boolean; arrive: boolean }[] = [
    ...(opts.towns ?? []).map((t) => ({
      distM: t.distM,
      label: t.name,
      small: t.population < NIGHT_STOP.smallTownPopulation,
      arrive: false,
    })),
    ...plan.waypoints.slice(0, planDistM.length - 1).map((w, i) => ({ distM: planDistM[i], label: w.place.label, small: false, arrive: false })),
    { distM: totalM, label: plan.destination.label, small: false, arrive: true },
  ];

  const forced = new Map<number, NightPick>();
  for (let pass = 0; ; pass++) {
    try {
      return finishTimeline(plan, route, spacingM, simulate(pass > MAX_NIGHTS));
    } catch (e) {
      if (!(e instanceof Replan)) throw e;
      forced.set(e.night, e.pick);
    }
  }

  function simulate(noTowns: boolean) {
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

  // Driving-day state.
  let nights = 0;
  let dayDriveMs = 0;
  /** Before this time it is certainly light where the vehicle is, so the sun need not be checked. */
  let lightUntilMs = -Infinity;
  /** Set when the schedule cannot be met (no usable next day): the rest of the trip drives straight on. */
  let scheduleBroken = false;
  /** Where today's driving started. */
  let dayStartDistM = 0;

  const points: Place[] = [plan.origin, ...plan.waypoints.map((w) => w.place), plan.destination];
  const tzOf = (p: Place | undefined) => p?.timezone || DEFAULT_TZ;

  const darkAt = (t: number, at: LngLat): boolean => {
    if (t < lightUntilMs) return false;
    const alt = sunAltitudeDeg(t, at[1], at[0]);
    if (alt >= DARK_SUN_ALTITUDE_DEG) {
      lightUntilMs = t + ((alt - DARK_SUN_ALTITUDE_DEG) / SUN_RATE_DEG_PER_MIN) * 60_000;
      return false;
    }
    return true;
  };

  /**
   * Park overnight at the last vertex until `resumeMs`. A stop already ending at this moment and place
   * (a waypoint dwell that ran into the dark) is stretched instead of adding a second stop.
   */
  const stayNight = (reason: 'dark' | 'hours' | 'planned', label: string, id: string | null, resumeMs: number) => {
    const at = coords[coords.length - 1];
    const here = distM[distM.length - 1];
    nights += 1;
    const overnight = { night: nights, reason };
    const last = stops[stops.length - 1];
    if (last && last.departUtcMs === clockMs && last.distM === here) {
      last.departUtcMs = resumeMs;
      last.overnight = overnight;
      tMs[tMs.length - 1] = resumeMs;
    } else {
      stops.push({
        waypointId: id ?? `night-${nights}`,
        label,
        lat: at[1],
        lng: at[0],
        distM: here,
        arriveUtcMs: clockMs,
        departUtcMs: resumeMs,
        overnight,
      });
      coords.push(at);
      distM.push(here);
      tMs.push(resumeMs);
    }
    stopMs += resumeMs - clockMs;
    clockMs = resumeMs;
    dayDriveMs = 0;
    lightUntilMs = -Infinity;
    dayStartDistM = here;
  };

  /**
   * The day would end here (`reason`): pick a better place to stop. A town behind costs the driving
   * time given up; one ahead costs twice the extra driving (in the dark, or past the limit), and can't
   * be past the next plan point. Arriving at the destination within the overrun beats any stop.
   */
  const chooseNightStop = (reason: 'dark' | 'hours'): NightPick | null => {
    const here = distM[distM.length - 1];
    const nowDrive = driveTimeAt(here);
    const overrun = reason === 'dark' ? NIGHT_STOP.darkOverrunMs : NIGHT_STOP.hoursOverrunMs;
    const cutback = reason === 'dark' ? NIGHT_STOP.darkCutbackMs : NIGHT_STOP.hoursCutbackMs;
    const nextPlan = planDistM.find((d) => d > here + 1) ?? totalM;
    let best: NightPick | null = null;
    let bestCost = Infinity;
    for (const c of candidates) {
      if (c.distM <= dayStartDistM + 1) continue;
      let cost: number;
      if (c.distM <= here + 1) {
        // Driving given up; stops in between don't count.
        cost = nowDrive - driveTimeAt(c.distM);
        if (cost > cutback) continue;
      } else {
        if (c.distM > nextPlan + 1) continue;
        const extra = driveTimeAt(c.distM) - nowDrive;
        if (extra > overrun) continue;
        cost = c.arrive ? -1 : 2 * extra;
      }
      if (c.small) cost += NIGHT_STOP.smallTownPenaltyMs;
      if (cost < bestCost) {
        bestCost = cost;
        best = { distM: c.distM, label: c.label, reason, arrive: c.arrive };
      }
    }
    return best;
  };

  /**
   * Before driving on from the last vertex: stop for the night if the day is over. `place` names the
   * spot when it is a plan point; `tz` is the zone for the next day's start time.
   */
  const endDayIfDue = (place: Place | null, tz: string) => {
    if (!rules || scheduleBroken || nights >= MAX_NIGHTS) return;
    const at = coords[coords.length - 1];
    const here = distM[distM.length - 1];
    const resumeFor = (reason: 'dark' | 'hours') =>
      reason === 'hours'
        ? nextDayStart(rules, clockMs + MIN_NIGHT_MS, at[1], at[0], tz)
        : nextDayStart(rules, clockMs, at[1], at[0], tz);
    // Tonight's stop is already decided: drive to it (the day's own end checks are off until then).
    const pick = forced.get(nights + 1);
    if (pick) {
      if (pick.arrive || here < pick.distM - 0.5) return;
      const resume = resumeFor(pick.reason);
      if (resume == null || resume <= clockMs) {
        scheduleBroken = true;
        return;
      }
      stayNight(pick.reason, pick.label, null, resume);
      return;
    }
    let label = place?.label ?? `Night ${nights + 1}`;
    let reason: 'dark' | 'hours' | null = null;
    let resume: number | null = null;
    if (dayDriveMs >= rules.maxDriveMs - 1000) {
      reason = 'hours';
      resume = nextDayStart(rules, clockMs + MIN_NIGHT_MS, at[1], at[0], tz);
    } else if (rules.daylightOnly && darkAt(clockMs, at)) {
      reason = 'dark';
      // Still at the start (a departure in the dark): leave at first light. Otherwise at the next day's start.
      resume = distM[distM.length - 1] === 0 ? lightAtOrAfter(clockMs, at[1], at[0]) : nextDayStart(rules, clockMs, at[1], at[0], tz);
    }
    if (!reason) return;
    // A day that ends on the road (not a departure waiting for first light): look for a town.
    if (here > 0 && !noTowns && !place) {
      const choice = chooseNightStop(reason);
      if (choice && (choice.arrive || Math.abs(choice.distM - here) > 0.5)) {
        if (choice.distM < here) throw new Replan(nights + 1, choice);
        forced.set(nights + 1, choice); // ahead: keep driving to it on this same pass
        return;
      }
      if (choice) label = choice.label;
    }
    if (resume == null || resume <= clockMs) {
      scheduleBroken = true;
      return;
    }
    stayNight(reason, label, null, resume);
  };

  legs.forEach((leg, li) => {
    const n = leg.coords.length;
    const fromTz = tzOf(points[li]);
    const toTz = tzOf(points[li + 1]);
    // The first vertex of every later leg is the waypoint we are already standing on.
    if (li === 0) {
      coords.push(leg.coords[0]);
      distM.push(distOffsetM);
      tMs.push(clockMs);
    }
    /** Leg start plus any nights spent so far on this leg: vertex k is reached at legBaseMs + cumTimeS[k] / pace. */
    let legBaseMs = clockMs;
    const timeAt = (k: number, f: number) =>
      legBaseMs + ((leg.cumTimeS[k - 1] + (leg.cumTimeS[k] - leg.cumTimeS[k - 1]) * f) * 1000) / speedFactor;
    for (let k = 1; k < n; k++) {
      const a = leg.coords[k - 1];
      const b = leg.coords[k];
      const d0 = distOffsetM + leg.cumDistM[k - 1];
      const d1 = distOffsetM + leg.cumDistM[k];
      const segMs = ((leg.cumTimeS[k] - leg.cumTimeS[k - 1]) * 1000) / speedFactor;
      const at = (f: number): LngLat => (f <= 0 ? a : f >= 1 ? b : [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
      const tz = k / n < 0.5 ? fromTz : toTz;
      /** Fraction of this segment already driven. */
      let f0 = 0;
      for (;;) {
        const onPlace = f0 === 0 && k === 1 ? points[li] : null;
        const before = clockMs;
        endDayIfDue(onPlace, tz);
        legBaseMs += clockMs - before;
        const leftMs = segMs * (1 - f0);
        let f1 = 1;
        const pick = forced.get(nights + 1);
        if (pick && !scheduleBroken) {
          // Driving to tonight's chosen stop: end the segment there if it lies inside it.
          const dAt = d0 + (d1 - d0) * f0;
          if (!pick.arrive && pick.distM > dAt + 0.5 && pick.distM < d1 - 0.5) f1 = (pick.distM - d0) / (d1 - d0);
        } else if (rules && !scheduleBroken && nights < MAX_NIGHTS && leftMs > 0) {
          if (dayDriveMs + leftMs > rules.maxDriveMs) f1 = f0 + (rules.maxDriveMs - dayDriveMs) / segMs;
          if (rules.daylightOnly && darkAt(clockMs + (f1 - f0) * segMs, at(f1))) {
            // Light at f0 (checked above), dark at f1: find where it gets dark, landing on the dark side.
            let lo = f0;
            let hi = f1;
            for (let it = 0; it < 24 && (hi - lo) * segMs > 1000; it++) {
              const mid = (lo + hi) / 2;
              const p = at(mid);
              if (sunAltitudeDeg(clockMs + (mid - f0) * segMs, p[1], p[0]) < DARK_SUN_ALTITUDE_DEG) hi = mid;
              else lo = mid;
            }
            f1 = hi;
          }
        }
        const done = f1 >= 1 - 1e-9;
        const t1 = timeAt(k, done ? 1 : f1);
        dayDriveMs += t1 - clockMs;
        clockMs = t1;
        if (done) {
          coords.push(b);
          distM.push(d1);
          tMs.push(clockMs);
          break;
        }
        // The day ends partway along this segment: add a vertex there and go round to stop.
        coords.push(at(f1));
        distM.push(d0 + (d1 - d0) * f1);
        tMs.push(clockMs);
        f0 = f1;
      }
    }

    driveMs += (leg.cumTimeS[n - 1] * 1000) / speedFactor;
    distOffsetM += leg.cumDistM[n - 1];
    legEndDistM.push(distOffsetM);

    // Leg li ends at waypoint li (the last leg ends at the destination).
    const wp = li < legs.length - 1 ? plan.waypoints[li] : undefined;
    if (wp && coords.length > 0) {
      if (wp.overnight && rules && !scheduleBroken && nights < MAX_NIGHTS) {
        const here = coords[coords.length - 1];
        const resume = nextDayStart(rules, clockMs + MIN_NIGHT_MS, here[1], here[0], toTz);
        if (resume != null && resume > clockMs) {
          stayNight('planned', wp.place.label, wp.id, resume);
          return;
        }
      }
      if (wp.stopMinutes > 0) {
        const dwellMs = wp.stopMinutes * 60_000;
        const here = coords[coords.length - 1];
        stops.push({
          waypointId: wp.id,
          label: wp.place.label,
          lat: here[1],
          lng: here[0],
          distM: distOffsetM,
          arriveUtcMs: clockMs,
          departUtcMs: clockMs + dwellMs,
        });
        clockMs += dwellMs;
        stopMs += dwellMs;
        // Dwell = duplicate vertex: same place, later time.
        coords.push(here);
        distM.push(distOffsetM);
        tMs.push(clockMs);
      }
    }
  });
  return { coords, distM, tMs, stops, legEndDistM, distOffsetM, driveMs, stopMs };
  }
}

function finishTimeline(
  plan: TripPlan,
  route: RouteResult,
  spacingM: number,
  sim: {
    coords: LngLat[];
    distM: number[];
    tMs: number[];
    stops: StopEvent[];
    legEndDistM: number[];
    distOffsetM: number;
    driveMs: number;
    stopMs: number;
  },
): TripTimeline {
  const { coords, distM, tMs, stops, legEndDistM, distOffsetM, driveMs, stopMs } = sim;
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

    // A departure that waits for first light passes the start sample when it leaves, not when it was set.
    let rollMs = tMs[0];
    for (let i = 1; i < distM.length && distM[i] === 0; i++) rollMs = tMs[i];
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
        etaUtcMs: d === 0 ? rollMs : timeAtDist(timeline, d),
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
