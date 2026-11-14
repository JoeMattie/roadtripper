import { describe, expect, it } from 'vitest';
import type { ForecastMeta, HourlySeries, PointForecast, RouteSample, TripTimeline, VehicleState } from '../../types';
import {
  crosswindComponent,
  evaluateRouteWeather,
  lerpAngleDeg,
  sampleHeadingDeg,
  vehicleWeather,
  wxAtTime,
} from './evaluate';

const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 14, 6); // 2026-11-14 06:00Z

function series(over: Partial<HourlySeries> = {}, n = 4): HourlySeries {
  const fill = (v: number | null) => new Array<number | null>(n).fill(v);
  return {
    timesUtcMs: Array.from({ length: n }, (_, i) => T0 + i * H),
    tempC: fill(10),
    precipMm: fill(0),
    precipProbPct: fill(0),
    snowfallCm: fill(0),
    windKph: fill(10),
    gustKph: fill(20),
    windDirDeg: fill(270),
    weatherCode: fill(0),
    visibilityM: fill(20000),
    ...over,
  };
}

function forecast(s: HourlySeries, lat = 41, lng = -122, timezone = 'America/Los_Angeles'): PointForecast {
  return { lat, lng, gridLat: lat, gridLng: lng, elevationM: 0, timezone, utcOffsetS: -28800, series: s, fetchedAtMs: 0 };
}

const META: ForecastMeta = {
  source: 'test',
  modelRunUtcMs: null,
  fetchedAtMs: 0,
  coverageStartUtcMs: null,
  coverageEndUtcMs: null,
  attribution: '',
};

/** Samples heading due north along lng -122, one per hour starting at T0. */
function timelineNorth(n: number, etaStart = T0, etaStep = H): TripTimeline {
  const samples: RouteSample[] = Array.from({ length: n }, (_, i) => ({
    index: i,
    lat: 40 + i * 0.25,
    lng: -122,
    distM: i * 27_800,
    etaUtcMs: etaStart + i * etaStep,
    legIndex: 0,
  }));
  return {
    samples,
    path: { coords: samples.map((s) => [s.lng, s.lat]), distM: samples.map((s) => s.distM), tMs: samples.map((s) => s.etaUtcMs) },
    stops: [],
    departUtcMs: etaStart,
    arriveUtcMs: etaStart + (n - 1) * etaStep,
    totalDistM: (n - 1) * 27_800,
    driveDurationS: ((n - 1) * etaStep) / 1000,
    stopDurationS: 0,
  } as unknown as TripTimeline;
}

function vehicle(over: Partial<VehicleState>): VehicleState {
  return {
    tMs: T0,
    lat: 40,
    lng: -122,
    distM: 0,
    remainingDistM: 0,
    bearingDeg: 0,
    speedKph: 90,
    stoppedAt: null,
    phase: 'driving',
    sampleCursor: 0,
    ...over,
  };
}

describe('wxAtTime', () => {
  it('returns the raw hourly values exactly on the hour', () => {
    const s = series({ windKph: [5, 15, 25, 35], gustKph: [10, 30, 50, 70], windDirDeg: [10, 20, 30, 40] });
    const wx = wxAtTime(s, T0 + 2 * H)!;
    expect(wx.windKph).toBe(25);
    expect(wx.gustKph).toBe(50);
    expect(wx.windDirDeg).toBe(30);
    expect(wx.validUtcMs).toBe(T0 + 2 * H);
  });

  it('interpolates temperature, wind, gust and visibility linearly', () => {
    const s = series({ tempC: [0, 10, 0, 0], windKph: [10, 30, 0, 0], gustKph: [20, 60, 0, 0], visibilityM: [1000, 5000, 0, 0] });
    const wx = wxAtTime(s, T0 + 0.25 * H)!;
    expect(wx.tempC).toBeCloseTo(2.5);
    expect(wx.windKph).toBeCloseTo(15);
    expect(wx.gustKph).toBeCloseTo(30);
    expect(wx.visibilityM).toBeCloseTo(2000);
  });

  it('interpolates wind direction through north, not through south', () => {
    const s = series({ windDirDeg: [350, 10, 10, 350] });
    expect(wxAtTime(s, T0 + 0.5 * H)!.windDirDeg).toBeCloseTo(0, 6);
    expect(wxAtTime(s, T0 + 0.25 * H)!.windDirDeg).toBeCloseTo(355, 6);
    expect(wxAtTime(s, T0 + 0.75 * H)!.windDirDeg).toBeCloseTo(5, 6);
    // and back the other way, 10 -> 350
    expect(wxAtTime(s, T0 + 2.75 * H)!.windDirDeg).toBeCloseTo(355, 6);
    expect(lerpAngleDeg(90, 270, 0.5)).toBeCloseTo(0); // exactly opposite: either arc is valid, stays in range
    expect(lerpAngleDeg(350, 10, 0.5)).toBeGreaterThanOrEqual(0);
    expect(lerpAngleDeg(350, 10, 0.5)).toBeLessThan(360);
  });

  it('treats precipitation as the accumulation for the hour ending at each timestamp', () => {
    const s = series({ precipMm: [0, 4, 1, 0], snowfallCm: [0, 2, 0, 0], precipProbPct: [0, 80, 20, 0] });
    // 06:30 is inside the hour ending 07:00 -> that bucket's full value, not half of it.
    const mid = wxAtTime(s, T0 + 0.5 * H)!;
    expect(mid.precipMm).toBe(4);
    expect(mid.snowfallCm).toBe(2);
    expect(mid.precipProbPct).toBe(80);
    expect(wxAtTime(s, T0 + 1 * H)!.precipMm).toBe(4); // exactly 07:00 still that bucket
    expect(wxAtTime(s, T0 + 1 * H + 1)!.precipMm).toBe(1); // just after: the hour ending 08:00
    expect(wxAtTime(s, T0)!.precipMm).toBe(0);
  });

  it('takes the nearest weather code', () => {
    const s = series({ weatherCode: [0, 61, 95, 3] });
    expect(wxAtTime(s, T0 + 0.4 * H)!.weatherCode).toBe(0);
    expect(wxAtTime(s, T0 + 0.6 * H)!.weatherCode).toBe(61);
  });

  it('propagates nulls as null, never zero', () => {
    const s = series({
      gustKph: [20, null, 40, 50],
      windDirDeg: [null, 90, 90, 90],
      precipMm: [0, null, 1, 1],
      tempC: [null, null, null, null],
    });
    const wx = wxAtTime(s, T0 + 0.5 * H)!;
    expect(wx.gustKph).toBeNull();
    expect(wx.windDirDeg).toBeNull();
    expect(wx.precipMm).toBeNull();
    expect(wx.tempC).toBeNull();
    expect(wx.windKph).toBe(10); // untouched fields still come through
    // exactly on an hour that has data, a null neighbour does not matter
    expect(wxAtTime(s, T0)!.gustKph).toBe(20);
    expect(wxAtTime(s, T0 + 2 * H)!.gustKph).toBe(40);
    expect(wxAtTime(s, T0 + 1 * H)!.gustKph).toBeNull();
  });

  it('returns null outside coverage and for an empty series', () => {
    const s = series();
    expect(wxAtTime(s, T0 - 1)).toBeNull();
    expect(wxAtTime(s, T0 + 3 * H + 1)).toBeNull();
    expect(wxAtTime(s, NaN)).toBeNull();
    expect(wxAtTime(s, T0)).not.toBeNull();
    expect(wxAtTime(s, T0 + 3 * H)).not.toBeNull();
    expect(wxAtTime(series({}, 0), T0)).toBeNull();
  });
});

describe('crosswind', () => {
  it('is the gust component perpendicular to travel', () => {
    expect(crosswindComponent(50, 270, 0)).toBeCloseTo(50); // west wind, heading north: full beam
    expect(crosswindComponent(50, 90, 0)).toBeCloseTo(50); // sign does not matter
    expect(crosswindComponent(50, 0, 0)).toBeCloseTo(0); // headwind
    expect(crosswindComponent(50, 180, 0)).toBeCloseTo(0); // tailwind
    expect(crosswindComponent(50, 30, 0)).toBeCloseTo(25);
    expect(crosswindComponent(null, 30, 0)).toBeNull();
    expect(crosswindComponent(50, null, 0)).toBeNull();
    expect(crosswindComponent(50, 30, null)).toBeNull();
  });

  it('derives heading from neighbouring samples', () => {
    const tl = timelineNorth(3);
    expect(sampleHeadingDeg(tl.samples, 0)).toBeCloseTo(0, 3);
    expect(sampleHeadingDeg(tl.samples, 1)).toBeCloseTo(0, 3);
    expect(sampleHeadingDeg(tl.samples, 2)).toBeCloseTo(0, 3);
    expect(sampleHeadingDeg([tl.samples[0]], 0)).toBeNull();
  });
});

describe('evaluateRouteWeather', () => {
  it('evaluates each sample at its own ETA with crosswind and hazard', () => {
    const tl = timelineNorth(3);
    const s = series({ gustKph: [20, 60, 90, 90], windDirDeg: [270, 270, 270, 270] });
    const rw = evaluateRouteWeather(tl, [forecast(s), forecast(s), forecast(s)], META);
    expect(rw.samples.map((x) => x.wx?.gustKph)).toEqual([20, 60, 90]);
    expect(rw.samples[1].crosswindGustKph).toBeCloseTo(60); // west wind across a northbound vehicle
    expect(rw.samples.map((x) => x.hazard.level)).toEqual([0, 2, 3]);
    expect(rw.samples[0].timezone).toBe('America/Los_Angeles');
    expect(rw.missingCount).toBe(0);
    expect(rw.meta).toBe(META);
  });

  it('marks failed fetches and out-of-coverage ETAs as missing without throwing', () => {
    const tl = timelineNorth(4, T0 + 2 * H); // etas 08:00, 09:00, 10:00, 11:00; series ends 09:00
    const s = series();
    const rw = evaluateRouteWeather(tl, [forecast(s), null, forecast(s)], META); // forecasts array also too short
    expect(rw.samples[0].wx).not.toBeNull();
    expect(rw.samples[1].wx).toBeNull();
    expect(rw.samples[1].timezone).toBeNull();
    expect(rw.samples[2].wx).toBeNull(); // 10:00 is past the series
    expect(rw.samples[2].timezone).toBe('America/Los_Angeles');
    expect(rw.samples[3].wx).toBeNull();
    expect(rw.missingCount).toBe(3);
    expect(rw.samples.every((x) => x.hazard.level === 0)).toBe(true);
    expect(rw.forecasts).toHaveLength(4);
  });
});

describe('vehicleWeather', () => {
  it('blends the two neighbouring forecasts, both evaluated at the vehicle clock', () => {
    const tl = timelineNorth(3);
    const a = forecast(series({ gustKph: [10, 20, 30, 40], tempC: [0, 0, 0, 0] }));
    const b = forecast(series({ gustKph: [50, 60, 70, 80], tempC: [10, 10, 10, 10] }), 40.25, -122, 'America/Denver');
    const rw = evaluateRouteWeather(tl, [a, b, b], META);
    const vw = vehicleWeather(rw, tl, vehicle({ tMs: T0 + 0.5 * H, sampleCursor: 0.25 }));
    // at 06:30: a = 15, b = 55; 25% of the way from a to b = 25
    expect(vw.wx!.gustKph).toBeCloseTo(25);
    expect(vw.wx!.tempC).toBeCloseTo(2.5);
    expect(vw.wx!.validUtcMs).toBe(T0 + 0.5 * H);
    expect(vw.timezone).toBe('America/Los_Angeles');
    expect(vehicleWeather(rw, tl, vehicle({ tMs: T0, sampleCursor: 0.75 })).timezone).toBe('America/Denver');
    expect(vw.crosswindGustKph).toBeCloseTo(25); // wind from 270, vehicle bearing 0
    const along = vehicleWeather(rw, tl, vehicle({ tMs: T0 + 0.5 * H, sampleCursor: 0.25, bearingDeg: 270 }));
    expect(along.crosswindGustKph).toBeCloseTo(0);
  });

  it('falls back to the neighbour that has data, and to null when neither has', () => {
    const tl = timelineNorth(3);
    const b = forecast(series({ gustKph: [50, 60, 70, 80] }));
    const rw = evaluateRouteWeather(tl, [null, b, null], META);
    expect(vehicleWeather(rw, tl, vehicle({ tMs: T0, sampleCursor: 0.2 })).wx!.gustKph).toBe(50);
    expect(vehicleWeather(rw, tl, vehicle({ tMs: T0, sampleCursor: 2 })).wx).toBeNull();
    const out = vehicleWeather(rw, tl, vehicle({ tMs: T0 + 100 * H, sampleCursor: 1 }));
    expect(out.wx).toBeNull();
    expect(out.hazard.level).toBe(0);
    expect(out.crosswindGustKph).toBeNull();
  });

  it('clamps the cursor and survives an empty route', () => {
    const tl = timelineNorth(2);
    const rw = evaluateRouteWeather(tl, [forecast(series()), forecast(series({ gustKph: [99, 99, 99, 99] }))], META);
    expect(vehicleWeather(rw, tl, vehicle({ sampleCursor: 7 })).wx!.gustKph).toBe(99);
    expect(vehicleWeather(rw, tl, vehicle({ sampleCursor: -3 })).wx!.gustKph).toBe(20);
    const empty = timelineNorth(0);
    expect(vehicleWeather(evaluateRouteWeather(empty, [], META), empty, vehicle({})).wx).toBeNull();
  });
});
