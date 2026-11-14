import { describe, expect, it } from 'vitest';
import type { RouteWeather, SampleWeather, WxAt } from '../../types';
import { HAZARD_THRESHOLDS, assessHazard, findHazardSegments, hazardFactors } from './hazards';

const MPH = 1.609344;

function wx(over: Partial<WxAt> = {}): WxAt {
  return {
    validUtcMs: 0,
    tempC: 12,
    precipMm: 0,
    precipProbPct: 0,
    snowfallCm: 0,
    windKph: 8,
    gustKph: 15,
    windDirDeg: 200,
    weatherCode: 1,
    visibilityM: 24000,
    ...over,
  };
}

/** One sample per entry; a number is a gust in km/h, null is a sample with no forecast. */
function route(gusts: (number | null)[]): RouteWeather {
  const samples: SampleWeather[] = gusts.map((g, i) => {
    const w = g == null ? null : wx({ gustKph: g });
    return {
      sample: { index: i, lat: 40 + i * 0.2, lng: -122, distM: i * 25_000, etaUtcMs: 1_000_000 + i * 900_000, legIndex: 0 },
      wx: w,
      timezone: 'America/Los_Angeles',
      hazard: assessHazard(w, null),
      crosswindGustKph: null,
    };
  });
  return {
    samples,
    forecasts: gusts.map(() => null),
    meta: { source: '', modelRunUtcMs: null, fetchedAtMs: 0, coverageStartUtcMs: null, coverageEndUtcMs: null, attribution: '' },
    missingCount: 0,
  };
}

describe('assessHazard', () => {
  it('is level 0 with no reasons for calm weather and for missing data', () => {
    expect(assessHazard(wx(), 5)).toEqual({ level: 0, reasons: [] });
    expect(assessHazard(null, null)).toEqual({ level: 0, reasons: [] });
    expect(assessHazard(null, 90)).toEqual({ level: 0, reasons: [] });
    expect(assessHazard(wx({ gustKph: null, windKph: null, tempC: null, precipMm: null, visibilityM: null, snowfallCm: null, weatherCode: null }), null).level).toBe(0);
  });

  it('grades gusts at 25 / 35 / 45 mph', () => {
    expect(HAZARD_THRESHOLDS.gustKph.map((k) => Math.round(k / MPH))).toEqual([25, 35, 45]);
    expect(assessHazard(wx({ gustKph: 24 * MPH }), null).level).toBe(0);
    expect(assessHazard(wx({ gustKph: 26 * MPH }), null).level).toBe(1);
    expect(assessHazard(wx({ gustKph: 36 * MPH }), null).level).toBe(2);
    expect(assessHazard(wx({ gustKph: 46 * MPH }), null).level).toBe(3);
    expect(assessHazard(wx({ gustKph: 48 * MPH }), null).reasons[0]).toBe('Gusts 48 mph');
  });

  it('grades the crosswind component on its own, lower, scale', () => {
    // 31 mph gust is only a watch, but taken fully on the beam it is a caution
    const g = 31 * MPH;
    expect(assessHazard(wx({ gustKph: g }), 0).level).toBe(1);
    const h = assessHazard(wx({ gustKph: g }), g);
    expect(h.level).toBe(2);
    expect(h.reasons[0]).toBe('Crosswind gusts 31 mph');
    expect(h.reasons).toContain('Gusts 31 mph');
  });

  it('grades sustained wind, rain, snow and visibility', () => {
    expect(assessHazard(wx({ windKph: 33 }), null).level).toBe(1);
    expect(assessHazard(wx({ windKph: 50 }), null).level).toBe(2);
    expect(assessHazard(wx({ windKph: 65 }), null).level).toBe(3);
    expect(assessHazard(wx({ precipMm: 2 }), null).level).toBe(0);
    expect(assessHazard(wx({ precipMm: 3 }), null).level).toBe(1);
    expect(assessHazard(wx({ precipMm: 8 }), null).level).toBe(2);
    expect(assessHazard(wx({ precipMm: 16 }), null).level).toBe(3);
    expect(assessHazard(wx({ snowfallCm: 0.2, precipMm: 0.2, tempC: 5 }), null).level).toBe(1);
    expect(assessHazard(wx({ snowfallCm: 3.5, precipMm: 3, tempC: 5 }), null).level).toBe(3);
    expect(assessHazard(wx({ visibilityM: 1500 }), null).level).toBe(1);
    expect(assessHazard(wx({ visibilityM: 700 }), null).level).toBe(2);
    expect(assessHazard(wx({ visibilityM: 300 }), null).level).toBe(3);
  });

  it('flags precipitation at or near freezing, freezing rain and thunderstorms', () => {
    expect(assessHazard(wx({ tempC: -1, precipMm: 0 }), null).level).toBe(0); // cold but dry
    expect(assessHazard(wx({ tempC: 1.5, precipMm: 0.5 }), null).level).toBe(1);
    expect(assessHazard(wx({ tempC: -1, precipMm: 0.5 }), null).level).toBe(2);
    expect(assessHazard(wx({ tempC: -1, precipMm: 0.5, weatherCode: 66 }), null)).toMatchObject({ level: 3, reasons: ['Freezing rain'] });
    expect(assessHazard(wx({ weatherCode: 95 }), null)).toEqual({ level: 2, reasons: ['Thunderstorms'] });
  });

  it('lists the worst factor first', () => {
    const f = hazardFactors(wx({ gustKph: 80, precipMm: 3, visibilityM: 700 }), null);
    expect(f.map((x) => x.kind)).toEqual(['gust', 'visibility', 'rain']);
    expect(f.map((x) => x.level)).toEqual([3, 2, 1]);
  });
});

describe('findHazardSegments', () => {
  it('returns nothing for a clear route', () => {
    expect(findHazardSegments(route([10, 20, 30, null, 10]))).toEqual([]);
    expect(findHazardSegments(route([]))).toEqual([]);
  });

  it('merges consecutive hazardous samples and reports the peak', () => {
    //                          0   1   2   3   4   5   6
    const segs = findHazardSegments(route([10, 45, 77, 60, 10, 10, 10]));
    expect(segs).toHaveLength(1);
    const s = segs[0];
    expect([s.startIndex, s.endIndex, s.peakIndex]).toEqual([1, 3, 2]);
    expect(s.level).toBe(3);
    expect(s.peakGustKph).toBe(77);
    expect(s.label).toBe('Gusts to 48 mph');
    expect(s.reasons).toEqual(['Gusts 48 mph']);
    expect(s.startUtcMs).toBe(1_000_000 + 900_000);
    expect(s.endUtcMs).toBe(1_000_000 + 3 * 900_000);
    expect(s.startDistM).toBe(25_000);
    expect(s.endDistM).toBe(75_000);
    expect(s.id).toBe('hz-1-3');
  });

  it('bridges a single-sample gap but splits on two', () => {
    //                                     0   1   2   3   4   5   6   7   8
    const segs = findHazardSegments(route([45, 10, 60, 10, 10, 45, null, 45, 10]));
    expect(segs.map((s) => [s.startIndex, s.endIndex])).toEqual([
      [0, 2],
      [5, 7],
    ]);
    expect(segs[0].level).toBe(2);
    expect(segs[0].peakIndex).toBe(2);
    expect(segs[1].level).toBe(1);
  });

  it('handles segments at the ends of the route and never ends on a clear sample', () => {
    const segs = findHazardSegments(route([10, 10, 45, 10]));
    expect(segs.map((s) => [s.startIndex, s.endIndex])).toEqual([[2, 2]]);
    expect(findHazardSegments(route([45])).map((s) => [s.startIndex, s.endIndex])).toEqual([[0, 0]]);
    expect(findHazardSegments(route([10, 45, 50])).map((s) => [s.startIndex, s.endIndex])).toEqual([[1, 2]]);
  });

  it('labels by the worst factor and keeps peaks for the others', () => {
    const rw = route([10, 45, 45]);
    rw.samples[1].wx = wx({ gustKph: 45, precipMm: 16, windKph: 20 });
    rw.samples[1].hazard = assessHazard(rw.samples[1].wx, null);
    const [s] = findHazardSegments(rw);
    expect(s.level).toBe(3);
    expect(s.label).toBe('Rain to 0.6 in/h');
    expect(s.peakIndex).toBe(1);
    expect(s.peakPrecipMm).toBe(16);
    expect(s.peakWindKph).toBe(20);
    expect(s.peakGustKph).toBe(45);
    expect(s.reasons).toEqual(['Rain 0.6 in/h', 'Gusts 28 mph']);
  });
});
