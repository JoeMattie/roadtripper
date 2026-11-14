import { describe, expect, it } from 'vitest';
import { DARK_SUN_ALTITUDE_DEG, isDark, sunAltitudeDeg } from './sun';

const SF = [37.7749, -122.4194] as const;
const PDX = [45.5152, -122.6784] as const;
/** Published sunrise / sunset is when the sun's centre is 0.833 deg below the horizon (refraction + radius). */
const RISE_SET_ALT = -0.833;

describe('sunAltitudeDeg', () => {
  it('matches published sunrise and sunset times', () => {
    // San Francisco, 21 June 2025: sunrise 5:48 am PDT, sunset 8:35 pm PDT
    expect(sunAltitudeDeg(Date.parse('2025-06-21T12:48:00Z'), ...SF)).toBeCloseTo(RISE_SET_ALT, 0);
    expect(sunAltitudeDeg(Date.parse('2025-06-22T03:35:00Z'), ...SF)).toBeCloseTo(RISE_SET_ALT, 0);
    // Portland, 21 December 2025: sunrise 7:48 am PST, sunset 4:30 pm PST
    expect(sunAltitudeDeg(Date.parse('2025-12-21T15:48:00Z'), ...PDX)).toBeCloseTo(RISE_SET_ALT, 0);
    expect(sunAltitudeDeg(Date.parse('2025-12-22T00:30:00Z'), ...PDX)).toBeCloseTo(RISE_SET_ALT, 0);
    for (const [iso, p] of [
      ['2025-06-21T12:48:00Z', SF],
      ['2025-06-22T03:35:00Z', SF],
      ['2025-12-21T15:48:00Z', PDX],
      ['2025-12-22T00:30:00Z', PDX],
    ] as const) {
      // one minute of clock time is about 0.15 to 0.2 deg here: within two minutes of the tables
      expect(Math.abs(sunAltitudeDeg(Date.parse(iso), p[0], p[1]) - RISE_SET_ALT)).toBeLessThan(0.3);
    }
  });

  it('gives the expected noon altitudes (90 - |lat - declination|)', () => {
    expect(sunAltitudeDeg(Date.parse('2025-06-21T20:11:00Z'), ...SF)).toBeCloseTo(90 - (37.7749 - 23.44), 0);
    expect(sunAltitudeDeg(Date.parse('2025-12-21T20:09:00Z'), ...PDX)).toBeCloseTo(90 - (45.5152 + 23.44), 0);
    expect(sunAltitudeDeg(Date.parse('2026-03-20T12:07:30Z'), 0, 0)).toBeGreaterThan(89.5);
    expect(sunAltitudeDeg(Date.parse('2026-03-21T00:07:30Z'), 0, 0)).toBeLessThan(-89.5);
  });
});

describe('isDark', () => {
  it('uses the end of civil twilight, so dusk itself is not dark', () => {
    expect(DARK_SUN_ALTITUDE_DEG).toBe(-6);
    const sunset = Date.parse('2025-12-22T00:30:00Z');
    expect(isDark(sunset, ...PDX)).toBe(false);
    expect(isDark(sunset + 15 * 60_000, ...PDX)).toBe(false); // still civil twilight
    expect(isDark(sunset + 45 * 60_000, ...PDX)).toBe(true);
    expect(isDark(Date.parse('2025-12-21T20:00:00Z'), ...PDX)).toBe(false); // midday
    expect(isDark(Date.parse('2025-12-21T10:00:00Z'), ...PDX)).toBe(true); // 2 am
  });

  it('depends on longitude: the same instant is dark in the east first', () => {
    const t = Date.parse('2026-11-15T00:30:00Z'); // 4:30 pm PST
    expect(isDark(t, 41.42, -122.39)).toBe(false); // Weed, CA
    expect(isDark(t, 41.42, -75)).toBe(true); // same latitude, east coast, 7:30 pm
  });
});
