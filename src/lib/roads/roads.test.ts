import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LngLat, RouteLeg, RouteResult, TripPlan, TripTimeline } from '../../types';
import { buildTimeline } from '../timeline';
import { CALTRANS_CCTV, ODOT_CCTV } from './__fixtures__/cameraSamples';
import { ODOT_DMS_INVENTORY, ODOT_DMS_STATUS, ODOT_INCIDENTS, ODOT_RW_REPORTS } from './__fixtures__/odotSamples';
import {
  clearCaltransCache,
  districtsForRoute,
  matchCaltransItems,
  parseCameras,
  pacificToUtcMs,
  parseChainControls,
  parseLaneClosures,
  parseMessageSigns,
  parseWeatherStations,
  repairSensorTables,
} from './caltrans';
import { clearRoadConditionsCache, fetchRoadConditions, realignRoadConditions } from './index';
import { type CameraItem, type MatchedEvent, alignCameras, alignEvents, directionAgrees, matchCameras, normDir, routeIndex } from './match';
import {
  matchOdotItems,
  odotRoad,
  odotTimeToUtcMs,
  oregonBounds,
  parseOdotCameras,
  parseOdotIncidents,
  parseOdotRoadReports,
  parseOdotSigns,
  rows,
} from './odot';

const HOUR = 3_600_000;
const LNG = -122.3;
// Friday 2026-11-13 20:00 PST.
const NOW = Date.UTC(2026, 10, 14, 4, 0);
const DEPART = NOW + 2 * HOUR;

/** Straight line due north along LNG at 100 km/h, one vertex per km. 1 degree of latitude = 111.195 km. */
function northbound(fromLat: number, toLat: number, departureUtcMs = DEPART): TripTimeline {
  const km = Math.round((toLat - fromLat) * 111.195);
  const coords: LngLat[] = [];
  const cumDistM: number[] = [];
  const cumTimeS: number[] = [];
  for (let i = 0; i <= km; i++) {
    coords.push([LNG, fromLat + i / 111.195]);
    cumDistM.push(i * 1000);
    cumTimeS.push(i * 36);
  }
  const leg: RouteLeg = { coords, cumDistM, cumTimeS, distanceM: km * 1000, durationS: km * 36 };
  const route: RouteResult = {
    provider: 'osrm',
    trafficAware: false,
    timePrecision: 'segment',
    note: '',
    legs: [leg],
    distanceM: leg.distanceM,
    durationS: leg.durationS,
    fetchedAtMs: 0,
    attribution: '',
  };
  const plan: TripPlan = {
    origin: { label: 'A', lat: fromLat, lng: LNG },
    destination: { label: 'B', lat: toLat, lng: LNG },
    waypoints: [],
    departureUtcMs,
    speedFactor: 1,
  };
  return buildTimeline(plan, route);
}
/** Latitude of a point `km` along a northbound(40, ...) route, and a longitude `offM` metres east of it. */
const latAt = (km: number, fromLat = 40) => fromLat + km / 111.195;
const lngOff = (offM: number, lat = 40.5) => LNG + offM / (111_195 * Math.cos((lat * Math.PI) / 180));

/* ------------------------------------------------------------ fixtures */
/* Caltrans shapes are trimmed copies of live CWWP2 records (every value is a string). */

const loc = (route: string, direction: string, lat: number, lng: number, name = 'Somewhere') => ({
  district: '2',
  locationName: name,
  nearbyPlace: 'Town',
  longitude: String(lng),
  latitude: String(lat),
  direction,
  county: 'Shasta',
  route,
});

const cc = (index: string, status: string, l: ReturnType<typeof loc>, desc = 'Chains required.') => ({
  cc: {
    index,
    recordTimestamp: { recordDate: '2026-11-13', recordTime: '19:55:02' },
    location: l,
    inService: 'true',
    statusData: { statusTimestamp: { statusDate: '2026-11-13', statusTime: '18:30:00' }, status, statusDescription: desc },
  },
});

const cms = (index: string, lines: string[], l: ReturnType<typeof loc>, display = '1 Page (Normal)') => ({
  cms: {
    index,
    recordTimestamp: { recordDate: '2026-11-13', recordTime: '19:55:00' },
    location: l,
    inService: 'true',
    message: {
      messageTimestamp: { messageDate: 'Not Reported', messageTime: 'Not Reported' },
      display,
      phase1: { phase1Line1: lines[0] ?? '', phase1Line2: lines[1] ?? '', phase1Line3: lines[2] ?? '' },
      phase2: { phase2Line1: '', phase2Line2: '', phase2Line3: '' },
    },
  },
});

interface LcsOpts {
  id: string;
  route?: string;
  dir?: string;
  beginKm: number;
  endKm: number;
  offM?: number;
  startMs: number;
  endMs: number;
  facility?: string;
  type?: string;
  lanes?: string;
  total?: string;
  c1022?: boolean;
  c1098?: boolean;
  c1097?: boolean;
  indefinite?: boolean;
  delay?: string;
}
const lcs = (o: LcsOpts) => ({
  lcs: {
    index: o.id,
    recordTimestamp: { recordDate: '2026-11-13', recordTime: '19:58:01', recordEpoch: String(NOW / 1000 - 120) },
    location: {
      travelFlowDirection: o.dir ?? 'North',
      begin: {
        beginLocationName: `Exit ${o.beginKm}`,
        beginLongitude: String(lngOff(o.offM ?? 10)),
        beginLatitude: String(latAt(o.beginKm)),
        beginRoute: o.route ?? 'I-5',
      },
      end: {
        endLocationName: `Exit ${o.endKm}`,
        endLongitude: String(lngOff(o.offM ?? 10)),
        endLatitude: String(latAt(o.endKm)),
        endRoute: o.route ?? 'I-5',
      },
    },
    closure: {
      closureID: o.id,
      closureTimestamp: {
        closureStartDate: '',
        closureStartTime: '',
        closureStartEpoch: String(o.startMs / 1000),
        closureEndEpoch: String(o.endMs / 1000),
        isClosureEndIndefinite: o.indefinite ? 'true' : 'false',
      },
      facility: o.facility ?? 'Mainline',
      typeOfClosure: o.type ?? 'Lane',
      typeOfWork: 'Pavement Work',
      estimatedDelay: o.delay ?? '0',
      lanesClosed: o.lanes ?? '1',
      totalExistingLanes: o.total ?? '3',
      code1097: { isCode1097: o.c1097 ? 'true' : 'false' },
      code1098: { isCode1098: o.c1098 ? 'true' : 'false' },
      code1022: { isCode1022: o.c1022 ? 'true' : 'false' },
    },
  },
});

/* ---------------------------------------------------------------- tests */

describe('time and direction helpers', () => {
  it('converts Caltrans Pacific wall time to UTC across DST', () => {
    expect(pacificToUtcMs('2026-11-13', '21:23:02')).toBe(Date.UTC(2026, 10, 14, 5, 23, 2)); // PST, UTC-8
    expect(pacificToUtcMs('2026-07-04', '09:00:00')).toBe(Date.UTC(2026, 6, 4, 16, 0, 0)); // PDT, UTC-7
    expect(pacificToUtcMs('Not Reported', 'Not Reported')).toBeNull();
    expect(pacificToUtcMs('', '')).toBeNull();
  });

  it('matches the epoch Caltrans publishes next to its local closure times (live sample)', () => {
    // closureStartDate 2026-11-13, closureStartTime 07:01:00, closureStartEpoch 1794582060
    expect(pacificToUtcMs('2026-11-13', '07:01:00')).toBe(1794582060 * 1000);
  });

  it('reads ODOT xs:dateTime with or without an offset', () => {
    expect(odotTimeToUtcMs('2026-11-13T22:00:00-08:00')).toBe(Date.UTC(2026, 10, 14, 6));
    expect(odotTimeToUtcMs('2026-11-14T06:00:00Z')).toBe(Date.UTC(2026, 10, 14, 6));
    expect(odotTimeToUtcMs('2026-11-13T22:00:00')).toBe(Date.UTC(2026, 10, 14, 6)); // no offset: Pacific
    expect(odotTimeToUtcMs('2026-07-04T09:00:00.123')).toBe(Date.UTC(2026, 6, 4, 16));
    expect(odotTimeToUtcMs('')).toBeNull();
  });

  it('normalises directions and only rejects clearly opposite traffic', () => {
    expect(normDir('North')).toBe('NB');
    expect(normDir('sb')).toBe('SB');
    expect(normDir('North / South')).toBeNull();
    expect(normDir('')).toBeNull();
    expect(directionAgrees('NB', 350)).toBe(true);
    expect(directionAgrees('NB', 275)).toBe(true); // I-5 "North" heading west for a stretch
    expect(directionAgrees('SB', 350)).toBe(false);
    expect(directionAgrees(null, 350)).toBe(true);
    expect(odotRoad('I5')).toBe('I-5');
    expect(odotRoad('US97')).toBe('US-97');
    expect(odotRoad('OR99E')).toBe('OR-99E');
    expect(odotRoad('')).toBeNull();
  });
});

describe('route index', () => {
  const tl = northbound(40, 41);
  const idx = routeIndex(tl);

  it('projects points onto the line with distance along and off the route', () => {
    const p = idx.project(latAt(25.5), lngOff(120), 300)!;
    expect(p.distM).toBeCloseTo(25_500, -1);
    expect(p.offRouteM).toBeCloseTo(120, 0);
    expect(idx.project(latAt(25.5), lngOff(400), 300)).toBeNull();
    expect(idx.project(39.5, LNG, 300)).toBeNull();
    expect(idx.bearingAt(50_000, 20_000)).toBeCloseTo(0, 3);
    expect(routeIndex(tl)).toBe(idx); // cached per path
  });

  it('finds Caltrans districts and the Oregon part of a route from coordinates alone', () => {
    expect(districtsForRoute(routeIndex(northbound(40.6, 41.9)))).toEqual([2]); // Redding to Yreka on I-5
    expect(districtsForRoute(routeIndex(northbound(43, 44)))).toEqual([]);
    expect(oregonBounds(routeIndex(northbound(40, 41)))).toBeNull();
    const b = oregonBounds(routeIndex(northbound(41.5, 43)))!;
    expect(b[1]).toBeCloseTo(42.0, 1); // only the part north of the state line
    expect(b[3]).toBeCloseTo(43.0, 1);
    expect(b[0]).toBe(LNG);
  });
});

describe('Caltrans parsers', () => {
  it('chain controls: keeps controls in effect, drops R-0 and shifted records', () => {
    const json = {
      data: [
        cc('a', 'R-0', loc('I-5', 'North', 41, LNG), 'No chain controls are in effect at this time.'),
        cc('b', 'R-2', loc('I-5', 'North', 41.1, LNG, 'Black Butte Summit')),
        cc('c', '-118.1307759', loc('SR-2', 'East', 34.3, -118.1)), // live quirk: columns shifted
        cc('d', 'ROAD CLOSED', loc('SR-89', 'North', 41.2, -122.1, 'Dead Horse Summit'), 'Closed to traffic.'),
        cc('e', 'R-1', { ...loc('SR-36', 'East', 40.3, -121.6), latitude: '', longitude: '' }),
      ],
    };
    const evidence: { road: string | null }[] = [];
    const items = parseChainControls(json, evidence as never);
    expect(items.map((i) => [i.id, i.kind, i.severity])).toEqual([
      ['caltrans-cc-b', 'chainControl', 'major'],
      ['caltrans-cc-d', 'closure', 'closed'],
    ]);
    expect(items[0].title).toBe('Chain controls R-2: Black Butte Summit');
    expect(items[0].startUtcMs).toBeNull();
    expect(items[0].endUtcMs).toBeNull();
    expect(items[0].updatedUtcMs).toBe(Date.UTC(2026, 10, 14, 2, 30)); // 18:30 PST
    expect(items[1].title).toBe('Road closed: Dead Horse Summit');
    expect(evidence.map((e) => e.road)).toEqual(['I-5', 'I-5', 'SR-89']); // R-0 still proves the road
    expect(parseChainControls({ nope: true })).toEqual([]);
  });

  it('message signs: drops blank signs and travel times', () => {
    const json = {
      data: [
        cms('1', [], loc('I-5', 'North', 40.2, LNG), 'Blank'),
        cms('2', ['SACRAMENTO', '45 MIN'], loc('I-5', 'North', 40.3, LNG)),
        cms('3', ['I-5 CLOSED AT', 'OREGON BORDER', 'USE ALT ROUTE'], loc('I-5', 'North', 40.4, LNG, 'Mott Rd')),
        cms('4', ['CLICK IT', 'OR TICKET'], loc('I-5', 'North', 40.5, LNG)),
        cms('5', ['CHAINS REQUIRED', 'AHEAD'], loc('I-5', 'North', 40.6, LNG)),
        { cms: { index: '0', location: loc('', '', NaN, NaN), message: { display: 'Blank' } } },
      ],
    };
    const items = parseMessageSigns(json);
    expect(items.map((i) => [i.id, i.severity])).toEqual([
      ['caltrans-cms-2-3', 'major'],
      ['caltrans-cms-2-4', 'info'],
      ['caltrans-cms-2-5', 'minor'],
    ]);
    expect(items[0].title).toBe('Message sign: I-5 CLOSED AT OREGON BORDER USE ALT ROUTE');
    expect(items[0].kind).toBe('sign');
    expect(items[0].updatedUtcMs).toBe(Date.UTC(2026, 10, 14, 3, 55)); // falls back to the record time
  });

  it('lane closures: mainline only, live ones only, epoch times, severity from lanes', () => {
    const s = NOW + 3 * HOUR;
    const e = NOW + 9 * HOUR;
    const json = {
      data: [
        lcs({ id: 'lane', beginKm: 10, endKm: 14, startMs: s, endMs: e, lanes: '1', total: '3' }),
        lcs({ id: 'half', beginKm: 20, endKm: 22, startMs: s, endMs: e, lanes: '2, 3', total: '3', c1097: true }),
        lcs({ id: 'full', beginKm: 30, endKm: 33, startMs: s, endMs: e, type: 'Full', lanes: 'All' }),
        lcs({ id: 'ramp', beginKm: 40, endKm: 40, startMs: s, endMs: e, type: 'Full', facility: 'On Ramp', lanes: 'All' }),
        lcs({ id: 'cancelled', beginKm: 50, endKm: 52, startMs: s, endMs: e, c1022: true }),
        lcs({ id: 'pickedup', beginKm: 51, endKm: 52, startMs: NOW - 5 * HOUR, endMs: e, c1097: true, c1098: true }),
        lcs({ id: 'shoulder', beginKm: 60, endKm: 62, startMs: s, endMs: e, lanes: 'LShoulder, RShoulder' }),
        lcs({ id: 'ended', beginKm: 70, endKm: 72, startMs: NOW - 9 * HOUR, endMs: NOW - HOUR }),
        lcs({ id: 'longterm', beginKm: 80, endKm: 82, startMs: NOW - 99 * HOUR, endMs: NOW - 50 * HOUR, indefinite: true }),
      ],
    };
    const evidence: unknown[] = [];
    const items = parseLaneClosures(json, NOW, evidence as never);
    expect(items.map((i) => [i.id, i.kind, i.severity])).toEqual([
      ['caltrans-lcs-lane', 'laneClosure', 'minor'],
      ['caltrans-lcs-half', 'laneClosure', 'major'],
      ['caltrans-lcs-full', 'closure', 'closed'],
      ['caltrans-lcs-longterm', 'laneClosure', 'minor'],
    ]);
    expect(items[0].startUtcMs).toBe(s);
    expect(items[0].endUtcMs).toBe(e);
    expect(items[0].title).toBe('Lane closure: I-5 NB at Exit 10');
    expect(items[0].description).toBe(
      'Lane 1 of 3 closed for pavement work. From Exit 10 to Exit 14. Scheduled Fri, Nov 13 11:00 PM to Sat, Nov 14 5:00 AM Pacific.',
    );
    expect(items[1].description).toBe('Lanes 2, 3 of 3 closed for pavement work. From Exit 20 to Exit 22. Scheduled Fri, Nov 13 11:00 PM to Sat, Nov 14 5:00 AM Pacific.');
    expect(items[2].title).toBe('Full closure: I-5 NB at Exit 30');
    expect(items[3].endUtcMs).toBeNull();
    expect(items[3].title).toBe('Long-term lane closure: I-5 NB at Exit 80');
    expect(items[3].description).toMatch(/From Mon, Nov 9 5:00 PM until further notice, Pacific\.$/);
    expect(evidence).toHaveLength(18); // every record's two ends, including the ramp
  });

  it('long-term closure: a real I-5 record whose window runs Friday 6:59 AM to a Friday 6:59 AM 15 weeks later', () => {
    // District 6 lcs, index C5HA-0022-2026-11-13-06:59:00 (near the Grapevine), trimmed. Shown with
    // weekday and time only, its window reads "Fri 6:59 AM to Fri 6:59 AM" and looks like an instant.
    const json = {
      data: [
        {
          lcs: {
            index: 'C5HA-0022-2026-11-13-06:59:00',
            recordTimestamp: { recordDate: '2026-11-13', recordTime: '21:18:01', recordEpoch: '1794633481' },
            location: {
              travelFlowDirection: 'North',
              begin: { beginLocationName: '', beginNearbyPlace: 'Lebec', beginLongitude: '-118.884033', beginLatitude: '34.866872', beginRoute: 'I-5', beginPostmile: '4.200' },
              end: { endLocationName: '', endNearbyPlace: 'Lebec', endLongitude: '-118.8851', endLatitude: '34.8752', endRoute: 'I-5' },
            },
            closure: {
              closureID: 'C5HA',
              logNumber: '22',
              closureTimestamp: {
                closureStartDate: '2026-11-13',
                closureStartTime: '06:59:00',
                closureStartEpoch: '1794581940',
                closureEndDate: '2027-02-26',
                closureEndTime: '06:59:00',
                closureEndEpoch: '1803653940',
                isClosureEndIndefinite: 'false',
              },
              facility: 'Mainline',
              typeOfClosure: 'Lane',
              typeOfWork: 'Roadway Excavation',
              durationOfClosure: 'Long Term',
              estimatedDelay: 'Not Reported',
              lanesClosed: '4, RShoulder',
              totalExistingLanes: '4',
              code1097: { isCode1097: 'true', code1097Timestamp: { code1097Epoch: '1794584411' } },
              code1098: { isCode1098: 'false' },
              code1022: { isCode1022: 'false' },
            },
          },
        },
      ],
    };
    const [item] = parseLaneClosures(json, NOW);
    // The window is 15 weeks long, and the epochs agree with the Pacific wall-clock fields.
    expect(item.startUtcMs).toBe(Date.UTC(2026, 10, 13, 14, 59));
    expect(item.endUtcMs).toBe(Date.UTC(2027, 1, 26, 14, 59));
    expect(item.startUtcMs).toBe(pacificToUtcMs('2026-11-13', '06:59:00'));
    expect(item.endUtcMs).toBe(pacificToUtcMs('2027-02-26', '06:59:00'));
    expect(item.title).toBe('Long-term lane closure: I-5 NB near Lebec');
    expect(item.description).toBe(
      'Lanes 4, RShoulder of 4 closed for roadway excavation. From Fri, Nov 13, 2026 6:59 AM to Fri, Feb 26, 2027 6:59 AM Pacific.',
    );
    expect(item.severity).toBe('minor');

    // So it IS in effect for a Saturday 1:04 AM pass, and activeAtEta is derived from the same two fields.
    const tl = northbound(34, 35.5, Date.UTC(2026, 10, 14, 8, 0));
    const matched: MatchedEvent = {
      id: item.id, source: 'caltrans', kind: item.kind, title: item.title, description: item.description, road: item.road,
      direction: 'NB', lat: item.lat, lng: LNG, startUtcMs: item.startUtcMs, endUtcMs: item.endUtcMs, updatedUtcMs: null,
      severity: item.severity, distM: 96_000, offRouteM: 3, url: null,
    };
    const [ev] = alignEvents([matched], tl, NOW);
    expect(ev.activeAtEta).toBe(true);
    expect(ev.etaUtcMs).toBeGreaterThan(ev.startUtcMs!);
    expect(ev.etaUtcMs).toBeLessThan(ev.endUtcMs!);
    // Leaving after it is finally removed: no longer in effect, and too far off to be a near miss.
    expect(alignEvents([matched], northbound(34, 35.5, Date.UTC(2027, 1, 27, 8, 0)), NOW)).toEqual([]);
  });

  it('weather stations: NTCIP tenths, stale and silent stations dropped', () => {
    const station = (index: string, air: string, surface: string | null, gust: string, epoch: number) => ({
      rwis: {
        index,
        recordTimestamp: { recordDate: '2026-11-13', recordTime: '19:50:00', recordEpoch: String(epoch / 1000) },
        location: loc('I-5', 'South', 41.4, LNG, 'I-5 : Black Butte'),
        inService: 'true',
        rwisData: {
          windData: { essAvgWindSpeed: '45', essMaxWindGustSpeed: gust },
          temperatureData: { essTemperatureSensorTable: [{ essTemperatureSensorEntry: { essAirTemperature: air } }] },
          visibilityData: { essVisibility: '342' },
          pavementSensorData: {
            essPavementSensorTable: surface ? [{ essPavementSensorEntry: { essSurfaceTemperature: surface } }] : [],
          },
        },
      },
    });
    const json = {
      data: [
        station('1', '55', '100', '90', NOW - 10 * 60_000),
        station('2', '-22', '-15', '90', NOW - 10 * 60_000),
        station('3', '55', null, '200', NOW - 10 * 60_000),
        station('4', '55', null, '90', NOW - 5 * HOUR), // stale
        station('5', '1001', null, '65535', NOW - 10 * 60_000), // nothing reported... except wind
      ],
    };
    const items = parseWeatherStations(json, NOW);
    expect(items.map((i) => [i.id, i.severity])).toEqual([
      ['caltrans-rwis-2-1', 'info'],
      ['caltrans-rwis-2-2', 'minor'],
      ['caltrans-rwis-2-3', 'minor'],
      ['caltrans-rwis-2-5', 'info'],
    ]);
    // 5.5 C = 42 F, 10.0 C = 50 F, 4.5 m/s = 10 mph, 9.0 m/s = 20 mph
    expect(items[0].description).toBe('Air 42°F, road surface 50°F, wind 10 mph, gusts 20 mph. Measured at I-5 Black Butte.');
    expect(items[1].title).toBe('Road weather station: I-5 Black Butte (at or below freezing)');
    expect(items[2].description).toMatch(/gusts 45 mph/);
    expect(items[0].description).not.toMatch(/visib/i);
    expect(items[0].dirText).toBeNull();
    expect(items[0].updatedUtcMs).toBe(NOW - 10 * 60_000);
  });

  it('repairs the multi-sensor JSON that Caltrans emits without commas', () => {
    const broken =
      '{"data":[{"rwis":{"t":[{"essTemperatureSensorEntry":{"i":"1","essAirTemperature":"130"}\n   "essTemperatureSensorEntry":{"i":"2","essAirTemperature":"131"}}]}}]}';
    expect(() => JSON.parse(broken)).toThrow();
    expect(JSON.parse(repairSensorTables(broken)).data[0].rwis.t).toEqual([
      { essTemperatureSensorEntry: { i: '1', essAirTemperature: '130' } },
      { essTemperatureSensorEntry: { i: '2', essAirTemperature: '131' } },
    ]);
    const fine = '{"a":{"essFooEntry":{"x":"1"}},"b":2}';
    expect(repairSensorTables(fine)).toBe(fine);
  });
});

describe('matching to the route', () => {
  const tl = northbound(40, 41);
  const idx = routeIndex(tl);
  const s = NOW + HOUR;
  const e = NOW + 30 * HOUR;

  it('keeps items on the roads the trip follows and drops crossing roads and the opposite side', () => {
    const closures = parseLaneClosures(
      {
        data: [
          lcs({ id: 'ours', beginKm: 10, endKm: 14, startMs: s, endMs: e }),
          lcs({ id: 'opposite', dir: 'South', beginKm: 20, endKm: 24, startMs: s, endMs: e, offM: -15 }),
          // SR-44 crosses at km 30: one end sits on our line, the other 5 km east of it.
          {
            lcs: {
              ...lcs({ id: 'crossing', route: 'SR-44', dir: 'East', beginKm: 30, endKm: 30, startMs: s, endMs: e }).lcs,
              location: {
                travelFlowDirection: 'East',
                begin: { beginLocationName: 'I-5', beginLongitude: String(lngOff(40)), beginLatitude: String(latAt(30)), beginRoute: 'SR-44' },
                end: { endLocationName: 'Airport Rd', endLongitude: String(lngOff(5000)), endLatitude: String(latAt(30)), endRoute: 'SR-44' },
              },
            },
          },
          lcs({ id: 'parallel', route: 'SR-273', beginKm: 40, endKm: 44, startMs: s, endMs: e, offM: 900 }),
          lcs({ id: 'joins', beginKm: 99, endKm: 140, startMs: s, endMs: e }), // far end is beyond our destination
        ],
      },
      NOW,
    );
    const matched = matchCaltransItems(closures, idx);
    expect(matched.map((m) => m.id)).toEqual(['caltrans-lcs-ours', 'caltrans-lcs-joins']);
    const ours = matched[0];
    expect(ours).toMatchObject({ source: 'caltrans', road: 'I-5', direction: 'NB', offRouteM: 10 });
    expect(ours.distM).toBeCloseTo(10_000, -1);
    expect(ours.lat).toBeCloseTo(latAt(10), 5);
    expect(matched[1].distM).toBeCloseTo(99_000, -1);
  });

  it('a lone active item needs evidence that the trip follows its road', () => {
    const lone = parseChainControls({ data: [cc('x', 'R-2', loc('I-5', 'North', latAt(60), lngOff(20), 'Summit'))] });
    expect(matchCaltransItems(lone, idx)).toEqual([]); // could be a crossing road for all we know
    // Idle devices on the same road, spread along the route, settle it.
    const evidence = [10, 35, 80].map((km) => ({ road: 'I-5', lat: latAt(km), lng: lngOff(15) }));
    const matched = matchCaltransItems(lone, idx, evidence);
    expect(matched).toHaveLength(1);
    expect(matched[0]).toMatchObject({ kind: 'chainControl', severity: 'major', road: 'I-5', direction: 'NB' });
    // Evidence clustered at one interchange is what a crossing road looks like.
    const cluster = [59.8, 60, 60.3].map((km) => ({ road: 'I-5', lat: latAt(km), lng: lngOff(15) }));
    expect(matchCaltransItems(lone, idx, cluster)).toEqual([]);
  });
});

describe('alignment with the trip clock', () => {
  const base = (id: string, km: number, startUtcMs: number | null, endUtcMs: number | null, extra: Partial<MatchedEvent> = {}): MatchedEvent => ({
    id,
    source: 'caltrans',
    kind: startUtcMs == null && endUtcMs == null ? 'chainControl' : 'laneClosure',
    title: id,
    description: id,
    road: 'I-5',
    direction: 'NB',
    lat: latAt(km),
    lng: LNG,
    startUtcMs,
    endUtcMs,
    updatedUtcMs: null,
    severity: 'minor',
    distM: km * 1000,
    offRouteM: 5,
    url: null,
    ...extra,
  });
  // 100 km/h: km 50 is reached 30 min after departure.
  const tl = northbound(40, 41);
  const eta50 = DEPART + 0.5 * HOUR;

  it('scheduled items get true/false, current conditions get null, and the rest is dropped', () => {
    const pool = [
      base('current', 20, null, null),
      base('active', 50, eta50 - HOUR, eta50 + HOUR),
      base('starts-soon', 51.5, eta50 + HOUR, eta50 + 5 * HOUR), // near miss: starts within 2 h of passing
      base('much-later', 53, eta50 + 6 * HOUR, eta50 + 9 * HOUR),
      base('just-ended', 54.5, NOW - HOUR, eta50 - 20 * 60_000), // ended before we get there, but not yet
      base('over', 56, NOW - 9 * HOUR, NOW - HOUR), // ended in the past
      base('open-ended', 90, NOW - 99 * HOUR, null),
    ];
    const ev = alignEvents(pool, tl, NOW);
    expect(ev.map((e) => [e.id, e.activeAtEta])).toEqual([
      ['current', null],
      ['active', true],
      ['starts-soon', false],
      ['just-ended', false],
      ['open-ended', true],
    ]);
    expect(ev[1].etaUtcMs).toBeCloseTo(eta50, -2);
    expect(ev[1].sampleIndex).toBe(2); // samples every 25 km
    expect(ev.map((e) => e.distM)).toEqual([...ev.map((e) => e.distM)].sort((a, b) => a - b));
  });

  it('folds several scheduled entries at one spot into the one that matters', () => {
    const pool = [
      base('night-2', 50, eta50 + 20 * HOUR, eta50 + 21 * HOUR),
      base('lanes-12', 50, eta50 - HOUR, eta50 + HOUR, { severity: 'major' }),
      base('lanes-3', 50.1, eta50 - HOUR, eta50 + HOUR),
      base('soon', 50, eta50 + HOUR, eta50 + 2 * HOUR, { severity: 'closed', kind: 'closure' }),
      base('other-side', 50, eta50 - HOUR, eta50 + HOUR, { direction: 'SB' }),
    ];
    const ev = alignEvents(pool, tl, NOW);
    expect(ev.map((e) => e.id).sort()).toEqual(['lanes-12', 'other-side']);
    expect(ev.find((e) => e.id === 'lanes-12')!.description).toBe(
      'lanes-12 (+2 more here.)',
    );
  });

  it('caps a flood per source, keeping the most severe', () => {
    const pool = Array.from({ length: 200 }, (_, i) =>
      base(`e${i}`, i / 2, null, null, { severity: i % 50 === 0 ? 'closed' : i % 3 === 0 ? 'major' : 'info' }),
    );
    const ev = alignEvents(pool, tl, NOW);
    expect(ev).toHaveLength(80);
    expect(ev.filter((e) => e.severity === 'closed')).toHaveLength(4);
    expect(ev.filter((e) => e.severity === 'major')).toHaveLength(65);
    expect(ev.filter((e) => e.severity === 'info')).toHaveLength(11);
  });
});

describe('ODOT parsers (real TripCheck API records, trimmed)', () => {
  // The samples were fetched 2026-11-13 22:00 PST.
  const T = Date.UTC(2026, 10, 14, 6, 0);
  const byId = <X extends { id: string }>(items: X[], id: string): X => {
    const hit = items.find((i) => i.id === id);
    if (!hit) throw new Error(`no item ${id} in ${items.map((i) => i.id).join(', ')}`);
    return hit;
  };

  it('finds the row array in the live envelope', () => {
    expect(rows(ODOT_INCIDENTS, ['incidents'])).toHaveLength(10);
    expect(rows(ODOT_RW_REPORTS, ['road-weather-reports'])).toHaveLength(6);
    expect(rows(ODOT_DMS_STATUS, ['dmsItems'])).toHaveLength(9);
    expect(rows(ODOT_DMS_INVENTORY, ['dms-inventory-items'])).toHaveLength(9);
    expect(rows({ incidents: { incident: [{}, {}] } }, ['incidents', 'incident'])).toHaveLength(2); // XML-style nesting
    expect(rows([{}], ['incidents'])).toHaveLength(1);
    expect(rows({ 'error-msgs': [{ 'error-type': 'Bounds Errors' }] }, ['incidents'])).toEqual([]);
  });

  it('incidents: kind and severity from event type and impact id', () => {
    const evidence: unknown[] = [];
    const items = parseOdotIncidents(ODOT_INCIDENTS, T, evidence as never);
    expect(evidence).toHaveLength(10);
    expect(items.map((i) => [i.id, i.road, i.kind, i.severity])).toEqual([
      ['odot-inc-690736', 'I-5', 'roadwork', 'minor'], // RW, delay under 20 minutes, project through 2027
      ['odot-inc-831146', 'I-5', 'incident', 'minor'], // VH disabled vehicle in the right lane
      ['odot-inc-767202', 'I-5', 'roadwork', 'minor'],
      ['odot-inc-829401', 'I-5', 'roadwork', 'info'], // planned on-ramp closure tonight, not active yet
      ['odot-inc-831148', 'I-5', 'incident', 'minor'], // OB hazardous debris, "no to minimum delay"
      ['odot-inc-831135', 'I-205', 'roadwork', 'minor'], // impact "Closure" but only an off-ramp
      ['odot-inc-829516', 'OR-242', 'closure', 'closed'], // highway closed for the season
      ['odot-inc-828424', 'US-395', 'other', 'info'], // rest area closed for the season
      ['odot-inc-776079', 'OR-229', 'closure', 'closed'], // landslide, impact "Closure", travel lanes affected
      ['odot-inc-831049', 'OR-293', 'incident', 'info'], // unconfirmed report
    ]);

    const project = byId(items, 'odot-inc-690736');
    expect(project.title).toBe('Road construction: I-5 NB, 5 miles North of Woodburn');
    expect(project.dirText).toBe('NB');
    // Schedule times have no offset: Oregon wall-clock. 2024-05-27 08:00 PDT and 2027-10-29 08:00 PDT.
    expect(project.startUtcMs).toBe(Date.UTC(2024, 4, 27, 15));
    expect(project.endUtcMs).toBe(Date.UTC(2027, 9, 29, 15));
    expect(project.description).toMatch(/^Road construction is occurring\. Prepare to slow\. Watch for workers\. Estimated delay under 20 minutes\./);
    expect(project.description).toMatch(/Project dates Mon, May 27, 2024 to Fri, Oct 29, 2027\./);
    expect(project.updatedUtcMs).toBe(Date.parse('2026-10-12T10:10:40-07:00'));
    expect(project.lat).toBeCloseTo(45.2, 0);
    expect(project.endLat).toBeDefined();

    const stalled = byId(items, 'odot-inc-831146');
    expect(stalled.title).toBe('A disabled vehicle is creating a hazard. Prepare to slow or move over for worker safety.');
    expect(stalled.description).toMatch(/Affected: NB right lane\./);
    expect([stalled.startUtcMs, stalled.endUtcMs, stalled.endLat]).toEqual([null, null, undefined]);

    const planned = byId(items, 'odot-inc-829401');
    expect(planned.startUtcMs).toBe(Date.UTC(2026, 10, 14, 6)); // Fri 13 Nov 22:00 PST
    expect(planned.endUtcMs).toBe(Date.UTC(2026, 10, 14, 16)); // Sat 14 Nov 08:00 PST
    expect(planned.description).toMatch(/Planned Fri, Nov 13 10:00 PM to Sat, Nov 14 8:00 AM Pacific\./);

    const ramp = byId(items, 'odot-inc-831135');
    expect(ramp.description).toMatch(/Closure\. Ramps only\./);

    // Markdown links and HTML comments in the free text are reduced to words, and the link is kept.
    const linked = byId(items, 'odot-inc-767202');
    expect(linked.description).not.toMatch(/<!--|\]\(|-->/);
    expect(byId(items, 'odot-inc-776079').url).toMatch(/^https:\/\/www\.oregon\.gov\//);
  });

  it('incidents: what is over or idle is dropped', () => {
    // The planned on-ramp closure ends Sat 08:00 PST; one minute later it is gone, and nothing else is.
    const later = parseOdotIncidents(ODOT_INCIDENTS, Date.UTC(2026, 10, 14, 16, 1));
    expect(later.map((i) => i.id)).not.toContain('odot-inc-829401');
    expect(later).toHaveLength(9);
    // Inactive with no schedule: nothing to show.
    const idle = { incidents: [{ ...ODOT_INCIDENTS.incidents[1], 'is-active': 'false' }] };
    expect(parseOdotIncidents(idle, T)).toEqual([]);
    // Still active after its planned end: kept as a current condition, without the stale window.
    const overrun = structuredClone(ODOT_INCIDENTS.incidents[0]) as any;
    overrun.schedule['project-schedule']['end-date-time'] = '2026-11-01T08:00:00';
    const [kept] = parseOdotIncidents({ incidents: [overrun] }, T);
    expect([kept.startUtcMs, kept.endUtcMs]).toEqual([null, null]);
  });

  it('road and weather reports: Oregon chain law conditions become chain controls', () => {
    const evidence: unknown[] = [];
    const items = parseOdotRoadReports(ODOT_RW_REPORTS, T, evidence as never);
    expect(evidence).toHaveLength(12); // both ends of all six stretches
    expect(items.map((i) => [i.id, i.road, i.kind, i.severity, i.dirText])).toEqual([
      ['odot-rw-170', 'HWY-372', 'chainControl', 'minor', null], // A + snow flurries on black ice
      ['odot-rw-45', 'I-5', 'chainControl', 'info', null], // A on bare pavement: the standing snow-zone notice
      ['odot-rw-70', 'I-5', 'chainControl', 'info', 'SB'],
      ['odot-rw-71', 'I-5', 'chainControl', 'info', 'NB'],
      ['odot-rw-539', 'OR-204', 'chainControl', 'minor', 'WB'], // A + commercial "Limited Visibility"
      // station 120 (I-84 Baker Valley): no restriction, bare pavement, showers -> dropped
    ]);
    const siskiyou = byId(items, 'odot-rw-71');
    expect(siskiyou.title).toBe('Snow zone, carry chains or traction tires: I-5 Siskiyou Summit NB');
    // 2.2 C in the feed = 36 F.
    expect(siskiyou.description).toBe(
      'Carry chains or traction tires. Weather: intermittent showers. Road: bare pavement. Air 36°F. Mileposts 1 to 11.',
    );
    expect([siskiyou.startUtcMs, siskiyou.endUtcMs]).toEqual([null, null]);
    expect(siskiyou.updatedUtcMs).toBe(Date.parse('2026-11-13T20:03:45.81-08:00'));
    expect(siskiyou.lat).toBeCloseTo(42.019, 3);
    expect(siskiyou.endLat).toBeCloseTo(42.144, 3);

    expect(byId(items, 'odot-rw-170').description).toMatch(/Weather: snow flurries\. Road: black ice\. Air 31°F\./);
    expect(byId(items, 'odot-rw-539').description).toMatch(/Commercial vehicles: Limited Visibility \(visibility under 500 feet\)\./);

    // Reports expire 8 hours after entry.
    expect(parseOdotRoadReports(ODOT_RW_REPORTS, T + 12 * HOUR)).toEqual([]);
  });

  it('road and weather reports: chain requirements (B to D) are major, with ODOT wording', () => {
    const make = (id: string, over: Record<string, unknown> = {}) => {
      const r = structuredClone(ODOT_RW_REPORTS['road-weather-reports'][3]) as any; // Siskiyou Summit NB
      r['driving-restriction']['restriction-id'] = id;
      return { 'road-weather-reports': [{ ...r, ...over }] };
    };
    const [b] = parseOdotRoadReports(make('B'), T);
    expect(b).toMatchObject({ kind: 'chainControl', severity: 'major' });
    expect(b.title).toBe('Chains required (condition B): I-5 Siskiyou Summit NB');
    expect(b.description).toMatch(/^Chains required on vehicles towing or over 10,000 GVW\./);
    const [d] = parseOdotRoadReports(make('D', { 'road-conditions': { 'road-cond-id': 6.0 }, 'weather-conditions': { 'weather-id': 8.0 }, 'adjacent-snow-depth': 14.0 }), T);
    expect(d.severity).toBe('major');
    expect(d.description).toMatch(/^Chains required\. Traction tires alone are not sufficient\. Weather: hard or continuous snow\. Road: packed snow\./);
    expect(d.description).toMatch(/Roadside snow depth reading 14\./);
    // No restriction, but ice on the road: a road report, not a chain control.
    const [icy] = parseOdotRoadReports(make('0', { 'road-conditions': { 'road-cond-id': 2.0 } }), T);
    expect(icy).toMatchObject({ kind: 'roadWeather', severity: 'minor' });
    expect(icy.title).toBe('Road report: spots of ice, I-5 Siskiyou Summit NB');
    expect(parseOdotRoadReports(make('0'), T)).toEqual([]);
  });

  it('message signs: joins status to inventory and keeps only real messages', () => {
    const evidence: unknown[] = [];
    const items = parseOdotSigns(ODOT_DMS_STATUS, ODOT_DMS_INVENTORY, evidence as never);
    expect(evidence).toHaveLength(9);
    expect(items.map((i) => [i.id, i.road, i.dirText, i.severity, i.title])).toEqual([
      ['odot-dms-178', 'US-20', null, 'minor', 'Message sign: SNOW ZONE CARRY CHAINS OR TRACTION TIRES'],
      ['odot-dms-6', 'I-5', 'NB', 'minor', 'Message sign: DENSE FOG USE CAUTION'],
      ['odot-dms-14', 'I-5', 'NB', 'minor', 'Message sign: ROADWORK 15 MI AHEAD USE CAUTION'],
      ['odot-dms-15', 'I-5', 'SB', 'minor', 'Message sign: ROADWORK 2 MI AHEAD USE CAUTION'],
      // dropped: 16 travel times, 505 variable speed limit, 635 standing curve warning,
      // 17 out of service, 2 blank
    ]);
    expect(byId(items, 'odot-dms-178').description).toBe(
      'SNOW ZONE / CARRY CHAINS OR TRACTION TIRES. Sign: VMS US20 @ Locust St - Sisters MP 92.9.',
    );
    expect(byId(items, 'odot-dms-6').lat).toBeCloseTo(42.5, 0);
  });

  it('matches to a northbound I-5 trip: southbound and off-route items are dropped', () => {
    // Follow the real Siskiyou Summit stretch: the report's own end points, densified.
    const [a, b] = [
      [-122.60999, 42.01897],
      [-122.63824, 42.14437],
    ];
    const n = 40;
    const coords: LngLat[] = Array.from({ length: n + 1 }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n]);
    const cumDistM = coords.map((_, i) => i * 355);
    const cumTimeS = coords.map((_, i) => i * 14);
    const leg: RouteLeg = { coords, cumDistM, cumTimeS, distanceM: cumDistM[n], durationS: cumTimeS[n] };
    const tl = buildTimeline(
      { origin: { label: 'A', lat: a[1], lng: a[0] }, destination: { label: 'B', lat: b[1], lng: b[0] }, waypoints: [], departureUtcMs: T, speedFactor: 1 },
      { provider: 'osrm', trafficAware: false, timePrecision: 'segment', note: '', legs: [leg], distanceM: leg.distanceM, durationS: leg.durationS, fetchedAtMs: 0, attribution: '' },
    );
    const evidence: never[] = [];
    const items = [
      ...parseOdotIncidents(ODOT_INCIDENTS, T, evidence),
      ...parseOdotRoadReports(ODOT_RW_REPORTS, T, evidence),
      ...parseOdotSigns(ODOT_DMS_STATUS, ODOT_DMS_INVENTORY, evidence),
    ];
    const matched = matchOdotItems(items, routeIndex(tl), evidence);
    // Siskiyou Summit NB is ours; the SB twin on the other carriageway is not.
    expect(matched.map((m) => m.id)).toEqual(['odot-rw-71']);
    expect(matched[0]).toMatchObject({ source: 'odot', kind: 'chainControl', road: 'I-5', direction: 'NB', url: 'https://www.tripcheck.com/' });
    expect(matched[0].distM).toBeLessThan(50);
    const [ev] = alignEvents(matched, tl, T);
    expect(ev.activeAtEta).toBeNull(); // a current condition: true now, unknown when you get there
  });
});

describe('traffic cameras', () => {
  it('Caltrans cctv records: image, stream, refresh, in-service flag', () => {
    const evidence: unknown[] = [];
    const cams = parseCameras(CALTRANS_CCTV, evidence as never);
    expect(evidence).toHaveLength(4);
    expect(cams.map((c) => [c.id, c.name, c.road, c.dirText, c.inService, c.refreshSeconds])).toEqual([
      ['caltrans-cctv-2-1', 'I-5 : Abrams Lake NB', 'I-5', 'NB', true, 300], // direction from the name; the field is blank
      ['caltrans-cctv-3-' + CALTRANS_CCTV.data[1].cctv.index, 'I-5 : Hwy 5 at Pocket', 'I-5', null, true, 60], // "Median" is not a direction
      ['caltrans-cctv-2-' + CALTRANS_CCTV.data[2].cctv.index, 'SR-299 : Lake Blvd', 'SR-299', null, false, cams[2].refreshSeconds],
      ['caltrans-cctv-2-' + CALTRANS_CCTV.data[3].cctv.index, 'SR-44 : Bogard', 'SR-44', null, true, cams[3].refreshSeconds],
    ]);
    expect(cams[0].imageUrl).toBe('https://cwwp2.dot.ca.gov/data/d2/cctv/image/abramslakenb/abramslakenb.jpg');
    expect(cams[0].streamUrl).toBeNull();
    expect(cams[1].streamUrl).toBe('https://wzmedia.dot.ca.gov/D3/5_Pocket_Rd_OC_SAC5_SB.stream/playlist.m3u8');
    expect(cams.every((c) => c.source === 'caltrans' && c.pageUrl === null && c.imageUrl.startsWith('https://'))).toBe(true);
    // A record without a usable image, or with a plain-http one, is not a camera we can show.
    const noImage = structuredClone(CALTRANS_CCTV.data[0]);
    noImage.cctv.imageData.static.currentImageURL = 'http://insecure.example/cam.jpg';
    expect(parseCameras({ data: [noImage] })).toEqual([]);
  });

  it('ODOT Cctv/Inventory records: https upgrade, spaces encoded, county roads unnumbered', () => {
    const cams = parseOdotCameras(ODOT_CCTV);
    expect(cams.map((c) => [c.name, c.road, c.dirText])).toEqual([
      ['I-5 at CA Border (Siskiyou)', 'I-5', 'SB'],
      ['I-5 at CA Border (Siskiyou)', 'I-5', 'NB'],
      ['Jackson County - Dead Indian Memorial Rd. Summit', null, null],
      ['US101 at Astoria - ODOT District Office', 'US-101', 'NB'], // "AstoriaUS101MeglerBrNB"
    ]);
    expect(cams[0].imageUrl).toBe('https://www.tripcheck.com/roadcams/cams/Siskiyou%20I-5%20SB%20at%20MP.2_pid1685.JPG');
    expect(cams[3].imageUrl).toBe('https://www.tripcheck.com/roadcams/cams/AstoriaUS101MeglerBrNB_pid392.jpg');
    expect(cams.every((c) => c.source === 'odot' && c.inService && c.streamUrl === null && c.refreshSeconds === null)).toBe(true);
    expect(parseOdotCameras({ 'error-msgs': [] })).toEqual([]);
  });

  const cam = (id: string, km: number, over: Partial<CameraItem> = {}): CameraItem => ({
    id,
    source: 'caltrans',
    name: id,
    road: 'I-5',
    dirText: null,
    lat: latAt(km),
    lng: lngOff(30),
    imageUrl: `https://example.test/${id}.jpg`,
    streamUrl: null,
    pageUrl: null,
    refreshSeconds: 120,
    inService: true,
    ...over,
  });

  it('keeps cameras on the route highway, in order, and handles direction pairs', () => {
    const tl = northbound(40, 41);
    const idx = routeIndex(tl);
    const matched = matchCameras(
      [
        cam('late', 80),
        cam('early', 5),
        cam('pair-sb', 30, { dirText: 'SB', name: 'Summit SB' }),
        cam('pair-nb', 30.2, { dirText: 'NB', name: 'Summit NB' }),
        cam('lone-sb', 50, { dirText: 'SB' }), // the only view of that spot: kept
        cam('far', 60, { lng: lngOff(900) }), // beside a parallel road
        cam('crossing', 40, { road: 'SR-44' }), // a camera on a road we only cross
        cam('dup', 5, { name: 'early' }), // same place and name as 'early'
        cam('dead', 81, { inService: false }), // a working camera is 1 km away
      ],
      idx,
    );
    expect(matched.map((c) => c.id)).toEqual(['early', 'pair-nb', 'lone-sb', 'late']);
    expect(matched[0]).toMatchObject({ road: 'I-5', direction: null, offRouteM: 30, inService: true });
    expect(matched[0].distM).toBeCloseTo(5000, -1);
    expect(matched[1].direction).toBe('NB');

    const cams = alignCameras(matched, tl);
    expect(cams.map((c) => c.sampleIndex)).toEqual([0, 1, 2, 3]);
    expect(cams[3].etaUtcMs).toBeCloseTo(DEPART + 0.8 * HOUR, -3); // 80 km at 100 km/h
    const later = alignCameras(matched, northbound(40, 41, DEPART + HOUR));
    expect(later[3].etaUtcMs - cams[3].etaUtcMs).toBeCloseTo(HOUR, -3);
    expect(later.map((c) => c.distM)).toEqual(cams.map((c) => c.distM));
  });

  it('keeps an out-of-service camera only where nothing else covers a long stretch', () => {
    const idx = routeIndex(northbound(40, 41.9));
    const matched = matchCameras(
      [cam('a', 5), cam('b', 20), cam('dead-near', 45, { inService: false }), cam('dead-far', 110, { inService: false }), cam('c', 200)],
      idx,
    );
    // dead-near is 25 km from 'b'; dead-far is 90 km from both working neighbours.
    expect(matched.map((c) => [c.id, c.inService])).toEqual([
      ['a', true],
      ['b', true],
      ['dead-far', false],
      ['c', true],
    ]);
  });
});

describe('fetchRoadConditions', () => {
  const html = () => new Response('<!doctype html><html></html>', { status: 200, headers: { 'content-type': 'text/html' } });
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const s = DEPART - HOUR;
  const e = DEPART + 3 * HOUR;
  /** District 2 feeds for a northbound(40.6, 41.9) trip. */
  const caltransBody = (path: string): unknown => {
    const at = (km: number) => latAt(km, 40.6);
    if (path.includes('/lcs/')) {
      const fix = (o: LcsOpts) => {
        const r = lcs(o);
        r.lcs.location.begin.beginLatitude = String(at(o.beginKm));
        r.lcs.location.end.endLatitude = String(at(o.endKm));
        return r;
      };
      return { data: [fix({ id: 'night', beginKm: 30, endKm: 34, startMs: s, endMs: e, lanes: '1, 2', total: '2' })] };
    }
    if (path.includes('/cc/')) {
      return {
        data: [
          cc('idle1', 'R-0', loc('I-5', 'North', at(10), LNG)),
          cc('idle2', 'R-0', loc('I-5', 'North', at(60), LNG)),
          cc('chains', 'R-1', loc('I-5', 'North', at(100), LNG, 'Black Butte Summit')),
        ],
      };
    }
    if (path.includes('/cms/')) return { data: [cms('7', ['SNOW AHEAD', 'CARRY CHAINS'], loc('I-5', 'North', at(90), LNG))] };
    if (path.includes('/cctv/')) {
      // The real Abrams Lake record, moved onto the test route at km 70.
      const cam = structuredClone(CALTRANS_CCTV.data[0]);
      cam.cctv.location.latitude = String(at(70));
      cam.cctv.location.longitude = String(LNG);
      return { data: [cam] };
    }
    return { data: [] };
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    clearRoadConditionsCache();
  });

  it('uses the proxy, reports ODOT as needing a key, and realigns without refetching', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/roads/caltrans/')) return json(caltransBody(url));
      if (url.startsWith('/api/roads/odot/')) return json({ error: 'odot_not_configured' }, 503);
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const tl = northbound(40.6, 42.5);
    const res = await fetchRoadConditions(tl);

    const urls = fetchMock.mock.calls.map((c) => c[0]);
    expect(urls.filter((u) => u.startsWith('/api/roads/caltrans/')).sort()).toEqual([
      '/api/roads/caltrans/d2/cc/ccStatusD02.json',
      '/api/roads/caltrans/d2/cctv/cctvStatusD02.json',
      '/api/roads/caltrans/d2/cms/cmsStatusD02.json',
      '/api/roads/caltrans/d2/lcs/lcsStatusD02.json',
      '/api/roads/caltrans/d2/rwis/rwisStatusD02.json',
    ]);
    // No Bounds filter: the API rejects a box that pokes outside Oregon, so the whole feed is fetched.
    expect(urls.filter((u) => u.startsWith('/api/roads/odot/')).sort()).toEqual([
      '/api/roads/odot/Cctv/Inventory',
      '/api/roads/odot/Dms/Inventory',
      '/api/roads/odot/Dms/Status',
      '/api/roads/odot/Incidents',
      '/api/roads/odot/Rw/Reports',
    ]);

    const [caltrans, odot] = res.sources;
    expect(caltrans).toMatchObject({ id: 'caltrans', label: 'Caltrans', status: 'ok' });
    expect(caltrans.note).toBe('1 closure, 1 chain control, 1 sign, 1 camera on route.');
    expect(caltrans.fetchedAtMs).toBe(NOW);
    expect(caltrans.attribution).toMatch(/Caltrans/);
    expect(odot).toMatchObject({ id: 'odot', label: 'ODOT TripCheck', status: 'needsKey', fetchedAtMs: null });
    expect(odot.note).toBe('Needs an ODOT API key (apiportal.odot.state.or.us).');

    expect(res.events.map((ev) => [ev.id, ev.kind, ev.activeAtEta])).toEqual([
      ['caltrans-lcs-night', 'laneClosure', true],
      ['caltrans-cms-2-7', 'sign', null],
      ['caltrans-cc-chains', 'chainControl', null],
    ]);
    expect(res.events[0].etaUtcMs).toBeCloseTo(DEPART + 0.3 * HOUR, -3);
    expect(res.events[0].severity).toBe('major');

    // Cameras come back in the same pass.
    expect(res.cameras).toHaveLength(1);
    expect(res.cameras![0]).toMatchObject({
      id: 'caltrans-cctv-2-1',
      source: 'caltrans',
      name: 'I-5 : Abrams Lake NB',
      road: 'I-5',
      direction: 'NB',
      imageUrl: 'https://cwwp2.dot.ca.gov/data/d2/cctv/image/abramslakenb/abramslakenb.jpg',
      streamUrl: null,
      refreshSeconds: 300,
      inService: true,
    });
    expect(res.cameras![0].etaUtcMs).toBeCloseTo(DEPART + 0.7 * HOUR, -3);

    // Leave 12 h later: the overnight closure is over by then; current conditions stay, still "unknown at ETA".
    const calls = fetchMock.mock.calls.length;
    const later = realignRoadConditions(res, northbound(40.6, 42.5, DEPART + 12 * HOUR));
    expect(fetchMock.mock.calls.length).toBe(calls);
    expect(later.events.map((ev) => [ev.id, ev.activeAtEta])).toEqual([
      ['caltrans-cms-2-7', null],
      ['caltrans-cc-chains', null],
    ]);
    expect(later.events[0].etaUtcMs - res.events[1].etaUtcMs).toBeCloseTo(12 * HOUR, -3);
    expect(later.sources).toBe(res.sources);
    expect(later.cameras![0].etaUtcMs - res.cameras![0].etaUtcMs).toBeCloseTo(12 * HOUR, -3);
    // And back again: the closure was kept in the pool, not lost.
    const back = realignRoadConditions(later, tl);
    expect(back.events.map((ev) => ev.id)).toEqual(res.events.map((ev) => ev.id));

    // A second fetch within the cache window makes no Caltrans requests.
    await fetchRoadConditions(tl);
    expect(fetchMock.mock.calls.slice(calls).every((c) => c[0].startsWith('/api/roads/odot/'))).toBe(true);
  });

  it('falls back to the Caltrans host when the proxy route is missing (dev server answers with HTML)', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/')) return html();
      if (url.startsWith('https://cwwp2.dot.ca.gov/data/')) return json(caltransBody(url));
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchRoadConditions(northbound(40.6, 41.9));
    expect(res.sources[0].status).toBe('ok');
    expect(res.sources[1]).toMatchObject({ id: 'odot', status: 'notOnRoute' });
    expect(res.events).toHaveLength(3);
    const urls = fetchMock.mock.calls.map((c) => c[0]);
    expect(urls.filter((u) => u.startsWith('https://cwwp2.dot.ca.gov/data/d2/'))).toHaveLength(5);
    // After the first direct success the proxy is not retried for every file.
    expect(urls.filter((u) => u.startsWith('/api/roads/caltrans/')).length).toBeLessThanOrEqual(4);
    expect(res.cameras).toHaveLength(1);
  });

  it('reports partial and unavailable sources instead of throwing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/lcs/')) return new Response('Internal Server Error', { status: 500 });
        if (url.includes('cwwp2') || url.startsWith('/api/roads/caltrans/')) return json(caltransBody(url));
        return new Response('upstream down', { status: 502 });
      }),
    );
    const res = await fetchRoadConditions(northbound(40.6, 42.5));
    expect(res.sources[0].status).toBe('partial');
    expect(res.sources[0].note).toBe('1 chain control, 1 sign, 1 camera on route. Not loaded: D2 lcs (HTTP 500).');
    expect(res.sources[1].status).toBe('unavailable');
    expect(res.events.map((ev) => ev.kind)).toEqual(['sign', 'chainControl']);

    clearCaltransCache();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
    const down = await fetchRoadConditions(northbound(40.6, 41.9));
    expect(down.sources[0].status).toBe('unavailable');
    expect(down.events).toEqual([]);
  });

  it('a camera list that fails to load does not change the source status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/cctv/')) return new Response('Internal Server Error', { status: 500 });
        if (url.includes('cwwp2') || url.startsWith('/api/roads/caltrans/')) return json(caltransBody(url));
        if (url.startsWith('/api/roads/odot/Cctv/')) return new Response('nope', { status: 500 });
        if (url.startsWith('/api/roads/odot/Dms/Inventory')) return json({ 'dms-inventory-items': [] });
        if (url.startsWith('/api/roads/odot/Dms/Status')) return json({ dmsItems: [] });
        if (url.startsWith('/api/roads/odot/Incidents')) return json({ incidents: [] });
        return json({ 'road-weather-reports': [] });
      }),
    );
    const res = await fetchRoadConditions(northbound(40.6, 42.5));
    expect(res.sources.map((x) => x.status)).toEqual(['ok', 'ok']);
    expect(res.sources[0].note).toBe('1 closure, 1 chain control, 1 sign on route. Cameras not loaded.');
    expect(res.sources[1].note).toBe('Nothing reported on route. Cameras not loaded.');
    expect(res.cameras).toBeUndefined();
    expect(res.events).toHaveLength(3);
  });

  it('ODOT cameras load through the proxy alongside the other feeds', async () => {
    const onRoute = structuredClone(ODOT_CCTV);
    onRoute.CCTVInventoryRequest.slice(0, 2).forEach((c, i) => {
      c.latitude = 42.1 + i * 0.0005;
      c.longitude = LNG;
    });
    // Enough other I-5 cameras along the route for the road to be recognised.
    for (const lat of [42.3, 42.6, 42.9]) onRoute.CCTVInventoryRequest.push({ ...onRoute.CCTVInventoryRequest[1], 'device-id': Math.round(lat * 100), 'device-name': `I-5 at ${lat}`, 'cctv-other': `I-5 at ${lat}`, latitude: lat, longitude: LNG });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('/api/roads/odot/Cctv/Inventory')) return json(onRoute);
        if (url.startsWith('/api/roads/odot/Dms/Inventory')) return json({ 'dms-inventory-items': [] });
        if (url.startsWith('/api/roads/odot/Dms/Status')) return json({ dmsItems: [] });
        if (url.startsWith('/api/roads/odot/Incidents')) return json({ incidents: [] });
        return json({ 'road-weather-reports': [] });
      }),
    );
    const res = await fetchRoadConditions(northbound(42.05, 43));
    expect(res.sources[1].status).toBe('ok');
    expect(res.sources[1].note).toBe('4 cameras on route.');
    expect(res.sources[1].attribution).toMatch(/Cameras courtesy of ODOT/);
    // Of the SB / NB pair at the border, the one for our direction; then the three further north.
    expect(res.cameras!.map((c) => [c.source, c.direction])).toEqual([
      ['odot', 'NB'],
      ['odot', null],
      ['odot', null],
      ['odot', null],
    ]);
    expect(res.cameras![0].imageUrl).toBe('https://www.tripcheck.com/roadcams/cams/Siskiyou%20I-5%20NB%20at%20MP.2_pid1688.JPG');
  });

  it('a route outside both states makes no requests', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchRoadConditions(northbound(47, 48));
    expect(res.sources.map((x) => x.status)).toEqual(['notOnRoute', 'notOnRoute']);
    expect(res.events).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('loads ODOT through the proxy when a key is configured', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/roads/odot/Incidents')) {
        return json({
          incidents: [
            {
              'incident-id': '77',
              'event-type-id': 'OB',
              'is-active': 'true',
              'impact-id': '2',
              'impact-desc': 'Estimated delay of 20 minutes - 2 hours',
              headline: 'Crash blocking two lanes',
              comments: 'Expect long delays.',
              location: {
                'route-id': 'I5',
                direction: 'NB',
                'location-name': 'Ashland',
                'start-location': { 'start-lat': 42.2, 'start-long': LNG },
                'end-location': { 'end-lat': 42.22, 'end-long': LNG },
              },
            },
          ],
        });
      }
      if (url.startsWith('/api/roads/odot/Rw/Reports')) return json({ 'road-weather-reports': [] });
      if (url.startsWith('/api/roads/odot/Dms/')) return new Response('Too Many Requests', { status: 429 });
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await fetchRoadConditions(northbound(42.05, 43));
    expect(res.sources[0].status).toBe('notOnRoute');
    expect(res.sources[1].status).toBe('partial');
    expect(res.sources[1].note).toBe('1 incident on route. Cameras not loaded. Not loaded: message signs (HTTP 429, rate limited).');
    expect(res.events).toHaveLength(1);
    expect(res.events[0]).toMatchObject({ source: 'odot', kind: 'incident', severity: 'major', activeAtEta: null, road: 'I-5' });
  });

  it('a 400 from ODOT is a failure to report, not a missing key', async () => {
    const bounds = { 'error-msgs': [{ 'error-type': 'Bounds Errors', 'error-list': [{ 'error-msg': 'Minimum latitude outside of Oregon:41.9462' }] }] };
    vi.stubGlobal('fetch', vi.fn(async () => json(bounds, 400)));
    const res = await fetchRoadConditions(northbound(42.05, 43));
    expect(res.sources[1].status).toBe('unavailable');
    expect(res.sources[1].note).toBe('ODOT could not be loaded (HTTP 400). Cameras not loaded.');
    clearRoadConditionsCache();
    vi.stubGlobal('fetch', vi.fn(async () => json({ statusCode: 401, message: 'Access denied due to invalid subscription key.' }, 401)));
    expect((await fetchRoadConditions(northbound(42.05, 43))).sources[1].status).toBe('needsKey');
  });

  it('an abort rejects with AbortError', async () => {
    const ac = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_u: string, init?: RequestInit) =>
          new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal!.reason))),
      ),
    );
    const pending = fetchRoadConditions(northbound(40.6, 42.5), ac.signal);
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await expect(fetchRoadConditions(northbound(40.6, 42.5), ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});
