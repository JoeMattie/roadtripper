/** Preset places and the default acceptance-test plan (San Diego to Portland, Friday 10 PM Pacific). */
import type { Place, TripPlan } from '../types';
import { DEFAULT_TZ, utcMsToWallTime, wallTimeToUtcMs } from './format';

const PACIFIC = 'America/Los_Angeles';

export const PLACES = {
  sanDiego: { label: 'San Diego, California, US', lat: 32.7157, lng: -117.1611, timezone: PACIFIC },
  sacramento: { label: 'Sacramento, California, US', lat: 38.5816, lng: -121.4944, timezone: PACIFIC },
  redding: { label: 'Redding, California, US', lat: 40.5865, lng: -122.3917, timezone: PACIFIC },
  weed: { label: 'Weed, California, US', lat: 41.4226, lng: -122.3861, timezone: PACIFIC },
  medford: { label: 'Medford, Oregon, US', lat: 42.3265, lng: -122.8756, timezone: PACIFIC },
  portland: { label: 'Portland, Oregon, US', lat: 45.5152, lng: -122.6784, timezone: PACIFIC },
} satisfies Record<string, Place>;

const DAY_MS = 86_400_000;
const FRIDAY = 5;

/**
 * UTC ms of the upcoming Friday at `hourLocal` Pacific wall-clock time (fractional hours allowed,
 * e.g. 22.5 = 10:30 PM). Returns today if it is Friday in Pacific time and that time is still ahead.
 */
export function nextFridayAt(hourLocal: number, nowMs: number = Date.now()): number {
  const p = (n: number) => String(n).padStart(2, '0');
  const totalMin = Math.min(24 * 60 - 1, Math.max(0, Math.round(hourLocal * 60)));
  const hhmm = `${p(Math.floor(totalMin / 60))}:${p(totalMin % 60)}`;

  // Work on the Pacific calendar date, treated as a UTC date so day arithmetic ignores DST.
  const [y, m, d] = utcMsToWallTime(nowMs, DEFAULT_TZ).slice(0, 10).split('-').map(Number);
  const todayAsUtc = Date.UTC(y, m - 1, d);
  const daysAhead = (FRIDAY - new Date(todayAsUtc).getUTCDay() + 7) % 7;

  const at = (dayOffset: number): number => {
    const day = new Date(todayAsUtc + dayOffset * DAY_MS);
    const date = `${day.getUTCFullYear()}-${p(day.getUTCMonth() + 1)}-${p(day.getUTCDate())}`;
    return wallTimeToUtcMs(`${date}T${hhmm}`, DEFAULT_TZ);
  };

  const candidate = at(daysAhead);
  return candidate > nowMs ? candidate : at(daysAhead + 7);
}

/** San Diego to Portland, no waypoints, next Friday 10 PM Pacific, RV pace (10% slower than the provider ETA). */
export function defaultPlan(nowMs: number = Date.now()): TripPlan {
  return {
    origin: PLACES.sanDiego,
    destination: PLACES.portland,
    waypoints: [],
    departureUtcMs: nextFridayAt(22, nowMs),
    speedFactor: 0.9,
  };
}
