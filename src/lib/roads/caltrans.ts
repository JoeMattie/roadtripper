/**
 * Caltrans road conditions from the Commercial Wholesale Web Portal (CWWP2), the public feeds
 * behind QuickMap: https://cwwp2.dot.ca.gov/ (free, no key, "Access-Control-Allow-Origin: *").
 *
 * Per-district JSON files, no statewide file:
 *   https://cwwp2.dot.ca.gov/data/d{N}/{feed}/{feed}StatusD{NN}.json
 *   cc   chain controls            updated every minute   districts 1,2,3,6,7,8,9,10,11
 *   lcs  lane closure system       every 5 minutes        all 12 (planned next 7 days + current)
 *   cms  changeable message signs  about every minute     all 12
 *   rwis roadway weather stations  about every 5 minutes  districts 1,2,3,6,8,9,10
 *   cctv traffic cameras           list changes rarely    all 12 (still image URL, often an HLS stream)
 *
 * The files are uncompressed and big (district 7 lane closures: 13 MB), so the client first tries
 * the same-origin proxy /api/roads/caltrans/<path> (edge-cached and compressed) and falls back to
 * the upstream host directly, which browsers are allowed to call.
 *
 * Shapes below were taken from live responses, not from memory. Quirks seen live and handled:
 * every value is a string; some files are not valid UTF-8; an occasional record has its columns
 * shifted (a longitude in the status field), so fields are validated before use.
 */
import type { RoadEvent, RoadEventKind, RoadSourceStatus } from '../../types';
import { fmtClock, fmtDay, fmtMph, fmtTempF, wallTimeToUtcMs } from '../format';
import {
  HttpError,
  type CameraItem,
  type EvidencePoint,
  type MatchedCamera,
  countNoun,
  matchCameras,
  onRouteSummary,
  type MatchedEvent,
  type RoadEvidence,
  type RouteIndex,
  acceptRoads,
  directionAgrees,
  getJson,
  normDir,
  pooled,
  projectEvidence,
} from './match';

export const CALTRANS_PROXY_BASE = '/api/roads/caltrans';
export const CALTRANS_DIRECT_BASE = 'https://cwwp2.dot.ca.gov/data';
export const CALTRANS_ATTRIBUTION = 'Road conditions and cameras: Caltrans (CWWP2 / QuickMap data).';
const CALTRANS_URL = 'https://quickmap.dot.ca.gov/';

type Feed = 'cc' | 'lcs' | 'cms' | 'rwis' | 'cctv';
/** The camera list changes rarely; the images behind it are fetched by the browser, not by us. */
const CAMERA_CACHE_TTL_MS = 30 * 60_000;
const CC_DISTRICTS = new Set([1, 2, 3, 6, 7, 8, 9, 10, 11]);
const RWIS_DISTRICTS = new Set([1, 2, 3, 6, 8, 9, 10]);

const TIMEOUT_MS = 45_000;
const CONCURRENCY = 4;
const CACHE_TTL_MS = 3 * 60_000;
/** Feed coordinates come from postmiles on the highway centreline; the route line is one carriageway. */
const MAX_OFF_ROUTE_M = 300;
const STALE_READING_MS = 3 * 3_600_000;
const PACIFIC = 'America/Los_Angeles';

/* ---------------------------------------------------- district lookup */

/**
 * Which Caltrans districts have state highway in each 0.25 degree cell. Row 0 starts at 32N, column
 * 0 at 125W; three hex digits per cell, bit (d - 1) set for district d. Generated from the
 * coordinates of every record in all districts' cc/lcs/cms/rwis files (2026-11-13), ignoring
 * strays, so it needs no county boundaries. Border cells can list two districts.
 */
const GRID_LAT0 = 32;
const GRID_LNG0 = -125;
const GRID_STEP = 0.25;
const DISTRICT_GRID = [
  '000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
  '000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
  '000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000400000000400000000400400000000000000000',
  '000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000400400400000000000400000400000000000000',
  '000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000400400400400400400400400000000000000000000',
  '000000000000000000000000000000000000000000000000000000000000000000000000000000000000000c00400480080400000080000000000000000000000000',
  '000000000000000000000000000000000000000000000000000000000000000000000000000000040800800800080080080080000080080080080000080080000000',
  '000000000000000000000000000000000000000000000000000000000000000000000000000000040840800080080080080080080000000000080000000000000000',
  '000000000000000000000000000000000000000000000000000000000000000000000040040040040040040080080080080080080000000000000080080080080000',
  '0000000000000000000000000000000000000000000000000000000000100100100500400400400400400c00c0080080080000000000000000000000000000000000',
  '000000000000000000000000000000000000000000000000000000010010010000040000040040000040040000080000000000000080080080000000000000000000',
  '000000000000000000000000000000000000000000000000000010010000000000000000060000000040000000000080080000000000000000080080000080000000',
  '000000000000000000000000000000000000000000000000000010000010010020020020020000100100000100000000000000000000000000000000000000000000',
  '000000000000000000000000000000000000000000000000010010000000000020020020020000000000000100000000000000000080000080000000000000000000',
  '000000000000000000000000000000000000000000000010000010010020000020000000000020020100100100000000000000000000000000000000000000000000',
  '000000000000000000000000000000000000000000010000000000000000000000020020000000000000100000000000000000000000000000000000000000000000',
  '000000000000000000000000000000000000000010000000000020020020020020020020020020000000100000000000000000000000000000000000000000000000',
  '000000000000000000000000000000000000010000010000000000020020020020020020000000000000000000000000000000000000000000000000000000000000',
  '000000000000000000000000000000000000010010000000000020000020020020000020020000000100000000000000100000000000000000000000000000000000',
  '000000000000000000000000000000000010010018218000000200000020020020000000000000000100000000000000000000000000000000000000000000000000',
  '000000000000000000000000000000010018008008000200200200220020020020020020000000000100000000000000000000000000000000000000000000000000',
  '000000000000000000000000000000008008008000000200200200200200200020000000000100100000000000000000000000000000000000000000000000000000',
  '000000000000000000000000000000008008008208200200200000000000200000000100100100000000000000000000000000000000000000000000000000000000',
  '000000000000000000000000000008008008008200200200200000200200000000000100100100100000000000000000000000000000000000000000000000000000',
  '00000000000000000000000000800800800800820c200200000200200200000000000100000000000000000000000000000000000000000000000000000000000000',
  '000000000000000000000008000008008008008004004004200200200200200100100100000000000000000000000000000000000000000000000000000000000000',
  '000000000000000000000000008008000004004004004004004004200200200300100000000000000000000000000000000000000000000000000000000000000000',
  '000000000000000000000009001001000004004000004004004004004004204000000000000000000000000000000000000000000000000000000000000000000000',
  '000000000000001001000001001000005000004004000004004000000004000000000000000000000000000000000000000000000000000000000000000000000000',
  '000000000000001001001000000000000000000004000004004004004004004000000000000000000000000000000000000000000000000000000000000000000000',
  '000000000000001001001000000000000004000006000000004004004002004000000000000000000000000000000000000000000000000000000000000000000000',
  '000000000000001001000000000000000002006004002000002002002002000000000000000000000000000000000000000000000000000000000000000000000000',
  '000000000000001000000000000000002002000000000002002000000000000000000000000000000000000000000000000000000000000000000000000000000000',
  '000000000001001001002000002000002000000002002002002002000000000000000000000000000000000000000000000000000000000000000000000000000000',
  '000000000001000000000002002002002000002002000002000000002002000000000000000000000000000000000000000000000000000000000000000000000000',
  '000000000001001003000000000000002000002002000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
  '000000000001000001000000000002002000000002002000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
  '000000000001001001001000000000002002000000000000002000000000000000000000000000000000000000000000000000000000000000000000000000000000',
  '000000000001000000000000002002000002000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
  '000000000001001000002000002002000002002000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
  '000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
  '000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
];

function cellMask(row: number, col: number): number {
  const line = DISTRICT_GRID[row];
  if (!line || col < 0 || col * 3 + 3 > line.length) return 0;
  return parseInt(line.slice(col * 3, col * 3 + 3), 16);
}

/** Caltrans districts (1-12) the route passes through, ascending. Empty = not in California. */
export function districtsForRoute(index: RouteIndex): number[] {
  let mask = 0;
  for (const [lng, lat] of index.pointsEvery(5000)) {
    const row = Math.floor((lat - GRID_LAT0) / GRID_STEP);
    const col = Math.floor((lng - GRID_LNG0) / GRID_STEP);
    mask |= cellMask(row, col);
  }
  const out: number[] = [];
  for (let d = 1; d <= 12; d++) if (mask & (1 << (d - 1))) out.push(d);
  return out;
}

/* -------------------------------------------------------------- parsing */

/** A feed record normalised but not yet matched to a route. */
export interface CaltransItem {
  id: string;
  kind: RoadEventKind;
  title: string;
  description: string;
  road: string | null;
  dirText: string | null;
  lat: number;
  lng: number;
  /** Lane closures: the far end. */
  endLat?: number;
  endLng?: number;
  startUtcMs: number | null;
  endUtcMs: number | null;
  updatedUtcMs: number | null;
  severity: RoadEvent['severity'];
}

type Rec = Record<string, unknown>;
const obj = (v: unknown): Rec => (v && typeof v === 'object' ? (v as Rec) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const reported = (v: unknown): string => {
  const s = str(v);
  return /^not reported$/i.test(s) ? '' : s;
};
const num = (v: unknown): number => {
  const s = reported(v);
  return s === '' ? NaN : Number(s);
};
const records = (json: unknown, feed: Feed): Rec[] => {
  const data = obj(json).data;
  return Array.isArray(data) ? data.map((d) => obj(obj(d)[feed])) : [];
};
const validCoord = (lat: number, lng: number): boolean => lat > 32 && lat < 42.5 && lng > -125 && lng < -114;

/** Caltrans date + time strings are Pacific wall-clock time. */
export function pacificToUtcMs(date: unknown, time: unknown): number | null {
  const d = reported(date);
  const t = reported(time);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !/^\d{2}:\d{2}/.test(t)) return null;
  const ms = wallTimeToUtcMs(`${d}T${t.slice(0, 5)}`, 'America/Los_Angeles');
  const sec = /^\d{2}:\d{2}:(\d{2})/.exec(t);
  return Number.isFinite(ms) ? ms + (sec ? Number(sec[1]) * 1000 : 0) : null;
}

const epochToMs = (v: unknown): number | null => {
  const n = num(v);
  return Number.isFinite(n) && n > 1e9 ? n * 1000 : null;
};

const dirShort = (text: string | null): string | null => normDir(text);

const CC_STATUS = /^(R-?[0-3]( MODIFIED)?|ESC|TH|TS|TTA|TTS|TTSD|VM|HT|MIN|MAX|W|RC|ROAD CLOSED)$/i;

/** Chain control points. Only points with a control in effect are returned (R-0 is dropped). */
export function parseChainControls(json: unknown, evidence?: EvidencePoint[]): CaltransItem[] {
  const out: CaltransItem[] = [];
  for (const r of records(json, 'cc')) {
    const loc = obj(r.location);
    const sd = obj(r.statusData);
    const status = str(sd.status).toUpperCase();
    const lat = num(loc.latitude);
    const lng = num(loc.longitude);
    if (!CC_STATUS.test(status) || !validCoord(lat, lng)) continue;
    evidence?.push({ road: str(loc.route) || null, lat, lng });
    if (/^R-?0$/.test(status)) continue;
    if (str(r.inService).toLowerCase() === 'false') continue;
    const closed = status === 'RC' || status === 'ROAD CLOSED' || status === 'HT';
    const severity: RoadEvent['severity'] = closed
      ? 'closed'
      : /^(R-?[23]|ESC|TH|TS|TTA|TTS|TTSD)$/.test(status)
        ? 'major'
        : status === 'W'
          ? 'info'
          : 'minor';
    const ts = obj(sd.statusTimestamp);
    const name = str(loc.locationName) || str(loc.nearbyPlace);
    out.push({
      id: `caltrans-cc-${str(r.index)}`,
      kind: status === 'RC' || status === 'ROAD CLOSED' ? 'closure' : 'chainControl',
      title: closed && status !== 'HT' ? `Road closed: ${name}` : `Chain controls ${status}: ${name}`,
      description: [str(sd.statusDescription), [str(loc.route), str(loc.direction)].filter(Boolean).join(' ')]
        .filter(Boolean)
        .join(' '),
      road: str(loc.route) || null,
      dirText: str(loc.direction) || null,
      lat,
      lng,
      startUtcMs: null,
      endUtcMs: null,
      updatedUtcMs: pacificToUtcMs(ts.statusDate, ts.statusTime),
      severity,
    });
  }
  return out;
}

const TRAVEL_TIME = /\b\d+\s*MIN(S|UTES?)?\b|\bMIN(S|UTES)?\s+TO\b|\bTRAVEL TIME\b/i;

/** Message signs showing something other than blank or a travel time. */
export function parseMessageSigns(json: unknown, evidence?: EvidencePoint[]): CaltransItem[] {
  const out: CaltransItem[] = [];
  for (const r of records(json, 'cms')) {
    const loc = obj(r.location);
    const msg = obj(r.message);
    const lat = num(loc.latitude);
    const lng = num(loc.longitude);
    if (!validCoord(lat, lng)) continue;
    evidence?.push({ road: str(loc.route) || null, lat, lng });
    if (str(r.inService).toLowerCase() === 'false') continue;
    if (/^blank$/i.test(str(msg.display)) || reported(msg.display) === '') continue;
    const phase = (p: 'phase1' | 'phase2') =>
      [1, 2, 3]
        .map((i) => reported(obj(msg[p])[`${p}Line${i}`]))
        .filter(Boolean)
        .join(' ');
    const pages = [phase('phase1'), phase('phase2')].filter(Boolean);
    const text = pages.join(' / ');
    if (!text || TRAVEL_TIME.test(text)) continue;
    const severity: RoadEvent['severity'] = /\bCLOSED\b|\bCLOSURE\b/i.test(text)
      ? 'major'
      : /CHAIN|SNOW|ICE|ICY|WIND|FOG|CRASH|ACCIDENT|COLLISION|BLOCKED|FLOOD|FIRE|SLIDE|DETOUR|CONTROL/i.test(text)
        ? 'minor'
        : 'info';
    const ts = obj(msg.messageTimestamp);
    const rts = obj(r.recordTimestamp);
    out.push({
      id: `caltrans-cms-${str(loc.district)}-${str(r.index)}`,
      kind: 'sign',
      title: `Message sign: ${pages[0]}`,
      description: `${text}. Sign at ${[str(loc.route), str(loc.direction), str(loc.locationName) || str(loc.nearbyPlace)].filter(Boolean).join(' ')}.`,
      road: str(loc.route) || null,
      dirText: str(loc.direction) || null,
      lat,
      lng,
      startUtcMs: null,
      endUtcMs: null,
      updatedUtcMs: pacificToUtcMs(ts.messageDate, ts.messageTime) ?? pacificToUtcMs(rts.recordDate, rts.recordTime),
      severity,
    });
  }
  return out;
}

/**
 * Roadway weather stations. The feed publishes raw NTCIP 1204 object values, read here in the
 * standard's units (tenths of a degree C, tenths of m/s, tenths of a metre); the CWWP2 field list
 * gives ranges but not units, so this reading is an interpretation. It checks out against live
 * data (Donner Summit at 7,200 ft read -2.2 C while Sacramento read 10 to 12 C). Visibility is
 * deliberately not used: live values ranged from 1 m to 48 km on a clear night, so the sensors or
 * their units are not consistent enough to show.
 */
export function parseWeatherStations(json: unknown, nowMs: number = Date.now(), evidence?: EvidencePoint[]): CaltransItem[] {
  const out: CaltransItem[] = [];
  for (const r of records(json, 'rwis')) {
    const loc = obj(r.location);
    const lat = num(loc.latitude);
    const lng = num(loc.longitude);
    if (!validCoord(lat, lng)) continue;
    evidence?.push({ road: str(loc.route) || null, lat, lng });
    if (str(r.inService).toLowerCase() === 'false') continue;
    const rts = obj(r.recordTimestamp);
    const updated = epochToMs(rts.recordEpoch) ?? pacificToUtcMs(rts.recordDate, rts.recordTime);
    if (updated != null && nowMs - updated > STALE_READING_MS) continue;

    const data = obj(r.rwisData);
    const wind = obj(data.windData);
    const tenth = (v: unknown, max: number): number | null => {
      const n = num(v);
      return Number.isFinite(n) && n < max ? n / 10 : null;
    };
    const temps = obj(data.temperatureData).essTemperatureSensorTable;
    const airC = Array.isArray(temps)
      ? tenth(obj(obj(temps[0]).essTemperatureSensorEntry).essAirTemperature, 1001)
      : null;
    const windMs = tenth(wind.essAvgWindSpeed, 65535);
    const gustMs = tenth(wind.essMaxWindGustSpeed, 65535);
    const pav = obj(data.pavementSensorData).essPavementSensorTable;
    const surfaceC = Array.isArray(pav)
      ? tenth(obj(obj(pav[0]).essPavementSensorEntry).essSurfaceTemperature, 1001)
      : null;

    const parts: string[] = [];
    if (airC != null) parts.push(`air ${fmtTempF(airC)}`);
    if (surfaceC != null) parts.push(`road surface ${fmtTempF(surfaceC)}`);
    if (windMs != null) parts.push(`wind ${fmtMph(windMs * 3.6)}${gustMs != null ? `, gusts ${fmtMph(gustMs * 3.6)}` : ''}`);
    if (parts.length === 0) continue;

    const freezing = surfaceC != null ? surfaceC <= 0.5 : airC != null && airC <= 0;
    const notable = freezing || (gustMs != null && gustMs >= 17.9);
    const road = str(loc.route);
    // Station names often repeat the route ("I-5 : Grapevine").
    const name = (str(loc.locationName) || str(loc.nearbyPlace)).replace(/\s*:\s*/g, ' ');
    const place = road && !name.toUpperCase().startsWith(road.toUpperCase()) ? `${road} ${name}` : name;
    out.push({
      id: `caltrans-rwis-${str(loc.district)}-${str(r.index)}`,
      kind: 'roadWeather',
      title: `Road weather station: ${place}${freezing ? ' (at or below freezing)' : ''}`,
      description: `${parts.join(', ')}. Measured at ${place}.`.replace(/^./, (c) => c.toUpperCase()),
      road: road || null,
      dirText: null, // a station serves both directions
      lat,
      lng,
      startUtcMs: null,
      endUtcMs: null,
      updatedUtcMs: updated,
      severity: notable ? 'minor' : 'info',
    });
  }
  return out;
}

/** Facilities a through traveller is on. Ramps, connectors, collectors and rest areas are dropped. */
const THROUGH_FACILITY = /^(mainline|conventional hwy)$/i;

/**
 * Lane Closure System: approved closures for the next 7 days plus current ones. Returns mainline
 * closures that are not cancelled (10-22), not already picked up (10-98) and not past their end.
 * Shoulder-only work is dropped.
 */
export function parseLaneClosures(json: unknown, nowMs: number = Date.now(), evidence?: EvidencePoint[]): CaltransItem[] {
  const out: CaltransItem[] = [];
  for (const r of records(json, 'lcs')) {
    const loc = obj(r.location);
    const begin = obj(loc.begin);
    const end = obj(loc.end);
    const c = obj(r.closure);
    const ts = obj(c.closureTimestamp);
    if (evidence) {
      const bLat = num(begin.beginLatitude);
      const bLng = num(begin.beginLongitude);
      const eLat = num(end.endLatitude);
      const eLng = num(end.endLongitude);
      if (validCoord(bLat, bLng)) evidence.push({ road: str(begin.beginRoute) || null, lat: bLat, lng: bLng });
      if (validCoord(eLat, eLng)) evidence.push({ road: str(end.endRoute) || str(begin.beginRoute) || null, lat: eLat, lng: eLng });
    }
    if (!THROUGH_FACILITY.test(str(c.facility))) continue;
    if (str(obj(c.code1022).isCode1022) === 'true' || str(obj(c.code1098).isCode1098) === 'true') continue;

    const lat = num(begin.beginLatitude);
    const lng = num(begin.beginLongitude);
    if (!validCoord(lat, lng)) continue;
    const endLat = num(end.endLatitude);
    const endLng = num(end.endLongitude);
    const hasEnd = validCoord(endLat, endLng);

    const startUtcMs = epochToMs(ts.closureStartEpoch) ?? pacificToUtcMs(ts.closureStartDate, ts.closureStartTime);
    const indefinite = str(ts.isClosureEndIndefinite) === 'true';
    const endUtcMs = indefinite
      ? null
      : (epochToMs(ts.closureEndEpoch) ?? pacificToUtcMs(ts.closureEndDate, ts.closureEndTime));
    if (startUtcMs == null && endUtcMs == null) continue;
    if (endUtcMs != null && endUtcMs < nowMs) continue;

    const type = str(c.typeOfClosure);
    const lanes = str(c.lanesClosed);
    const tokens = lanes.split(',').map((t) => t.trim()).filter(Boolean);
    if (tokens.length > 0 && tokens.every((t) => /shoulder/i.test(t))) continue;
    const total = num(c.totalExistingLanes);
    const closedCount = /^all$/i.test(lanes) ? total : tokens.filter((t) => /^\d+$/.test(t)).length;
    const delayMin = num(c.estimatedDelay);
    const full = /^full$/i.test(type);
    const severity: RoadEvent['severity'] = full
      ? 'closed'
      : /one-way/i.test(type) || (Number.isFinite(total) && total > 0 && closedCount >= total / 2) || delayMin >= 15
        ? 'major'
        : 'minor';

    const road = str(begin.beginRoute) || null;
    const dirText = str(loc.travelFlowDirection) || null;
    const where = [road, dirShort(dirText)].filter(Boolean).join(' ');
    const work = str(c.typeOfWork);
    const from = str(begin.beginLocationName);
    const to = str(end.endLocationName);
    const near = str(begin.beginNearbyPlace);
    const lanesText = full
      ? 'All lanes closed'
      : /^all$/i.test(lanes)
        ? 'All lanes affected'
        : `Lane${tokens.length === 1 ? '' : 's'} ${lanes}${Number.isFinite(total) && total > 0 ? ` of ${total}` : ''} closed`;
    // Long-term closures run for weeks, so the date matters as much as the time.
    // A weekday and time alone is ambiguous: a real I-5 record runs "Fri 6:59 AM" 13 Nov 2026 to
    // "Fri 6:59 AM" 26 Feb 2027. Always give the date, and the year when the window leaves this one.
    const yearOf = (ms: number) => new Date(ms - 8 * 3_600_000).getUTCFullYear();
    const spansYears = startUtcMs != null && endUtcMs != null && yearOf(startUtcMs) !== yearOf(endUtcMs);
    const when = (ms: number) => `${fmtDay(ms, PACIFIC)}${spansYears ? `, ${yearOf(ms)}` : ''} ${fmtClock(ms, PACIFIC)}`;
    const longTerm =
      /long term/i.test(str(c.durationOfClosure)) ||
      indefinite ||
      (startUtcMs != null && endUtcMs != null && endUtcMs - startUtcMs > 48 * 3_600_000);
    const windowText = `${startUtcMs != null ? when(startUtcMs) : 'now'} ${
      endUtcMs != null ? `to ${when(endUtcMs)}` : 'until further notice,'
    } Pacific`;
    out.push({
      id: `caltrans-lcs-${str(r.index)}`,
      kind: full ? 'closure' : 'laneClosure',
      title: `${longTerm ? 'Long-term ' : ''}${full ? (longTerm ? 'full closure' : 'Full closure') : /one-way/i.test(type) ? (longTerm ? 'one-way traffic control' : 'One-way traffic control') : /moving/i.test(type) ? 'Moving lane closure' : longTerm ? 'lane closure' : 'Lane closure'}${where ? `: ${where}` : ''}${from ? ` at ${from}` : near ? ` near ${near}` : ''}`,
      description: [
        `${lanesText}${work ? ` for ${work.toLowerCase()}` : ''}.`,
        from && to && from !== to ? `From ${from} to ${to}.` : '',
        longTerm ? `From ${windowText}.` : `Scheduled ${windowText}.`,
        delayMin > 0 ? `Estimated delay ${delayMin} min.` : '',
      ]
        .filter(Boolean)
        .join(' '),
      road,
      dirText,
      lat,
      lng,
      ...(hasEnd ? { endLat, endLng } : {}),
      startUtcMs,
      endUtcMs,
      updatedUtcMs: epochToMs(obj(r.recordTimestamp).recordEpoch),
      severity,
    });
  }
  return out;
}

const httpsUrl = (v: unknown): string | null => {
  const s = reported(v);
  return /^https:\/\/\S+$/i.test(s) ? s : null;
};

/**
 * Traffic cameras (cctv feed). Every camera has a still image on cwwp2.dot.ca.gov (https, served
 * with Access-Control-Allow-Origin: *), refreshed every `currentImageUpdateFrequency` MINUTES;
 * about three quarters also list an HLS stream on wzmedia.dot.ca.gov. `location.direction` is often
 * blank and its meaning is not documented, so the name's own NB/SB suffix is preferred when present.
 */
export function parseCameras(json: unknown, evidence?: EvidencePoint[]): CameraItem[] {
  const out: CameraItem[] = [];
  for (const r of records(json, 'cctv')) {
    const loc = obj(r.location);
    const lat = num(loc.latitude);
    const lng = num(loc.longitude);
    if (!validCoord(lat, lng)) continue;
    const road = str(loc.route) || null;
    evidence?.push({ road, lat, lng });
    const image = obj(r.imageData);
    const imageUrl = httpsUrl(obj(image.static).currentImageURL);
    if (!imageUrl) continue;
    const name = str(loc.locationName) || str(loc.nearbyPlace) || 'Caltrans camera';
    const minutes = num(obj(image.static).currentImageUpdateFrequency);
    const suffix = /\b(NB|SB|EB|WB)\b/i.exec(name);
    out.push({
      id: `caltrans-cctv-${str(loc.district)}-${str(r.index)}`,
      source: 'caltrans',
      name: road && !name.toUpperCase().includes(road.toUpperCase()) ? `${road} : ${name}` : name,
      road,
      dirText: suffix ? suffix[1] : /^(north|south|east|west)$/i.test(str(loc.direction)) ? str(loc.direction) : null,
      lat,
      lng,
      imageUrl,
      streamUrl: httpsUrl(image.streamingVideoURL),
      pageUrl: null,
      refreshSeconds: Number.isFinite(minutes) && minutes > 0 ? minutes * 60 : null,
      inService: str(r.inService).toLowerCase() !== 'false',
    });
  }
  return out;
}

/* ------------------------------------------------------------- matching */

/**
 * Keep items that are on the roads the trip drives, on our side.
 * 1. Geometry: the item (for closures: either end) must lie within MAX_OFF_ROUTE_M of the line.
 * 2. Road: its road name must be one the trip follows (acceptRoads), which rejects crossing roads.
 * 3. Direction: items signed for clearly opposite traffic are dropped.
 */
export function matchCaltransItems(items: CaltransItem[], index: RouteIndex, evidencePoints: EvidencePoint[] = []): MatchedEvent[] {
  interface Cand {
    item: CaltransItem;
    distM: number;
    offRouteM: number;
    lat: number;
    lng: number;
    otherDistM: number | null;
    bothWithin100M: boolean;
  }
  const cands: Cand[] = [];
  for (const item of items) {
    const a = index.project(item.lat, item.lng, MAX_OFF_ROUTE_M);
    const b = item.endLat != null && item.endLng != null ? index.project(item.endLat, item.endLng, MAX_OFF_ROUTE_M) : null;
    if (!a && !b) continue;
    // Anchor the event where the trip first meets it.
    const useB = !!b && (!a || b.distM < a.distM);
    const first = useB ? b! : a!;
    cands.push({
      item,
      distM: first.distM,
      offRouteM: first.offRouteM,
      lat: useB ? item.endLat! : item.lat,
      lng: useB ? item.endLng! : item.lng,
      otherDistM: a && b ? (useB ? a.distM : b.distM) : null,
      bothWithin100M: !!a && !!b && a.offRouteM <= 100 && b.offRouteM <= 100,
    });
  }

  const evidence: RoadEvidence[] = cands.map((c) => ({
    road: c.item.road,
    distM: c.distM,
    otherDistM: c.otherDistM,
    bothWithin100M: c.bothWithin100M,
  }));
  const roads = acceptRoads([...evidence, ...projectEvidence(evidencePoints, index, 100)]);

  const out: MatchedEvent[] = [];
  for (const c of cands) {
    const { item } = c;
    if (!item.road || !roads.has(item.road)) continue;
    const dir = normDir(item.dirText);
    if (!directionAgrees(dir, index.bearingAt(c.distM, 20_000))) continue;
    out.push({
      id: item.id,
      source: 'caltrans',
      kind: item.kind,
      title: item.title,
      description: item.description,
      road: item.road,
      direction: dir,
      lat: c.lat,
      lng: c.lng,
      startUtcMs: item.startUtcMs,
      endUtcMs: item.endUtcMs,
      updatedUtcMs: item.updatedUtcMs,
      severity: item.severity,
      distM: c.distM,
      offRouteM: Math.round(c.offRouteM),
      url: CALTRANS_URL,
    });
  }
  return out;
}

/* ---------------------------------------------------------------- fetch */

const pad2 = (n: number) => String(n).padStart(2, '0');
export const caltransPath = (district: number, feed: Feed): string =>
  `d${district}/${feed}/${feed}StatusD${pad2(district)}.json`;

const PARSERS: Record<Exclude<Feed, 'cctv'>, (json: unknown, nowMs: number, evidence: EvidencePoint[]) => CaltransItem[]> = {
  cc: (j, _now, ev) => parseChainControls(j, ev),
  cms: (j, _now, ev) => parseMessageSigns(j, ev),
  rwis: parseWeatherStations,
  lcs: parseLaneClosures,
};

interface FeedData {
  items: CaltransItem[];
  cameras: CameraItem[];
  evidence: EvidencePoint[];
}

/**
 * Seen live (district 10 rwis): a station with two sensors is written as one object with the
 * entry key repeated and no comma between the values, which is not valid JSON. Split it into the
 * array of single-entry objects that the one-sensor case uses.
 */
export function repairSensorTables(text: string): string {
  return text.replace(/\}(\s*)"(ess\w+Entry)"\s*:/g, '}},$1{"$2":');
}

const cache = new Map<string, { at: number; data: FeedData }>();
/** Remembered after the first success so a missing proxy route costs one failed request, not thirty. */
let preferDirect = false;

async function loadFeed(district: number, feed: Feed, signal?: AbortSignal): Promise<FeedData> {
  const path = caltransPath(district, feed);
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < (feed === 'cctv' ? CAMERA_CACHE_TTL_MS : CACHE_TTL_MS)) return hit.data;

  const bases = preferDirect ? [CALTRANS_DIRECT_BASE] : [CALTRANS_PROXY_BASE, CALTRANS_DIRECT_BASE];
  let lastError: unknown;
  for (const base of bases) {
    try {
      const json = await getJson(`${base}/${path}`, signal, TIMEOUT_MS, repairSensorTables);
      if (!Array.isArray(obj(json).data)) throw new SyntaxError('Unexpected Caltrans response shape');
      if (base === CALTRANS_DIRECT_BASE) preferDirect = true;
      const evidence: EvidencePoint[] = [];
      const data: FeedData =
        feed === 'cctv'
          ? { items: [], cameras: parseCameras(json, evidence), evidence }
          : { items: PARSERS[feed](json, Date.now(), evidence), cameras: [], evidence };
      cache.set(path, { at: Date.now(), data });
      return data;
    } catch (err) {
      if (signal?.aborted) throw err;
      lastError = err;
    }
  }
  throw lastError;
}

export interface SourceResult {
  matched: MatchedEvent[];
  cameras: MatchedCamera[];
  status: RoadSourceStatus;
}

const LABEL = 'Caltrans';

export async function fetchCaltrans(index: RouteIndex, signal?: AbortSignal): Promise<SourceResult> {
  const status = (s: RoadSourceStatus['status'], note: string, fetched = true): RoadSourceStatus => ({
    id: 'caltrans',
    label: LABEL,
    status: s,
    note,
    fetchedAtMs: fetched ? Date.now() : null,
    attribution: CALTRANS_ATTRIBUTION,
  });

  const districts = districtsForRoute(index);
  if (districts.length === 0) {
    return { matched: [], cameras: [], status: status('notOnRoute', 'Route is not in California.', false) };
  }

  const jobs: { district: number; feed: Feed }[] = [];
  for (const d of districts) {
    jobs.push({ district: d, feed: 'lcs' }, { district: d, feed: 'cms' });
    if (CC_DISTRICTS.has(d)) jobs.push({ district: d, feed: 'cc' });
    if (RWIS_DISTRICTS.has(d)) jobs.push({ district: d, feed: 'rwis' });
    jobs.push({ district: d, feed: 'cctv' });
  }
  const results = await pooled(jobs, CONCURRENCY, signal, (j) => loadFeed(j.district, j.feed, signal));

  const items: CaltransItem[] = [];
  const cameraItems: CameraItem[] = [];
  const evidence: EvidencePoint[] = [];
  const failed: string[] = [];
  /** Camera lists that did not load. Not a failure of the source: conditions are still complete. */
  const camerasFailed: number[] = [];
  results.forEach((r, i) => {
    if (r.ok) {
      items.push(...r.value.items);
      for (const c of r.value.cameras) cameraItems.push(c);
      for (const e of r.value.evidence) evidence.push(e);
    } else if (jobs[i].feed === 'cctv') {
      camerasFailed.push(jobs[i].district);
    } else {
      const e = r.error;
      failed.push(`D${jobs[i].district} ${jobs[i].feed}${e instanceof HttpError ? ` (HTTP ${e.status})` : ''}`);
    }
  });
  const conditionJobs = jobs.filter((j) => j.feed !== 'cctv').length;
  const cameras = matchCameras(cameraItems, index, evidence);
  const camerasNotLoaded = camerasFailed.length > 0 ? ` Cameras not loaded${camerasFailed.length < districts.length ? ` for D${camerasFailed.join(', D')}` : ''}.` : '';
  if (failed.length === conditionJobs) {
    return {
      matched: [],
      cameras,
      status: status('unavailable', `Caltrans feeds could not be loaded.${camerasNotLoaded}`),
    };
  }

  const matched = matchCaltransItems(items, index, evidence);
  const count = (k: RoadEventKind) => matched.filter((m) => m.kind === k).length;
  const summary =
    onRouteSummary([
      count('laneClosure') + count('closure') > 0 ? countNoun(count('laneClosure') + count('closure'), 'closure') : null,
      count('chainControl') > 0 ? countNoun(count('chainControl'), 'chain control') : null,
      count('sign') > 0 ? countNoun(count('sign'), 'sign') : null,
      count('roadWeather') > 0 ? countNoun(count('roadWeather'), 'weather station') : null,
      cameras.length > 0 ? countNoun(cameras.length, 'camera') : null,
    ]) + camerasNotLoaded;
  return failed.length > 0
    ? { matched, cameras, status: status('partial', `${summary} Not loaded: ${failed.join(', ')}.`) }
    : { matched, cameras, status: status('ok', summary) };
}

/** Test hook. */
export function clearCaltransCache(): void {
  cache.clear();
  preferDirect = false;
}
