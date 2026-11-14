import { describe, expect, it } from 'vitest';
import type { RouteSample, TripTimeline, WeatherGrid } from '../../types';
import { GRID_DEFAULTS, gridTimeIndex, planGrid, sampleGrid, windToUV } from './grid';
import { pointInGeometry, realignAlerts } from './alerts';

const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 14, 6);

/** 2 x 2 nodes (lat 40, 41; lng -123, -122), 3 hours. `fn` gives the value per (t, latIdx, lngIdx). */
function grid(fn: (t: number, a: number, b: number) => number, nT = 3): WeatherGrid {
  const lats = [40, 41];
  const lngs = [-123, -122];
  const mk = () => {
    const out = new Float32Array(nT * 4);
    for (let t = 0; t < nT; t++) for (let a = 0; a < 2; a++) for (let b = 0; b < 2; b++) out[(t * 2 + a) * 2 + b] = fn(t, a, b);
    return out;
  };
  return {
    lats,
    lngs,
    timesUtcMs: Array.from({ length: nT }, (_, i) => T0 + i * H),
    precipMm: mk(),
    windKph: mk(),
    gustKph: mk(),
    windU: mk(),
    windV: mk(),
    tempC: mk(),
    stepDeg: 1,
    cellCount: 4,
    meta: { source: '', modelRunUtcMs: null, fetchedAtMs: 0, coverageStartUtcMs: null, coverageEndUtcMs: null, attribution: '' },
  };
}

describe('windToUV', () => {
  it('converts a FROM direction into direction-of-motion components', () => {
    const [uN, vN] = windToUV(10, 0); // from the north: blows southward
    expect(vN).toBeCloseTo(-10);
    expect(vN).toBeLessThan(0);
    expect(uN).toBeCloseTo(0);
    const [uW, vW] = windToUV(10, 270); // from the west: blows eastward
    expect(uW).toBeCloseTo(10);
    expect(vW).toBeCloseTo(0);
    const [uS, vS] = windToUV(10, 180);
    expect(vS).toBeCloseTo(10);
    expect(uS).toBeCloseTo(0);
    const [uE] = windToUV(10, 90);
    expect(uE).toBeCloseTo(-10);
    const [u, v] = windToUV(20, 225); // from the south-west: toward the north-east
    expect(u).toBeGreaterThan(0);
    expect(v).toBeGreaterThan(0);
    expect(Math.hypot(u, v)).toBeCloseTo(20);
  });
});

describe('sampleGrid', () => {
  // value = 10 * latIdx + lngIdx + 100 * t  -> corners 0, 1, 10, 11 at t = 0
  const g = grid((t, a, b) => 10 * a + b + 100 * t);

  it('returns node values at the nodes', () => {
    expect(sampleGrid(g, 'windKph', 40, -123, T0)).toBe(0);
    expect(sampleGrid(g, 'windKph', 40, -122, T0)).toBe(1);
    expect(sampleGrid(g, 'windKph', 41, -123, T0)).toBe(10);
    expect(sampleGrid(g, 'windKph', 41, -122, T0)).toBe(11);
  });

  it('is bilinear in space', () => {
    expect(sampleGrid(g, 'windKph', 40.5, -122.5, T0)).toBeCloseTo(5.5);
    expect(sampleGrid(g, 'windKph', 40.25, -122.75, T0)).toBeCloseTo(2.75);
    expect(sampleGrid(g, 'tempC', 40, -122.2, T0)).toBeCloseTo(0.8);
  });

  it('is linear in time for instantaneous fields', () => {
    expect(sampleGrid(g, 'windKph', 40, -123, T0 + 0.5 * H)).toBeCloseTo(50);
    expect(sampleGrid(g, 'gustKph', 40.5, -122.5, T0 + 1.25 * H)).toBeCloseTo(130.5);
    expect(sampleGrid(g, 'windKph', 40, -123, T0 + 2 * H)).toBeCloseTo(200);
  });

  it('uses the hour bucket for precipitation instead of blending', () => {
    expect(sampleGrid(g, 'precipMm', 40, -123, T0)).toBe(0);
    expect(sampleGrid(g, 'precipMm', 40, -123, T0 + 0.1 * H)).toBe(100); // inside the hour ending T0 + 1 h
    expect(sampleGrid(g, 'precipMm', 40, -123, T0 + 1 * H)).toBe(100);
    expect(sampleGrid(g, 'precipMm', 40, -123, T0 + 1 * H + 1)).toBe(200);
  });

  it('hits every slice exactly on a long axis (no float drift into the neighbouring hour)', () => {
    const long = grid((t) => t, 44);
    for (let t = 0; t < 44; t++) {
      expect(sampleGrid(long, 'precipMm', 40.5, -122.5, T0 + t * H)).toBe(t);
      expect(sampleGrid(long, 'windKph', 40.5, -122.5, T0 + t * H)).toBe(t);
      expect(gridTimeIndex(long, T0 + t * H)).toEqual(t < 43 ? { i0: t, i1: t + 1, f: 0 } : { i0: 42, i1: 43, f: 1 });
    }
  });

  it('is NaN outside the box or the time range', () => {
    expect(sampleGrid(g, 'windKph', 39.99, -122.5, T0)).toBeNaN();
    expect(sampleGrid(g, 'windKph', 41.01, -122.5, T0)).toBeNaN();
    expect(sampleGrid(g, 'windKph', 40.5, -123.01, T0)).toBeNaN();
    expect(sampleGrid(g, 'windKph', 40.5, -121.99, T0)).toBeNaN();
    expect(sampleGrid(g, 'windKph', 40.5, -122.5, T0 - 1)).toBeNaN();
    expect(sampleGrid(g, 'windKph', 40.5, -122.5, T0 + 2 * H + 1)).toBeNaN();
    expect(sampleGrid(g, 'windKph', NaN, -122.5, T0)).toBeNaN();
    expect(sampleGrid(grid(() => 1, 0), 'windKph', 40.5, -122.5, T0)).toBeNaN();
  });

  it('drops NaN corners and renormalises the remaining weights', () => {
    // NaN at (lat 41, lng -122); the other three corners are 0, 1, 10
    const h = grid((_t, a, b) => (a === 1 && b === 1 ? NaN : 10 * a + b));
    // centre: three corners each weight 0.25 -> (0 + 1 + 10) / 3
    expect(sampleGrid(h, 'windKph', 40.5, -122.5, T0)).toBeCloseTo(11 / 3);
    // weights .5625 (0), .1875 (1), .1875 (10); the missing corner's .0625 is renormalised away
    expect(sampleGrid(h, 'windKph', 40.25, -122.75, T0)).toBeCloseTo((0.1875 * 1 + 0.1875 * 10) / 0.9375);
    // exactly on the missing node there is nothing to use
    expect(sampleGrid(h, 'windKph', 41, -122, T0)).toBeNaN();
    // a NaN corner with zero weight does not poison a valid node
    expect(sampleGrid(h, 'windKph', 41, -123, T0)).toBe(10);
    expect(sampleGrid(grid(() => NaN), 'windKph', 40.5, -122.5, T0)).toBeNaN();
  });

  it('falls back to the hour that has data when the other is missing', () => {
    const h = grid((t) => (t === 1 ? NaN : 7));
    expect(sampleGrid(h, 'windKph', 40.5, -122.5, T0 + 0.5 * H)).toBe(7);
    expect(sampleGrid(h, 'windKph', 40.5, -122.5, T0 + 1 * H)).toBeNaN();
  });
});

describe('gridTimeIndex', () => {
  const g = grid(() => 0);
  it('brackets the instant', () => {
    expect(gridTimeIndex(g, T0)).toEqual({ i0: 0, i1: 1, f: 0 });
    expect(gridTimeIndex(g, T0 + 1.25 * H)).toEqual({ i0: 1, i1: 2, f: 0.25 });
    expect(gridTimeIndex(g, T0 + 2 * H)).toEqual({ i0: 1, i1: 2, f: 1 });
  });
  it('is null outside the range', () => {
    expect(gridTimeIndex(g, T0 - 1)).toBeNull();
    expect(gridTimeIndex(g, T0 + 2 * H + 1)).toBeNull();
    expect(gridTimeIndex(grid(() => 0, 0), T0)).toBeNull();
    expect(gridTimeIndex(grid(() => 0, 1), T0)).toEqual({ i0: 0, i1: 0, f: 0 });
  });
});

/** Straight line San Diego -> Portland-ish, a sample every 0.2 deg of latitude. */
function timeline(): TripTimeline {
  const samples: RouteSample[] = [];
  for (let i = 0; i <= 64; i++) {
    samples.push({ index: i, lat: 32.7 + i * 0.2, lng: -117.2 - i * 0.086, distM: i * 25_000, etaUtcMs: T0 + i * 0.4 * H, legIndex: 0 });
  }
  return { samples, path: { coords: [], distM: [], tMs: [] }, departUtcMs: T0, arriveUtcMs: T0 + 26 * H } as unknown as TripTimeline;
}

describe('planGrid', () => {
  const tl = timeline();
  const STEP = GRID_DEFAULTS.stepDeg;

  it('builds an ascending regular grid that contains the route, on global multiples of the step', () => {
    const p = planGrid(tl);
    expect(p.stepDeg).toBe(GRID_DEFAULTS.stepDeg);
    expect(p.lats[0]).toBeLessThan(32.7);
    expect(p.lats[p.lats.length - 1]).toBeGreaterThan(45.5);
    expect(p.lngs[0]).toBeLessThan(-122.7);
    expect(p.lngs[p.lngs.length - 1]).toBeGreaterThan(-117.2);
    for (let i = 1; i < p.lats.length; i++) expect(p.lats[i] - p.lats[i - 1]).toBeCloseTo(STEP);
    for (let i = 1; i < p.lngs.length; i++) expect(p.lngs[i] - p.lngs[i - 1]).toBeCloseTo(STEP);
    expect(Math.abs(p.lats[0] / STEP - Math.round(p.lats[0] / STEP))).toBeLessThan(1e-6);
    expect(Math.abs(p.lngs[0] / STEP - Math.round(p.lngs[0] / STEP))).toBeLessThan(1e-6);
  });

  it('keeps only corridor cells and stays within the cell budget', () => {
    const p = planGrid(tl);
    expect(p.cells.length).toBeGreaterThan(100);
    expect(p.cells.length).toBeLessThanOrEqual(GRID_DEFAULTS.maxCells);
    expect(p.cells.length).toBeLessThan(p.lats.length * p.lngs.length);
    // every corridor cell really is near the route, and the far corner of the box is not included
    for (const [a, b] of p.cells) {
      let best = Infinity;
      for (const s of tl.samples) {
        const d = Math.hypot((p.lats[a] - s.lat) * 111.2, (p.lngs[b] - s.lng) * 111.2 * Math.cos((s.lat * Math.PI) / 180));
        if (d < best) best = d;
      }
      expect(best).toBeLessThanOrEqual(GRID_DEFAULTS.corridorKm + 1);
    }
    const has = (lat: number, lng: number) => p.cells.some(([a, b]) => p.lats[a] === lat && p.lngs[b] === lng);
    expect(has(33.2, -117.6)).toBe(true);
    expect(has(45.2, -117.6)).toBe(false);
  });

  it('coarsens the step to respect maxCells', () => {
    const p = planGrid(tl, { maxCells: 60 });
    expect(p.cells.length).toBeLessThanOrEqual(60);
    expect(p.cells.length).toBeGreaterThan(20);
    expect(p.stepDeg).toBeGreaterThan(STEP);
    expect(planGrid(tl, { stepDeg: 0.25, maxCells: 5000 }).cells.length).toBeGreaterThan(planGrid(tl).cells.length * 2);
  });

  it('returns an empty layout for an empty route', () => {
    const empty = { samples: [], path: { coords: [], distM: [], tMs: [] } } as unknown as TripTimeline;
    expect(planGrid(empty).cells).toEqual([]);
  });
});

describe('alerts helpers', () => {
  const square = { type: 'Polygon', coordinates: [[[-123, 40], [-121, 40], [-121, 42], [-123, 42], [-123, 40]]] };
  it('tests points against polygons, holes and multipolygons', () => {
    expect(pointInGeometry(-122, 41, square)).toBe(true);
    expect(pointInGeometry(-120, 41, square)).toBe(false);
    const holed = { type: 'Polygon', coordinates: [...square.coordinates, [[-122.5, 40.5], [-121.5, 40.5], [-121.5, 41.5], [-122.5, 41.5], [-122.5, 40.5]]] };
    expect(pointInGeometry(-122, 41, holed)).toBe(false);
    expect(pointInGeometry(-122.8, 41, holed)).toBe(true);
    const multi = { type: 'MultiPolygon', coordinates: [[[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]], square.coordinates] };
    expect(pointInGeometry(-122, 41, multi)).toBe(true);
    expect(pointInGeometry(0.5, 0.5, multi)).toBe(true);
    expect(pointInGeometry(5, 5, multi)).toBe(false);
    expect(pointInGeometry(-122, 41, null)).toBe(false);
  });

  it('realigns overlapsTrip to a new departure without touching anything else', () => {
    const tl = timeline(); // sample 10 at T0 + 4 h, sample 20 at T0 + 8 h
    const base = { event: 'Wind Advisory', severity: 'Moderate' as const, headline: '', description: '', areaDesc: '', url: null };
    const result = {
      alerts: [
        { ...base, id: 'a', onsetUtcMs: T0 + 3 * H, endsUtcMs: T0 + 5 * H, sampleIndices: [10], overlapsTrip: false },
        { ...base, id: 'b', onsetUtcMs: null, endsUtcMs: T0 + 5 * H, sampleIndices: [20, 999], overlapsTrip: true },
        { ...base, id: 'c', onsetUtcMs: T0 + 30 * H, endsUtcMs: null, sampleIndices: [10], overlapsTrip: true },
      ],
      status: 'ok' as const,
      note: 'n',
      fetchedAtMs: 5,
    };
    const out = realignAlerts(result, tl);
    expect(out.alerts.map((a) => a.overlapsTrip)).toEqual([true, false, false]);
    expect(result.alerts[0].overlapsTrip).toBe(false); // input not mutated
    expect(out.note).toBe('n');
    // leave 6 h later: sample 10 arrives after alert a has ended; sample 20 still misses b
    const later = { ...tl, samples: tl.samples.map((s) => ({ ...s, etaUtcMs: s.etaUtcMs + 6 * H })) };
    expect(realignAlerts(result, later).alerts.map((a) => a.overlapsTrip)).toEqual([false, false, false]);
    // leave 30 h later: now inside alert c's open-ended window
    const muchLater = { ...tl, samples: tl.samples.map((s) => ({ ...s, etaUtcMs: s.etaUtcMs + 30 * H })) };
    expect(realignAlerts(result, muchLater).alerts.map((a) => a.overlapsTrip)).toEqual([false, false, true]);
  });
});
