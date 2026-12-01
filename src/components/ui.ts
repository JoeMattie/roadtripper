/** Small shared helpers for the panel components. Display-only; no state. */
import { DEFAULT_TZ, fmtClock, fmtDay, fmtLocal } from '../lib/format';
import type { HazardLevel, RouteWeather, StopEvent, TripTimeline } from '../types';

/** "PDT" / "PST" / "GMT-7" for an instant in a zone. */
export function zoneAbbr(utcMs: number, tz: string | null | undefined): string {
  const s = fmtLocal(utcMs, tz || DEFAULT_TZ, true);
  return s.slice(s.lastIndexOf(' ') + 1);
}

/** Best-known timezone for a timeline sample index. */
export function tzAtSample(
  index: number,
  routeWeather: RouteWeather | null,
  timeline: TripTimeline | null,
): string {
  const sw = routeWeather?.samples[index];
  if (sw?.timezone) return sw.timezone;
  const fc = routeWeather?.forecasts[index];
  if (fc?.timezone) return fc.timezone;
  return timeline?.plan.origin.timezone || DEFAULT_TZ;
}

const DAY_MS = 86_400_000;

const partsCache = new Map<string, Intl.DateTimeFormat>();
/** "Nov 13" / "Nov 13, 2027" / "Fri, Nov 13" in `tz`; the year appears only when it isn't the current one. */
function yearOf(ms: number, tz: string): string {
  let f = partsCache.get(`y|${tz}`);
  if (!f) partsCache.set(`y|${tz}`, (f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric' })));
  return f.format(ms);
}
function fmtDate(utcMs: number, tz: string, weekday: boolean, now: number, forceYear = false): string {
  const withYear = forceYear || yearOf(utcMs, tz) !== yearOf(now, tz);
  const key = `d|${tz}|${weekday}|${withYear}`;
  let f = partsCache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      month: 'short',
      day: 'numeric',
      ...(weekday ? { weekday: 'short' } : {}),
      ...(withYear ? { year: 'numeric' } : {}),
    });
    partsCache.set(key, f);
  }
  return f.format(utcMs);
}

/** "Fri, Nov 13 6:59 AM": a moment with its date, for when a weekday alone would be ambiguous. */
export function fmtDated(utcMs: number, tz: string, now: number = Date.now(), forceYear = false): string {
  return `${fmtDate(utcMs, tz, true, now, forceYear)} ${fmtClock(utcMs, tz)}`;
}

/**
 * A time window, worded by its length:
 * - same day or under 24 h: "Sat 3:10 AM to 4:25 AM PST" / "Sat 9:00 PM to Sun 5:00 AM PST"
 * - 24 h to 2 days: dates and times, "Fri, Nov 13 6:59 AM to Sat, Nov 14 6:59 PM PST"
 * - longer: "long-term, Nov 13 to Feb 26, 2027" (a weekday or clock time would only mislead)
 */
export function fmtWindow(startMs: number, endMs: number, tz: string, now: number = Date.now()): string {
  const span = endMs - startMs;
  // A window that began in an earlier year gets the year on both ends. One that starts this year and runs
  // into the next reads "Nov 13 to Feb 26, 2027".
  const bothYears = yearOf(startMs, tz) !== yearOf(endMs, tz) && yearOf(startMs, tz) !== yearOf(now, tz);
  if (span > 2 * DAY_MS) return `long-term, ${fmtDate(startMs, tz, false, now, bothYears)} to ${fmtDate(endMs, tz, false, now, bothYears)}`;
  if (span >= DAY_MS) return `${fmtDated(startMs, tz, now, bothYears)} to ${fmtDated(endMs, tz, now, bothYears)} ${zoneAbbr(endMs, tz)}`;
  const sameDay = fmtDay(startMs, tz) === fmtDay(endMs, tz);
  const start = fmtLocal(startMs, tz, false);
  const end = sameDay ? fmtClock(endMs, tz) : fmtLocal(endMs, tz, false);
  return `${start} to ${end} ${zoneAbbr(endMs, tz)}`;
}

/** A window that may be open at either end. Returns '' when neither end is known. */
export function fmtRange(startMs: number | null, endMs: number | null, tz: string, now: number = Date.now()): string {
  if (startMs != null && endMs != null) return fmtWindow(startMs, endMs, tz, now);
  if (startMs != null) return `since ${fmtDated(startMs, tz, now)} ${zoneAbbr(startMs, tz)}, until further notice`;
  if (endMs != null) {
    // A bare weekday is only unambiguous within the coming week.
    const near = Math.abs(endMs - now) < 6 * DAY_MS;
    return `until ${near ? fmtLocal(endMs, tz) : `${fmtDated(endMs, tz, now)} ${zoneAbbr(endMs, tz)}`}`;
  }
  return '';
}

export const hzVar = (level: HazardLevel): string => `var(--hz-${level})`;

/** "12 min ago", "3 h ago". */
export function fmtAge(ms: number, now: number = Date.now()): string {
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 48 * 3600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

/** Signed smallest angle a-b in (-180, 180]. */
export function angleDiff(a: number, b: number): number {
  let d = (((a - b) % 360) + 360) % 360;
  if (d > 180) d -= 360;
  return d;
}

/**
 * Sun altitude in degrees (NOAA low-precision approximation, good to about a degree).
 * Used only to shade night on the timeline.
 */
export function sunAltitudeDeg(utcMs: number, lat: number, lng: number): number {
  const rad = Math.PI / 180;
  const d = utcMs / 86400000 - 10957.5; // days since J2000.0
  const g = (357.529 + 0.98560028 * d) * rad;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad;
  const e = (23.439 - 0.00000036 * d) * rad;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = (18.697374558 + 24.06570982441908 * d) % 24;
  const ha = (gmst * 15 + lng) * rad - ra;
  const phi = lat * rad;
  return Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(ha)) / rad;
}

/** "Loading NWS forecast…" when the source is known, else "Loading forecast…". */
export const loadingText = (sourceLabel?: string): string => (sourceLabel ? `Loading ${sourceLabel}…` : 'Loading forecast…');

/** What the vehicle is doing at a stop: "Stopped at Redding", "Night 2 at Weed", "Night 3 on the road, parked for the dark". */
export function stopPhrase(stop: StopEvent): string {
  const o = stop.overnight;
  if (!o) return `Stopped at ${stop.label}`;
  if (stop.distM === 0 && o.reason === 'dark') return `Waiting for daylight at ${stop.label}`;
  const onRoad = stop.label === `Night ${o.night}`;
  if (!onRoad) return `Night ${o.night} at ${stop.label}`;
  return `Night ${o.night} on the road, ${o.reason === 'hours' ? "day's driving done" : 'parked for the dark'}`;
}

/** Width each overnight stop gets on the chart and the trip scrubber, in hours of driving time. */
const NIGHT_SHOWN_MS = 3_600_000;

/**
 * Time axis for the route chart and the trip scrubber, shared so the scrubber thumb and the chart's
 * playhead line up. Driving time is linear; each overnight stop is squeezed to the width of one hour,
 * so a three-day trip is not mostly nights. `frac` maps a time to 0..1 across the trip, `time` back.
 */
export interface TripScale {
  frac: (tMs: number) => number;
  time: (f: number) => number;
  /** Overnight stops as they appear on the axis. */
  nights: { arriveUtcMs: number; departUtcMs: number }[];
  /** Length of the axis in display milliseconds (driving and short stops, plus an hour per night). */
  shownMs: number;
}

export function tripScale(timeline: TripTimeline): TripScale {
  const depart = timeline.departUtcMs;
  const arrive = timeline.arriveUtcMs;
  const nights = timeline.stops
    .filter((s) => s.overnight && s.departUtcMs - s.arriveUtcMs > NIGHT_SHOWN_MS)
    .map((s) => ({ arriveUtcMs: s.arriveUtcMs, departUtcMs: s.departUtcMs }));
  /** Display ms from departure to t. */
  const shown = (t: number) => {
    let v = t - depart;
    for (const n of nights) {
      const len = n.departUtcMs - n.arriveUtcMs;
      if (t >= n.departUtcMs) v -= len - NIGHT_SHOWN_MS;
      else if (t > n.arriveUtcMs) v -= (t - n.arriveUtcMs) * (1 - NIGHT_SHOWN_MS / len);
    }
    return v;
  };
  const shownMs = Math.max(1, shown(arrive));
  const frac = (t: number) => Math.min(1, Math.max(0, shown(Math.min(arrive, Math.max(depart, t))) / shownMs));
  const time = (f: number) => {
    let v = Math.min(1, Math.max(0, f)) * shownMs;
    let t = depart;
    for (const n of nights) {
      const before = n.arriveUtcMs - t; // driving time up to this night
      if (v <= before) return t + v;
      v -= before;
      if (v <= NIGHT_SHOWN_MS) return n.arriveUtcMs + (v / NIGHT_SHOWN_MS) * (n.departUtcMs - n.arriveUtcMs);
      v -= NIGHT_SHOWN_MS;
      t = n.departUtcMs;
    }
    return Math.min(arrive, t + v);
  };
  return { frac, time, nights, shownMs };
}
