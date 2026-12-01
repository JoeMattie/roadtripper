import { describe, expect, it } from 'vitest';
import type {
  AvoidKind,
  ElevationProfile,
  ForecastMeta,
  GradeSegment,
  HourlySeries,
  LngLat,
  OptimizeRequest,
  PointForecast,
  RouteResult,
  TrafficProfile,
  TripPlan,
} from '../types';
import { OPTIMIZE_WEIGHTS, candidateDepartures, scoreDepartures, trafficDelayAt, trafficTravelTimeAt } from './optimize';
import type { ScoreInput } from './optimize';
import { isDark } from './sun';
import { buildTimeline } from './timeline';

const H = 3_600_000;
const MIN = 60_000;
/** 2026-11-14 08:00Z = midnight PST. Local hour = hours after T0. */
const T0 = Date.UTC(2026, 10, 14, 8);

/** Straight north from 38 N along 122 W at 100 km/h. Samples land every 25 km = every 15 min. */
function route(km = 400, legsAt: number[] = []): RouteResult {
  const mk = (fromKm: number, toKm: number) => {
    const coords: LngLat[] = [];
    const cumDistM: number[] = [];
    for (let d = fromKm; d <= toKm; d += 5) {
      coords.push([-122, 38 + d / 111.2]);
      cumDistM.push((d - fromKm) * 1000);
    }
    const distanceM = (toKm - fromKm) * 1000;
    return { coords, cumDistM, cumTimeS: cumDistM.map((m) => m / (100 / 3.6)), distanceM, durationS: distanceM / (100 / 3.6) };
  };
  const cuts = [0, ...legsAt, km];
  const legs = cuts.slice(1).map((c, i) => mk(cuts[i], c));
  return {
    provider: 'osrm',
    trafficAware: false,
    timePrecision: 'segment',
    note: '',
    legs,
    distanceM: km * 1000,
    durationS: (km * 1000) / (100 / 3.6),
    fetchedAtMs: 0,
    attribution: '',
  };
}

function plan(departureUtcMs: number, over: Partial<TripPlan> = {}): TripPlan {
  return {
    origin: { label: 'A', lat: 38, lng: -122 },
    destination: { label: 'B', lat: 41.6, lng: -122 },
    waypoints: [],
    departureUtcMs,
    speedFactor: 1,
    ...over,
  };
}

/** Calm hourly series for `hours` from T0; `edit` can overwrite values by hour index. */
function forecast(hours = 72, edit?: (s: HourlySeries) => void): PointForecast {
  const fill = (v: number) => new Array<number | null>(hours).fill(v);
  const series: HourlySeries = {
    timesUtcMs: Array.from({ length: hours }, (_, i) => T0 + i * H),
    tempC: fill(12),
    precipMm: fill(0),
    precipProbPct: fill(0),
    snowfallCm: fill(0),
    windKph: fill(8),
    gustKph: fill(15),
    windDirDeg: fill(180), // tailwind for a northbound vehicle: no crosswind component
    weatherCode: fill(1),
    visibilityM: fill(24000),
  };
  edit?.(series);
  return { lat: 0, lng: 0, gridLat: 0, gridLng: 0, elevationM: 0, timezone: 'America/Los_Angeles', utcOffsetS: -28800, series, fetchedAtMs: 0 };
}

const META: ForecastMeta = { source: '', modelRunUtcMs: null, fetchedAtMs: 0, coverageStartUtcMs: null, coverageEndUtcMs: null, attribution: '' };

function input(
  over: Partial<ScoreInput> & { avoid: AvoidKind[]; depart?: number; window?: [number, number]; step?: number; daylightOnly?: boolean },
): ScoreInput {
  const r = over.route ?? route();
  const p = over.plan ?? plan(over.depart ?? T0 + 9 * H);
  const n = buildTimeline(p, r).samples.length;
  const request: OptimizeRequest = {
    avoid: over.avoid,
    windowStartUtcMs: (over.window ?? [T0, T0 + 12 * H])[0],
    windowEndUtcMs: (over.window ?? [T0, T0 + 12 * H])[1],
    stepMinutes: over.step ?? 60,
    ...(over.daylightOnly != null ? { daylightOnly: over.daylightOnly } : {}),
  };
  return {
    plan: p,
    route: r,
    forecasts: over.forecasts ?? Array.from({ length: n }, () => forecast()),
    meta: META,
    elevation: over.elevation ?? null,
    traffic: over.traffic ?? null,
    request,
    unavailable: over.unavailable,
  };
}

/** Forecasts with an edit applied only at the given sample indices. */
function forecastsWith(n: number, at: number[], edit: (s: HourlySeries) => void, hours = 72): PointForecast[] {
  return Array.from({ length: n }, (_, i) => forecast(hours, at.includes(i) ? edit : undefined));
}

const hoursAfterT0 = (ms: number) => (ms - T0) / H;

describe('candidateDepartures', () => {
  const req = (a: number, b: number, stepMinutes: number): OptimizeRequest => ({ avoid: [], windowStartUtcMs: a, windowEndUtcMs: b, stepMinutes });
  it('steps from window start to window end inclusive', () => {
    expect(candidateDepartures(req(T0, T0 + 3 * H, 60))).toEqual([T0, T0 + H, T0 + 2 * H, T0 + 3 * H]);
    expect(candidateDepartures(req(T0, T0 + 100 * MIN, 30))).toEqual([T0, T0 + 30 * MIN, T0 + 60 * MIN, T0 + 90 * MIN]);
    expect(candidateDepartures(req(T0, T0 + 24 * H, 15))).toHaveLength(97);
  });
  it('handles empty, reversed and absurd requests', () => {
    expect(candidateDepartures(req(T0, T0, 60))).toEqual([T0]);
    expect(candidateDepartures(req(T0, T0 - H, 60))).toEqual([T0]);
    expect(candidateDepartures(req(T0, T0 + H, 0))).toHaveLength(13); // step clamped to 5 min
    const many = candidateDepartures(req(T0, T0 + 30 * 24 * H, 5));
    expect(many.length).toBeLessThanOrEqual(400);
    expect(many[0]).toBe(T0);
    expect(many[1] - many[0]).toBe(many[2] - many[1]);
    expect(candidateDepartures(req(NaN, T0, 60))).toEqual([]);
  });
});

describe('scoreDepartures: timing', () => {
  it('shifting the timeline matches rebuilding it for each departure, stops included', () => {
    const r = route(400, [200]);
    const p = plan(T0 + 9 * H, { waypoints: [{ id: 'w', place: { label: 'W', lat: 39.8, lng: -122 }, stopMinutes: 45 }], speedFactor: 0.85 });
    const res = scoreDepartures(input({ avoid: ['wind'], route: r, plan: p }));
    for (const c of res.candidates) {
      expect(c.arriveUtcMs).toBe(buildTimeline({ ...p, departureUtcMs: c.departureUtcMs }, r).arriveUtcMs);
    }
    expect(res.current.departureUtcMs).toBe(p.departureUtcMs);
    expect(res.candidates.map((c) => c.departureUtcMs)).toEqual(candidateDepartures(res.request));
  });
});

describe('scoreDepartures: wind', () => {
  // Severe gusts (80 km/h = 50 mph) at samples 6..10 (150 to 250 km, reached 1.5 to 2.5 h after departure)
  // from hour 10 to hour 14. The series ramps up between hours 9 and 10, so only arriving by hour 9 is clean.
  const windy = forecastsWith(17, [6, 7, 8, 9, 10], (s) => {
    for (let h = 10; h <= 14; h++) s.gustKph[h] = 80;
  });

  it('picks the nearest departure that dodges the event', () => {
    const res = scoreDepartures(input({ avoid: ['wind'], forecasts: windy, depart: T0 + 9 * H }));
    const best = res.candidates[res.ranked[0]];
    expect(best.total).toBe(0);
    expect(hoursAfterT0(best.departureUtcMs)).toBe(6); // 6 + 2.5 h = 8.5, before the ramp; 7 would arrive at 9.5
    expect(best.byKind.wind!.detail).toBe('No gusts over 25 mph');
    expect(best.byKind.wind!.worst).toBeUndefined();
    // equally clean earlier departures follow, nearest to the current departure first
    expect(res.ranked.slice(0, 4).map((i) => hoursAfterT0(res.candidates[i].departureUtcMs))).toEqual([6, 5, 4, 3]);
    expect(res.candidates.filter((c) => c.total === 0)).toHaveLength(7);
  });

  it('scores the current departure, with minutes, a detail line and a jump target', () => {
    const res = scoreDepartures(input({ avoid: ['wind'], forecasts: windy, depart: T0 + 9 * H }));
    const w = res.current.byKind.wind!;
    // 5 samples x 15 min of driving each, all severe: 75 min x 4
    expect(w.minutes).toBe(75);
    expect(w.penalty).toBeCloseTo(75 * OPTIMIZE_WEIGHTS.level[3]);
    expect(res.current.total).toBeCloseTo(w.penalty);
    expect(w.detail).toBe('1 h 15 min of strong wind, 1 h 15 min of it severe, peak gust 50 mph near mi 93');
    expect(w.worst).toEqual({ utcMs: T0 + 10.5 * H, distM: 150_000, label: 'Gusts 50 mph' });
    expect(res.current.coverage).toBe('full');
    // the worst candidate in the window is ranked last
    expect(res.candidates[res.ranked[res.ranked.length - 1]].total).toBeCloseTo(300);
  });

  it('weights severity so a severe hour outranks three watch-level hours', () => {
    const [, watch, caution, severe] = OPTIMIZE_WEIGHTS.level;
    expect(severe * 60).toBeGreaterThan(watch * 180);
    expect(severe * 60).toBeGreaterThan(caution * 180);
    // watch-level gusts (45 km/h) along the whole route all day, plus the severe patch above
    const both = forecastsWith(17, [6, 7, 8, 9, 10], (s) => {
      for (let h = 10; h <= 14; h++) s.gustKph[h] = 80;
    }).map((f, i) => {
      if (![6, 7, 8, 9, 10].includes(i)) f.series.gustKph.fill(45);
      return f;
    });
    const res = scoreDepartures(input({ avoid: ['wind'], forecasts: both, depart: T0 + 9 * H }));
    const at = (h: number) => res.candidates.find((c) => hoursAfterT0(c.departureUtcMs) === h)!;
    // 12 samples x 15 min minus the two half-weighted ends = 165 min at watch level
    expect(at(2).byKind.wind!.penalty).toBeCloseTo(165 * watch);
    expect(at(9).byKind.wind!.penalty).toBeCloseTo(165 * watch + 75 * severe);
    expect(hoursAfterT0(res.candidates[res.ranked[0]].departureUtcMs)).toBe(6);
  });

  it('counts a crosswind more than the same gust from ahead', () => {
    const gusty = (dir: number) => forecastsWith(17, [8], (s) => { s.gustKph.fill(50); s.windDirDeg.fill(dir); });
    const head = scoreDepartures(input({ avoid: ['wind'], forecasts: gusty(0) })).current.byKind.wind!;
    const beam = scoreDepartures(input({ avoid: ['wind'], forecasts: gusty(270) })).current.byKind.wind!;
    expect(head.penalty).toBeCloseTo(15 * 0.25); // 31 mph gust: watch
    expect(beam.penalty).toBeCloseTo(15 * 1); // 31 mph on the beam: caution
    expect(beam.worst!.label).toBe('Crosswind gusts 31 mph');
  });
});

describe('scoreDepartures: rain, ice, fog', () => {
  it('scores rain by intensity, tempers light rain by probability, and leaves snow to the ice kind', () => {
    const fc = forecastsWith(17, [4], (s) => {
      s.precipMm[11] = 8; // heavy: caution
      s.precipMm[5] = 1; // light
      s.precipProbPct[5] = 40;
      s.precipMm[20] = 3; // falls as snow
      s.snowfallCm[20] = 2;
      s.tempC[20] = -1;
    });
    // sample 4 is reached 1 h after departure; precipitation is the bucket ending at each hour
    const res = scoreDepartures(input({ avoid: ['rain', 'ice'], forecasts: fc, window: [T0, T0 + 24 * H] }));
    const at = (h: number) => res.candidates.find((c) => hoursAfterT0(c.departureUtcMs) === h)!;
    expect(at(10).byKind.rain!.penalty).toBeCloseTo(15 * 1);
    expect(at(10).byKind.rain!.detail).toBe('15 min of rain, heaviest 0.3 in/h near mi 62');
    expect(at(4).byKind.rain!.penalty).toBeCloseTo(15 * OPTIMIZE_WEIGHTS.lightRain * 0.4);
    expect(at(4).byKind.rain!.worst!.label).toBe('Light rain');
    expect(at(19).byKind.rain!.penalty).toBe(0);
    expect(at(19).byKind.ice!.penalty).toBeCloseTo(15 * 1); // 2 cm/h snow and precipitation below freezing: caution
    expect(at(19).byKind.ice!.detail).toMatch(/^15 min of snow or ice risk; worst: .+ near mi 62$/);
    expect(at(19).total).toBeCloseTo(15);
    expect(at(0).total).toBe(0);
    expect(at(0).byKind.rain!.detail).toBe('No rain');
    expect(at(0).byKind.ice!.detail).toBe('No snow or ice');
  });

  it('scores fog from visibility and from fog weather codes', () => {
    const fc = forecastsWith(17, [4], (s) => {
      s.visibilityM[6] = 150; // severe
      s.weatherCode[6] = 45;
      s.weatherCode[12] = 45; // code only, visibility still high: watch
    });
    const res = scoreDepartures(input({ avoid: ['fog'], forecasts: fc }));
    const at = (h: number) => res.candidates.find((c) => hoursAfterT0(c.departureUtcMs) === h)!;
    expect(at(5).byKind.fog!.penalty).toBeCloseTo(15 * 4);
    expect(at(5).byKind.fog!.detail).toBe('15 min of fog, 15 min of it severe, visibility down to under 0.1 mi near mi 62');
    expect(at(11).byKind.fog!.penalty).toBeCloseTo(15 * 0.25);
    expect(at(11).byKind.fog!.worst!.label).toBe('Fog');
    expect(at(8).byKind.fog!.penalty).toBe(0);
    // only the selected kind is scored
    expect(Object.keys(at(5).byKind)).toEqual(['fog']);
  });
});

describe('scoreDepartures: night grades', () => {
  const seg = (kind: 'climb' | 'descent', startKm: number, endKm: number, pct: number): GradeSegment => ({
    kind,
    startDistM: startKm * 1000,
    endDistM: endKm * 1000,
    avgGradePct: kind === 'descent' ? -pct : pct,
    maxGradePct: pct,
    elevChangeM: ((endKm - startKm) * 1000 * (kind === 'descent' ? -pct : pct)) / 100,
    peakElevM: 1200,
    lat: 38 + (startKm + endKm) / 2 / 111.2,
    lng: -122,
  });
  const elevation = (segments: GradeSegment[]): ElevationProfile => ({ distM: [], elevM: [], spacingM: 500, segments, source: 'test', note: 'DEM caveat.', fetchedAtMs: 0 });
  // one 10 km, 6 % descent 200 to 210 km in: reached 2 h after departure, 6 min long
  const elev = elevation([seg('descent', 200, 210, 6)]);

  it('prefers a departure that puts the grade in daylight', () => {
    // current departure 3 am local: on the grade at 5 am, dark
    const res = scoreDepartures(input({ avoid: ['nightGrades'], elevation: elev, depart: T0 + 3 * H, window: [T0, T0 + 24 * H] }));
    const g = res.current.byKind.nightGrades!;
    expect(g.minutes).toBe(6);
    expect(g.penalty).toBeCloseTo(6 * (6 / 5) ** 2 * 1.5);
    expect(g.detail).toBe('6 min on 1 of 1 steep grades after dark; steepest 6% descent near mi 124');
    expect(g.worst).toEqual({ utcMs: T0 + 5 * H + 3 * MIN, distM: 205_000, label: '6% descent in the dark' });
    for (const c of res.candidates) {
      const mid = c.departureUtcMs + 2 * H + 3 * MIN;
      const lat = elev.segments[0].lat;
      if (isDark(mid - 3 * MIN, lat, -122) && isDark(mid + 3 * MIN, lat, -122)) expect(c.byKind.nightGrades!.penalty).toBeGreaterThan(0);
      if (!isDark(mid - 3 * MIN, lat, -122) && !isDark(mid + 3 * MIN, lat, -122)) expect(c.byKind.nightGrades!.penalty).toBe(0);
    }
    // nearest clean departure after 3 am: on the grade at about 6:30 am (civil dawn is about 6:20 in mid November at 40 N)
    const best = res.candidates[res.ranked[0]];
    expect(best.total).toBe(0);
    expect(hoursAfterT0(best.departureUtcMs)).toBe(5);
    expect(best.byKind.nightGrades!.detail).toBe('All 1 steep grades in daylight');
    expect(res.candidates.find((c) => hoursAfterT0(c.departureUtcMs) === 10)!.total).toBe(0);
    expect(res.candidates.find((c) => hoursAfterT0(c.departureUtcMs) === 20)!.total).toBeGreaterThan(0);
    expect(best.coverage).toBe('full'); // no weather kind selected: forecast coverage is not a factor
    expect(res.notes).toEqual(['Score: minutes of rough conditions, weighted by severity. Lower is better.']);
  });

  it('weights descents above climbs and steeper above gentler', () => {
    const night = T0; // midnight departure, everything in the dark
    const score = (s: GradeSegment) =>
      scoreDepartures(input({ avoid: ['nightGrades'], elevation: elevation([s]), depart: night })).current.byKind.nightGrades!.penalty;
    expect(score(seg('descent', 100, 110, 6))).toBeCloseTo(score(seg('climb', 100, 110, 6)) * 1.5);
    expect(score(seg('climb', 100, 110, 7))).toBeGreaterThan(score(seg('climb', 100, 110, 5)) * 1.9);
    expect(score(seg('climb', 100, 110, 5))).toBeCloseTo(6); // 6 min at 5 %: caution-equivalent
  });

  it('is unavailable without elevation, and reports a route with no grades plainly', () => {
    const res = scoreDepartures(input({ avoid: ['nightGrades', 'wind'] }));
    expect(res.unavailable.nightGrades).toBe('No elevation data.');
    expect(res.current.byKind.nightGrades).toBeUndefined();
    expect(res.current.byKind.wind).toBeDefined();
    const given = scoreDepartures(input({ avoid: ['nightGrades'], elevation: elev, unavailable: { nightGrades: 'Elevation fetch failed: tiles down.' } }));
    expect(given.unavailable.nightGrades).toBe('Elevation fetch failed: tiles down.');
    expect(given.current.byKind).toEqual({});
    const flat = scoreDepartures(input({ avoid: ['nightGrades'], elevation: elevation([]) }));
    expect(flat.current.byKind.nightGrades).toMatchObject({ penalty: 0, minutes: 0, detail: 'No sustained steep grades on this route' });
  });
});

describe('scoreDepartures: traffic', () => {
  /** [hour, travel minutes, provider free-flow minutes] */
  const profile = (pts: [number, number, number?][], status: TrafficProfile['status'] = 'ok'): TrafficProfile => ({
    points: pts.map(([h, travelMin, freeMin = 240]) => ({
      departureUtcMs: T0 + h * H,
      travelTimeS: travelMin * 60,
      noTrafficTravelTimeS: freeMin * 60,
      delayS: Math.max(0, travelMin - freeMin) * 60,
    })),
    status,
    note: 'profile note',
    fetchedAtMs: 0,
  });
  // Irregularly sampled; morning peak for an 8 am departure. At hour 6 the provider's free-flow time is
  // itself 15 min longer (another route), so its "delay" (5 min) hides most of the 20 extra minutes.
  const peak = profile([[4, 240], [6, 260, 255], [8, 290], [9, 270], [12, 240]]);

  it('interpolates by time between whatever departures were sampled, nearest outside them', () => {
    expect(trafficTravelTimeAt(peak, T0 + 7 * H)).toBe(275 * 60);
    expect(trafficTravelTimeAt(peak, T0 + 8 * H)).toBe(290 * 60);
    expect(trafficTravelTimeAt(peak, T0 + 8.5 * H)).toBe(280 * 60);
    expect(trafficTravelTimeAt(peak, T0 + 10 * H)).toBe(260 * 60); // a third of the way from 9 to 12
    expect(trafficTravelTimeAt(peak, T0)).toBe(240 * 60);
    expect(trafficTravelTimeAt(peak, T0 + 30 * H)).toBe(240 * 60);
    expect(trafficTravelTimeAt(profile([[5, 250]]), T0 + 9 * H)).toBe(250 * 60);
    expect(trafficDelayAt(peak, T0 + 7 * H)).toBe(27.5 * 60);
  });

  it('scores extra drive time over the quickest sampled departure, not the provider delay', () => {
    const res = scoreDepartures(input({ avoid: ['traffic'], traffic: peak, depart: T0 + 8 * H, window: [T0 + 4 * H, T0 + 12 * H] }));
    expect(res.current.byKind.traffic).toEqual({
      penalty: 50 * OPTIMIZE_WEIGHTS.trafficPerExtraMinute,
      minutes: 50,
      detail: "About 50 min longer drive than the quickest departure (Sat 4:00 AM); provider's delay estimate 50 min",
    });
    const at = (h: number) => res.candidates.find((c) => hoursAfterT0(c.departureUtcMs) === h)!;
    expect(at(6).byKind.traffic).toMatchObject({
      minutes: 20,
      detail: "About 20 min longer drive than the quickest departure (Sat 4:00 AM); provider's delay estimate 5 min",
    });
    // 4 and 12 tie on penalty and on distance from the current departure: earlier first
    expect(res.ranked.map((i) => hoursAfterT0(res.candidates[i].departureUtcMs))).toEqual([4, 12, 5, 11, 6, 10, 9, 7, 8]);
    expect(at(4).byKind.traffic!.detail).toBe('As quick as the quickest departure checked (Sat 4:00 AM)');
    const out = scoreDepartures(input({ avoid: ['traffic'], traffic: peak, depart: T0 + 20 * H }));
    expect(out.current.byKind.traffic!.detail).toBe('As quick as the quickest departure checked (Sat 4:00 AM) (nearest departure checked)');
    const one = scoreDepartures(input({ avoid: ['traffic'], traffic: profile([[5, 250]]) }));
    expect(one.current.byKind.traffic).toMatchObject({ penalty: 0, detail: "Only one departure time was checked for traffic; provider's delay estimate 10 min (nearest departure checked)" });
  });

  it('is unavailable without a usable profile', () => {
    expect(scoreDepartures(input({ avoid: ['traffic'] })).unavailable.traffic).toBe('No traffic prediction.');
    expect(scoreDepartures(input({ avoid: ['traffic'], traffic: profile([], 'unavailable') })).unavailable.traffic).toBe('profile note');
    expect(scoreDepartures(input({ avoid: ['traffic'], traffic: profile([], 'partial') })).unavailable.traffic).toBe('profile note');
    const partial = scoreDepartures(input({ avoid: ['traffic'], traffic: profile([[4, 245], [12, 245]], 'partial') }));
    expect(partial.unavailable).toEqual({});
    expect(partial.notes).toEqual([
      'Score: minutes of rough conditions, weighted by severity. Lower is better.',
      'Traffic checked at 2 departure times; some could not be checked.',
    ]);
  });

  it('adds kinds together on one scale', () => {
    const windy = forecastsWith(17, [6, 7, 8, 9, 10], (s) => {
      for (let h = 10; h <= 14; h++) s.gustKph[h] = 80;
    });
    const res = scoreDepartures(input({ avoid: ['wind', 'traffic', 'wind'], forecasts: windy, traffic: peak, depart: T0 + 9 * H }));
    const at = (h: number) => res.candidates.find((c) => hoursAfterT0(c.departureUtcMs) === h)!;
    expect(at(9).total).toBeCloseTo(300 + 30 * 0.5); // wind once (duplicate kind ignored) + 30 min longer drive
    expect(at(6).total).toBeCloseTo(20 * 0.5); // no wind, 20 min longer drive
    expect(hoursAfterT0(res.candidates[res.ranked[0]].departureUtcMs)).toBe(4); // clean on both
    expect(Object.keys(at(9).byKind).sort()).toEqual(['traffic', 'wind']);
  });
});

describe('scoreDepartures: forecast coverage', () => {
  it('ranks fully covered departures first even when a partial one has a lower penalty', () => {
    // 20 hourly steps: covers T0 .. T0 + 19 h. Watch-level gusts everywhere, all the time.
    const fc = Array.from({ length: 17 }, () => forecast(20, (s) => s.gustKph.fill(45)));
    const res = scoreDepartures(input({ avoid: ['wind'], forecasts: fc, depart: T0 + 14 * H, window: [T0 + 12 * H, T0 + 22 * H] }));
    const cov = res.candidates.map((c) => c.coverage);
    // the 4 h trip must arrive by hour 19: departures 12..15 full, 16..19 partial, 20+ none
    expect(cov).toEqual(['full', 'full', 'full', 'full', 'partial', 'partial', 'partial', 'partial', 'none', 'none', 'none']);
    const order = res.ranked.map((i) => hoursAfterT0(res.candidates[i].departureUtcMs));
    expect(order.slice(0, 4).sort()).toEqual([12, 13, 14, 15]);
    expect(order[0]).toBe(14); // equal penalty: the current departure itself wins
    expect(order.slice(4, 8).sort()).toEqual([16, 17, 18, 19]);
    expect(order.slice(8).sort()).toEqual([20, 21, 22]);
    const partial = res.candidates[5];
    expect(partial.total).toBeLessThan(res.candidates[0].total); // lower penalty, still ranked after
    expect(partial.byKind.wind!.detail).toMatch(/\(forecast covers \d+ of 17 points\)$/);
    expect(res.candidates[9].byKind.wind).toMatchObject({ penalty: 0, detail: 'No forecast for this departure' });
    expect(res.notes).toHaveLength(1);
  });

  it('treats a failed forecast point as partial coverage, and no forecasts at all as unavailable', () => {
    const fc: (PointForecast | null)[] = Array.from({ length: 17 }, () => forecast());
    fc[3] = null;
    const res = scoreDepartures(input({ avoid: ['wind', 'fog'], forecasts: fc }));
    expect(res.candidates.every((c) => c.coverage === 'partial')).toBe(true);
    expect(res.current.byKind.wind!.detail).toBe('No gusts over 25 mph (forecast covers 16 of 17 points)');
    const none = scoreDepartures(input({ avoid: ['wind', 'fog'], forecasts: new Array(17).fill(null) }));
    expect(Object.keys(none.unavailable).sort()).toEqual(['fog', 'wind']);
    expect(none.current.byKind).toEqual({});
    expect(none.current.total).toBe(0);
  });
});

describe('scoreDepartures: performance', () => {
  it('scores 150 departures over a 71-sample route with every kind in well under a second', () => {
    const r = route(1750);
    const p = plan(T0 + 6 * H);
    const n = buildTimeline(p, r).samples.length;
    expect(n).toBe(71);
    const fc = Array.from({ length: n }, (_, i) =>
      forecast(240, (s) => {
        for (let h = 0; h < 240; h++) {
          s.gustKph[h] = 30 + 30 * Math.sin(h / 5 + i / 7);
          s.precipMm[h] = Math.max(0, 4 * Math.sin(h / 9 + i / 3));
          s.visibilityM[h] = 500 + 12000 * Math.abs(Math.cos(h / 11 + i));
        }
      }),
    );
    const segments = Array.from({ length: 9 }, (_, k): GradeSegment => ({
      kind: k % 2 ? 'descent' : 'climb', startDistM: (150 + k * 170) * 1000, endDistM: (156 + k * 170) * 1000, avgGradePct: k % 2 ? -5.5 : 5.5,
      maxGradePct: 6, elevChangeM: 330, peakElevM: 1200, lat: 38 + (153 + k * 170) / 111.2, lng: -122,
    }));
    const inp: ScoreInput = {
      plan: p,
      route: r,
      forecasts: fc,
      meta: META,
      elevation: { distM: [], elevM: [], spacingM: 500, segments, source: '', note: '', fetchedAtMs: 0 },
      traffic: { points: [0, 6, 12, 18, 24].map((h) => ({ departureUtcMs: T0 + h * H, travelTimeS: 0, noTrafficTravelTimeS: 0, delayS: h * 100 })), status: 'ok', note: '', fetchedAtMs: 0 },
      request: { avoid: ['wind', 'rain', 'ice', 'fog', 'nightGrades', 'traffic'], windowStartUtcMs: T0, windowEndUtcMs: T0 + 149 * 30 * MIN, stepMinutes: 30 },
    };
    scoreDepartures(inp); // warm up
    const t = performance.now();
    const res = scoreDepartures(inp);
    const ms = performance.now() - t;
    expect(res.candidates).toHaveLength(150);
    expect(res.ranked).toHaveLength(150);
    expect(new Set(res.ranked).size).toBe(150);
    expect(ms).toBeLessThan(250);
    console.log(`scoreDepartures: 150 candidates x ${n} samples x 6 kinds in ${ms.toFixed(1)} ms`);
  });
});

describe('driving days', () => {
  it('builds each candidate its own timeline: departures in the dark all wait for first light', () => {
    const days = { daylightOnly: true, maxDriveHours: null, startMinutes: 480 };
    const r = route();
    const res = scoreDepartures(
      input({ avoid: ['wind'], route: r, plan: plan(T0 + 2 * H, { days }), window: [T0 + 1 * H, T0 + 4 * H], step: 60 }),
    );
    // 1 AM to 4 AM PST: all dark, so all leave at dawn and arrive together.
    const arrivals = new Set(res.candidates.map((c) => c.arriveUtcMs));
    expect(res.candidates).toHaveLength(4);
    expect(arrivals.size).toBe(1);
    const dawn = buildTimeline(plan(T0 + 1 * H, { days }), r).stops[0].departUtcMs;
    expect([...arrivals][0]).toBeCloseTo(dawn + r.durationS * 1000, -3);
    // A 4-hour drive at 1 AM without the daylight rule arrives at 5 AM.
    const plain = scoreDepartures(input({ avoid: ['wind'], route: r, plan: plan(T0 + 2 * H), window: [T0 + 1 * H, T0 + 1 * H] }));
    expect(plain.candidates[0].arriveUtcMs).toBe(T0 + 5 * H);
  });
});

describe('daylight-only search', () => {
  const r = route();
  it('the request can switch daylight-only on for a plan that drives at night', () => {
    const res = scoreDepartures(input({ avoid: ['wind'], route: r, plan: plan(T0 + 2 * H), window: [T0 + 1 * H, T0 + 4 * H], daylightOnly: true }));
    expect(new Set(res.candidates.map((c) => c.arriveUtcMs)).size).toBe(1);
    for (const c of res.candidates) {
      expect(c.nights).toBe(1);
      expect(c.rollsUtcMs).toBeGreaterThan(T0 + 6 * H); // civil dawn, around 6:30 AM PST
      expect(isDark(c.rollsUtcMs!, 38, -122)).toBe(false);
    }
    // The current departure is scored under the same rule.
    expect(res.current.rollsUtcMs).toBe(res.candidates[0].rollsUtcMs);
  });

  it('and off for a plan that drives in daylight only', () => {
    const days = { daylightOnly: true, maxDriveHours: null, startMinutes: 480 };
    const res = scoreDepartures(
      input({ avoid: ['wind'], route: r, plan: plan(T0 + 2 * H, { days }), window: [T0 + 1 * H, T0 + 1 * H], daylightOnly: false }),
    );
    expect(res.candidates[0].arriveUtcMs).toBe(T0 + 5 * H);
    expect(res.candidates[0].nights).toBeUndefined();
    expect(res.candidates[0].rollsUtcMs).toBeUndefined();
  });

  it('of departures that drive the same trip, the one that waits least for first light ranks first', () => {
    // 1 AM to 4 AM all leave at dawn and score the same: 4 AM wins the tie, though 1 AM is closer to the plan's 2 AM.
    const res = scoreDepartures(input({ avoid: ['wind'], route: r, plan: plan(T0 + 2 * H), window: [T0 + 1 * H, T0 + 4 * H], daylightOnly: true }));
    expect(hoursAfterT0(res.candidates[res.ranked[0]].departureUtcMs)).toBe(4);
  });

  it('daytime departures are unchanged by it', () => {
    const on = scoreDepartures(input({ avoid: ['wind'], route: r, plan: plan(T0 + 9 * H), window: [T0 + 9 * H, T0 + 10 * H], daylightOnly: true }));
    const off = scoreDepartures(input({ avoid: ['wind'], route: r, plan: plan(T0 + 9 * H), window: [T0 + 9 * H, T0 + 10 * H] }));
    expect(on.candidates.map((c) => c.arriveUtcMs)).toEqual(off.candidates.map((c) => c.arriveUtcMs));
  });
});
