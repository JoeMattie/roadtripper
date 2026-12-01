import { describe, expect, it } from 'vitest';
import type { StopEvent, TripTimeline } from '../types';
import { tripScale } from './ui';

const H = 3_600_000;
const stop = (arrive: number, depart: number, overnight: boolean): StopEvent => ({
  waypointId: 'x',
  label: 'x',
  lat: 0,
  lng: 0,
  distM: 0,
  arriveUtcMs: arrive,
  departUtcMs: depart,
  ...(overnight ? { overnight: { night: 1, reason: 'dark' as const } } : {}),
});
const tl = (stops: StopEvent[], arrive: number) => ({ departUtcMs: 0, arriveUtcMs: arrive, stops }) as unknown as TripTimeline;

describe('tripScale', () => {
  it('is linear without nights, short stops included', () => {
    const s = tripScale(tl([stop(2 * H, 3 * H, false)], 10 * H));
    expect(s.shownMs).toBe(10 * H);
    expect(s.frac(5 * H)).toBeCloseTo(0.5);
    expect(s.time(0.25)).toBeCloseTo(2.5 * H);
  });

  it('squeezes each night to an hour and inverts exactly', () => {
    // 4 h driving, 14 h night, 4 h driving: shown as 4 + 1 + 4 = 9 h.
    const s = tripScale(tl([stop(4 * H, 18 * H, true)], 22 * H));
    expect(s.shownMs).toBe(9 * H);
    expect(s.frac(4 * H)).toBeCloseTo(4 / 9);
    expect(s.frac(11 * H)).toBeCloseTo(4.5 / 9); // halfway through the night = halfway through its hour
    expect(s.frac(18 * H)).toBeCloseTo(5 / 9);
    expect(s.frac(20 * H)).toBeCloseTo(7 / 9);
    for (const t of [0, 1 * H, 4 * H, 9 * H, 18 * H, 21 * H, 22 * H]) expect(s.time(s.frac(t))).toBeCloseTo(t, -1);
    // Clamped to the trip.
    expect(s.frac(-H)).toBe(0);
    expect(s.frac(30 * H)).toBe(1);
  });
});
