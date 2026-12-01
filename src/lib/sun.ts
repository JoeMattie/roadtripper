/**
 * Low-precision solar position (the Astronomical Almanac's "low precision" formulae, as used by NOAA's
 * calculator). Altitude is the geometric altitude of the sun's centre, without refraction; accurate to
 * a few hundredths of a degree for 1950 to 2050, far finer than the darkness threshold needs.
 */
const DEG = Math.PI / 180;

/** Sun altitude above the horizon in degrees (negative when below). */
export function sunAltitudeDeg(utcMs: number, lat: number, lng: number): number {
  // Days since J2000.0 (2000-01-01 12:00 UTC).
  const n = utcMs / 86_400_000 - 10957.5;
  const L = 280.46 + 0.9856474 * n; // mean longitude, deg
  const g = (357.528 + 0.9856003 * n) * DEG; // mean anomaly
  const lambda = (L + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * DEG; // ecliptic longitude
  const eps = (23.439 - 0.0000004 * n) * DEG; // obliquity
  const ra = Math.atan2(Math.cos(eps) * Math.sin(lambda), Math.cos(lambda)); // right ascension
  const dec = Math.asin(Math.sin(eps) * Math.sin(lambda));
  const gmst = 280.46061837 + 360.98564736629 * n; // Greenwich mean sidereal time, deg
  const hourAngle = (gmst + lng) * DEG - ra;
  const phi = lat * DEG;
  const sinAlt = Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(hourAngle);
  return Math.asin(Math.max(-1, Math.min(1, sinAlt))) / DEG;
}

/** Sun altitude below which it counts as dark for driving: the end of civil twilight. */
export const DARK_SUN_ALTITUDE_DEG = -6;

/**
 * True when the sun is more than 6 degrees below the horizon (after civil dusk / before civil dawn):
 * the point at which the road is no longer usefully lit by the sky and headlights do all the work.
 * Dusk and dawn themselves (sun between 0 and -6) count as light. On the US west coast civil twilight
 * lasts about 25 to 35 minutes.
 */
export function isDark(utcMs: number, lat: number, lng: number): boolean {
  return sunAltitudeDeg(utcMs, lat, lng) < DARK_SUN_ALTITUDE_DEG;
}

/**
 * The first moment at or after `utcMs` when it is light (not `isDark`) at a fixed point: `utcMs` itself
 * if it is light already, otherwise the next civil dawn. Searches up to `withinMs` ahead (default two
 * days) and returns null if it stays dark that long (polar night).
 */
export function lightAtOrAfter(utcMs: number, lat: number, lng: number, withinMs = 2 * 86_400_000): number | null {
  if (!isDark(utcMs, lat, lng)) return utcMs;
  const STEP = 10 * 60_000;
  let prev = utcMs;
  for (let t = utcMs + STEP; t <= utcMs + withinMs; t += STEP) {
    if (!isDark(t, lat, lng)) {
      // Dark at prev, light at t: narrow down to about a second, landing on the light side.
      let lo = prev;
      let hi = t;
      while (hi - lo > 1000) {
        const mid = (lo + hi) / 2;
        if (isDark(mid, lat, lng)) lo = mid;
        else hi = mid;
      }
      return Math.ceil(hi / 1000) * 1000;
    }
    prev = t;
  }
  return null;
}
