import { describe, expect, it } from 'vitest';
import type { RouteDirection } from '../../types';
import { OSRM_SD_BEND_PORTLAND, OSRM_SD_PORTLAND, TOMTOM_SD_BEND_PORTLAND, TOMTOM_SD_PORTLAND } from './__fixtures__/guidance';
import { type RawStep, coarseDirections, roadBase, signLabel } from './directions';
import { osrmRawSteps, parseOsrmResponse } from './osrm';
import { parseTomTomResponse, tomtomRawSteps } from './tomtom';

const MI = 1609.344;
/** [mile, kind, road, text] for compact comparison. */
const brief = (d: RouteDirection[]) => d.map((s) => [Math.round(s.distM / MI), s.kind, s.road, s.text]);
const SD = 'San Diego, California, US';
const BEND = 'Bend, Oregon, US';
const PDX = 'Portland, Oregon, US';

describe('signLabel', () => {
  it('normalises route numbers to US sign style', () => {
    expect(signLabel('I 5')).toBe('I-5');
    expect(signLabel('I 5 North')).toBe('I-5 N');
    expect(signLabel('I-805 N')).toBe('I-805 N');
    expect(signLabel('CA 99')).toBe('CA-99');
    expect(signLabel('CA-163 N')).toBe('CA-163 N');
    expect(signLabel('US 97')).toBe('US-97');
    expect(signLabel('OR 58 East')).toBe('OR-58 E');
    expect(signLabel('OR 99E')).toBe('OR-99E');
    expect(signLabel('I 5 Truck North')).toBe('I-5 Truck N');
    expect(signLabel(' US 30 w ')).toBe('US-30 W');
    // Not routes you follow, or not routes at all.
    expect(signLabel('US 99 Hist')).toBeNull();
    expect(signLabel('City Center')).toBeNull();
    expect(signLabel('South Weed Boulevard')).toBeNull();
    expect(signLabel('')).toBeNull();
    expect(roadBase('I-5 N')).toBe('I-5');
    expect(roadBase('I-5 Truck N')).toBe('I-5');
    expect(roadBase('OR-99E')).toBe('OR-99E');
  });
});

describe('TomTom guidance (real responses)', () => {
  it('San Diego to Portland: 45 instructions reduce to the highway changes', () => {
    expect(TOMTOM_SD_PORTLAND.instructions).toHaveLength(45);
    const d = coarseDirections(tomtomRawSteps(TOMTOM_SD_PORTLAND.instructions), TOMTOM_SD_PORTLAND.lengthInMeters, [SD, PDX]);
    expect(brief(d)).toEqual([
      [0, 'depart', null, 'Start on 4th Ave: local streets to CA-163 N'],
      [1, 'highway', 'CA-163 N', 'Take CA-163 N toward Escondido'],
      [7, 'exit', 'I-805 N', 'Take exit 7A for I-805 N toward Los Angeles'],
      [51, 'fork', 'I-5 N', 'Keep left for I-5 N toward Santa Ana'],
      [1080, 'exit', null, 'Leave I-5 N at exit 1A toward City Center; local streets to your destination'],
      [1082, 'arrive', null, 'Arrive at Portland, Oregon, US'],
    ]);
    // I-5 stays one step through 30 keep-left / keep-right / follow instructions and through its
    // concurrency with CA-99 and CA-16 around Sacramento.
    const i5 = d[3];
    expect(i5.lengthM / MI).toBeCloseTo(1029.8, 0);
    expect(i5.towards).toBe('Santa Ana');
    // Lengths chain exactly, and the list ends at the end of the route.
    d.forEach((s, k) => expect(s.lengthM).toBe(k + 1 < d.length ? d[k + 1].distM - s.distM : 0));
    expect(d[d.length - 1].distM).toBe(TOMTOM_SD_PORTLAND.lengthInMeters);
    expect(d.every((s) => s.legIndex === 0)).toBe(true);
    expect(d[2].lat).toBeCloseTo(32.8, 0);
    expect(d[2].lng).toBeCloseTo(-117.1, 0);
  });

  it('via Bend: the waypoint, US-97 and I-84 appear', () => {
    expect(TOMTOM_SD_BEND_PORTLAND.instructions).toHaveLength(74);
    const d = coarseDirections(tomtomRawSteps(TOMTOM_SD_BEND_PORTLAND.instructions), TOMTOM_SD_BEND_PORTLAND.lengthInMeters, [SD, BEND, PDX]);
    expect(brief(d)).toEqual([
      [0, 'depart', null, 'Start on 4th Ave: local streets to CA-163 N'],
      [1, 'highway', 'CA-163 N', 'Take CA-163 N toward Escondido'],
      [7, 'exit', 'I-805 N', 'Take exit 7A for I-805 N toward Los Angeles'],
      [51, 'fork', 'I-5 N', 'Keep left for I-5 N toward Santa Ana'],
      [731, 'exit', 'US-97 N', 'Take exit 747 for US-97 N toward Klamath Falls'],
      // The half mile of OR-372 into Bend is folded into the local streets.
      [938, 'exit', null, 'Leave US-97 N at exit 138 toward Mt Bachelor; local streets to the stop'],
      [939, 'waypoint', null, 'Arrive at Bend, Oregon, US'],
      [939, 'other', null, 'Continue: local streets to US-97 N'],
      [940, 'highway', 'US-97 N', 'Take US-97 N toward Redmond'],
      [1084, 'exit', null, 'Leave US-97 N; local streets to I-84 W'],
      [1089, 'highway', 'I-84 W', 'Take I-84 W toward Portland'],
      [1103, 'exit', null, 'Leave I-84 W toward Salem; local streets to your destination'],
      [1105, 'arrive', null, 'Arrive at Portland, Oregon, US'],
    ]);
    expect(d.map((s) => s.legIndex)).toEqual([0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1]);
  });
});

describe('OSRM steps (real responses)', () => {
  it('San Diego to Portland: I-5 the whole way, with the direction taken from the on-ramp sign', () => {
    expect(OSRM_SD_PORTLAND.legs[0].steps).toHaveLength(27);
    const d = coarseDirections(osrmRawSteps(OSRM_SD_PORTLAND.legs), OSRM_SD_PORTLAND.distance, [SD, PDX]);
    expect(brief(d)).toEqual([
      [0, 'depart', null, 'Start on East Broadway: local streets to I-5 N'],
      [1, 'highway', 'I-5 N', 'Take I-5 N toward Los Angeles'],
      // The "I 5 Truck" bypass at exit 161A and the "US 99 Hist" overlap do not count as leaving I-5,
      // and 0.2 mi of I-405 before the off-ramp is part of getting off.
      [1080, 'exit', null, 'Leave I-5 N at exit 299B toward City Center; local streets to your destination'],
      [1082, 'arrive', null, 'Arrive at Portland, Oregon, US'],
    ]);
    expect(d[1].lengthM / MI).toBeCloseTo(1079.8, 0);
  });

  it('via Bend: US-97, US-20 through Sisters as one step, OR-22, back to I-5', () => {
    const d = coarseDirections(osrmRawSteps(OSRM_SD_BEND_PORTLAND.legs), OSRM_SD_BEND_PORTLAND.distance, [SD, BEND, PDX]);
    expect(brief(d)).toEqual([
      [0, 'depart', null, 'Start on East Broadway: local streets to I-5 N'],
      [1, 'highway', 'I-5 N', 'Take I-5 N toward Los Angeles'],
      [731, 'exit', 'US-97', 'Take exit 747 for US-97 toward South Weed Boulevard, Klamath Falls'],
      [938, 'exit', null, 'Leave US-97 toward Downtown Bend, Mount Bachelor; local streets to the stop'],
      [939, 'waypoint', null, 'Arrive at Bend, Oregon, US'],
      [939, 'other', null, 'Continue: local streets to US-20'],
      [940, 'highway', 'US-20', 'Take US-20'],
      [987, 'fork', 'OR-22', 'Keep right for OR-22'],
      [1067, 'exit', 'I-5 N', 'Take exit 1B for I-5 N toward Portland'],
      [1113, 'exit', null, 'Leave I-5 N at exit 299B toward City Center; local streets to your destination'],
      [1114, 'arrive', null, 'Arrive at Portland, Oregon, US'],
    ]);
    expect(d.map((s) => s.legIndex)).toEqual([0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1]);
  });

  it('parseOsrmResponse attaches directions whose distances match the route legs', () => {
    // Rebuild a minimal valid response around the real steps: straight-line geometry with one segment per step.
    const leg = OSRM_SD_PORTLAND.legs[0];
    const coords = [...leg.steps.map((s) => s.maneuver.location)];
    const segDist = leg.steps.slice(0, -1).map((s) => s.distance);
    const json = {
      code: 'Ok',
      routes: [
        {
          distance: leg.distance,
          duration: leg.duration,
          geometry: { coordinates: coords },
          legs: [{ ...leg, annotation: { distance: segDist, duration: segDist.map((m) => m / 25) } }],
        },
      ],
    };
    const r = parseOsrmResponse(json, 0, [SD, PDX]);
    expect(r.directions).toHaveLength(4);
    expect(r.directions![3].distM).toBeCloseTo(r.distanceM, 0);
    expect(r.directions![3].distM).toBeCloseTo(r.legs[0].cumDistM[r.legs[0].cumDistM.length - 1], 0);
    // No steps (an older cached response, or steps=false): the route still parses, without directions.
    const noSteps = structuredClone(json) as any;
    delete noSteps.routes[0].legs[0].steps;
    const plain = parseOsrmResponse(noSteps);
    expect(plain.directions).toBeUndefined();
    expect(plain.distanceM).toBeCloseTo(r.distanceM, 0);
    // Garbage steps must not fail the route either.
    const junk = structuredClone(json) as any;
    junk.routes[0].legs[0].steps = [{ maneuver: null }, 'nope', { distance: 'x' }];
    expect(parseOsrmResponse(junk).directions).toBeUndefined();
  });
});

describe('parseTomTomResponse', () => {
  const point = (lat: number) => ({ latitude: lat, longitude: -117 });
  const base = {
    routes: [
      {
        summary: { lengthInMeters: 100_000, travelTimeInSeconds: 3600, departureTime: '2026-11-20T22:00:00-08:00' },
        legs: [{ summary: { lengthInMeters: 100_000, travelTimeInSeconds: 3600 }, points: [point(33), point(33.45), point(33.9)] }],
      },
    ],
  };
  const dep = Date.parse('2026-11-20T22:00:00-08:00');

  it('attaches directions when guidance is present and omits them when it is not', () => {
    const withGuidance = structuredClone(base) as any;
    withGuidance.routes[0].guidance = {
      instructions: [
        { routeOffsetInMeters: 0, point: point(33), instructionType: 'LOCATION_DEPARTURE', street: 'Main St', maneuver: 'DEPART' },
        { routeOffsetInMeters: 900, point: point(33.01), instructionType: 'ROAD_CHANGE', roadNumbers: ['I-15 N'], signpostText: 'Riverside', maneuver: 'ENTER_FREEWAY' },
        { routeOffsetInMeters: 40_000, point: point(33.4), instructionType: 'TURN', roadNumbers: ['I-15 N'], maneuver: 'KEEP_LEFT' },
        { routeOffsetInMeters: 99_000, point: point(33.89), instructionType: 'TURN', street: 'Oak Ave', exitNumber: '12', maneuver: 'MOTORWAY_EXIT_RIGHT' },
        { routeOffsetInMeters: 100_000, point: point(33.9), instructionType: 'LOCATION_ARRIVAL', maneuver: 'ARRIVE' },
      ],
    };
    const r = parseTomTomResponse(withGuidance, dep, 0, ['Home', 'Riverside, California, US']);
    expect(r.directions!.map((s) => [s.distM, s.kind, s.road, s.text, s.lengthM])).toEqual([
      [0, 'depart', null, 'Start on Main St: local streets to I-15 N', 900],
      [900, 'highway', 'I-15 N', 'Take I-15 N toward Riverside', 98_100],
      [99_000, 'exit', null, 'Leave I-15 N at exit 12; local streets to your destination', 1000],
      [100_000, 'arrive', null, 'Arrive at Riverside, California, US', 0],
    ]);

    expect(parseTomTomResponse(base, dep).directions).toBeUndefined();
    const broken = structuredClone(base) as any;
    broken.routes[0].guidance = { instructions: [{ nonsense: true }, null, { routeOffsetInMeters: 5 }] };
    const r2 = parseTomTomResponse(broken, dep);
    expect(r2.directions).toBeUndefined();
    expect(r2.distanceM).toBe(100_000);
  });
});

describe('coarseDirections edge cases', () => {
  const step = (distKm: number, over: Partial<RawStep> = {}): RawStep => ({
    distM: distKm * 1000,
    lat: 40 + distKm / 111,
    lng: -120,
    legIndex: 0,
    type: 'maneuver',
    roads: [],
    street: null,
    towards: null,
    exit: null,
    via: 'turn',
    ...over,
  });

  it('a trip that starts and ends on the highway', () => {
    const d = coarseDirections(
      [step(0, { type: 'depart', roads: ['US-97 N'], via: 'continue' }), step(50, { roads: ['US-97 N'], via: 'fork-left' }), step(120, { type: 'arrive' })],
      120_000,
    );
    expect(d.map((s) => [s.kind, s.text, s.lengthM])).toEqual([
      ['depart', 'Start on US-97 N', 120_000],
      ['arrive', 'Arrive at your destination', 0],
    ]);
  });

  it('concurrent routes: stays on the road it was on, and picks the biggest shield when joining', () => {
    const d = coarseDirections(
      [
        step(0, { type: 'depart', street: 'A St' }),
        step(1, { roads: ['CA-99 N', 'I-5 N'], via: 'merge' }),
        step(30, { roads: ['CA-99 N'], via: 'fork-right' }), // I-5 peels away: now on CA-99 only
        step(60, { roads: ['CA-99 N', 'CA-70 N'], via: 'fork-left' }),
        step(90, { type: 'arrive' }),
      ],
      90_000,
    );
    expect(d.map((s) => [s.kind, s.road])).toEqual([
      ['depart', null],
      ['highway', 'I-5 N'],
      ['fork', 'CA-99 N'],
      ['arrive', null],
    ]);
  });

  it('a short ramp between two highways is not a step, a real surface connection is', () => {
    const ramp = coarseDirections(
      [step(0, { type: 'depart', roads: ['I-5 N'] }), step(100, { via: 'exit', exit: '221' }), step(100.4, { roads: ['CA-58 E'], via: 'merge', towards: 'Bakersfield' }), step(150, { type: 'arrive' })],
      150_000,
    );
    expect(ramp.map((s) => s.text)).toEqual(['Start on I-5 N', 'Take CA-58 E toward Bakersfield', 'Arrive at your destination']);
    const surface = coarseDirections(
      [step(0, { type: 'depart', roads: ['I-5 N'] }), step(100, { via: 'exit', exit: '221' }), step(106, { roads: ['CA-58 E'], via: 'merge' }), step(150, { type: 'arrive' })],
      150_000,
    );
    expect(surface.map((s) => s.text)).toEqual(['Start on I-5 N', 'Leave I-5 N at exit 221; local streets to CA-58 E', 'Take CA-58 E', 'Arrive at your destination']);
  });

  it('returns nothing rather than half a list when guidance is unusable', () => {
    expect(coarseDirections([], 1000)).toEqual([]);
    expect(coarseDirections([step(0, { type: 'depart' })], 1000)).toEqual([]);
    expect(coarseDirections([step(0, { type: 'depart' }), step(5, { roads: ['I-5 N'] })], 9000)).toEqual([]); // no arrival
  });
});
