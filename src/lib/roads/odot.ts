/**
 * Oregon DOT road conditions from the TripCheck API (https://tripcheck.com/Pages/API).
 *
 * Upstream: https://api.odot.state.or.us/tripcheck/<path> (Azure API Management). Every request
 * needs a free subscription key in the `Ocp-Apim-Subscription-Key` header; without one the API
 * answers 401. Register at https://apiportal.odot.state.or.us/ and subscribe to the "TripCheck
 * Data" product. The key stays server-side: the client only calls the same-origin proxy
 * /api/roads/odot/<path>, which adds the header and answers 503 { "error": "odot_not_configured" }
 * when it has no key.
 *
 * Feeds used, all fetched whole and filtered here (73 to 170 kB each):
 *   Incidents       crashes, hazards, closures, road work on state highways   refreshed every 30 s
 *   Rw/Reports      crew road and weather reports with chain restrictions     every 5 min
 *   Dms/Status      message sign text                                        every minute
 *   Dms/Inventory   message sign locations                                   daily
 *   Cctv/Inventory  traffic cameras with their still-image URLs              daily
 * The `Bounds` filter is NOT used: the API rejects the whole request with HTTP 400 when any edge of
 * the box lies outside Oregon, which is always the case for a trip that crosses the state line.
 *
 * Shapes and code values below were taken from live responses and from the API's own metadata
 * feeds (Rw/Metadata, Incidents/Metadata), fetched 2026-11-13.
 */
import type { RoadEvent, RoadEventKind, RoadSourceStatus } from '../../types';
import { fmtClock, fmtDay, fmtTempF, wallTimeToUtcMs } from '../format';
import type { SourceResult } from './caltrans';
import {
  type CameraItem,
  type EvidencePoint,
  countNoun,
  matchCameras,
  onRouteSummary,
  HttpError,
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

export const ODOT_PROXY_BASE = '/api/roads/odot';
export const ODOT_ATTRIBUTION = 'Road conditions: Oregon Department of Transportation (TripCheck API). Cameras courtesy of ODOT.';
export const ODOT_REGISTER_URL = 'https://apiportal.odot.state.or.us/';
const ODOT_URL = 'https://www.tripcheck.com/';
const LABEL = 'ODOT TripCheck';
const PACIFIC = 'America/Los_Angeles';

const TIMEOUT_MS = 25_000;
const CACHE_TTL_MS = 3 * 60_000;
const INVENTORY_TTL_MS = 24 * 3_600_000;
const MAX_OFF_ROUTE_M = 300;

/** Rough box around Oregon. A false positive (e.g. southern Washington) only costs a few requests. */
const OREGON = { minLat: 41.99, maxLat: 46.3, minLng: -124.7, maxLng: -116.45 };

/** [minLng, minLat, maxLng, maxLat] of the part of the route inside Oregon; null if it never enters. */
export function oregonBounds(index: RouteIndex): [number, number, number, number] | null {
  let b: [number, number, number, number] | null = null;
  for (const [lng, lat] of index.pointsEvery(2000)) {
    if (lat < OREGON.minLat || lat > OREGON.maxLat || lng < OREGON.minLng || lng > OREGON.maxLng) continue;
    if (!b) b = [lng, lat, lng, lat];
    else b = [Math.min(b[0], lng), Math.min(b[1], lat), Math.max(b[2], lng), Math.max(b[3], lat)];
  }
  return b;
}

/* ------------------------------------------------------- code tables */
/* From Rw/Metadata and Incidents/Metadata. */

const WEATHER: Record<number, string> = {
  1: 'Clear',
  2: 'Partly cloudy',
  3: 'Overcast',
  4: 'Ground fog',
  5: 'Intermittent showers',
  6: 'Rain',
  7: 'Snow flurries',
  8: 'Hard or continuous snow',
  9: 'Severe weather alert',
  91: 'Severe weather alert: freezing rain',
  92: 'Severe weather alert: high winds',
  93: 'Severe weather alert: whiteout',
  94: 'Severe weather alert: dust storm',
  95: 'Severe weather alert: falling trees',
};
const ROAD: Record<number, string> = {
  1: 'bare pavement',
  2: 'spots of ice',
  3: 'black ice',
  4: 'standing water or flooding',
  5: 'snow pack breaking up',
  6: 'packed snow',
};
/** Oregon chain law conditions, ODOT's own wording. */
const DRIVING_RESTRICTION: Record<string, string> = {
  A: 'Carry chains or traction tires',
  B: 'Chains required on vehicles towing or over 10,000 GVW',
  B1: 'Chains required on vehicles towing or single drive axle over 10,000 GVW',
  C: 'Chains required. Traction tires allowed in place of chains on vehicles under 10,000 GVW and not towing. Vehicles towing must use chains',
  D: 'Chains required. Traction tires alone are not sufficient',
};
/** Incident impact-id. 3 was not present in the live sample; it sits between "20 min - 2 h" and "Closure". */
const IMPACT_SEVERITY: Record<string, RoadEvent['severity']> = {
  '0': 'info', // Informational Only
  '1': 'minor', // Estimated delay under 20 minutes
  '2': 'major', // Estimated delay of 20 minutes - 2 hours
  '3': 'major',
  '4': 'closed', // Closure
  '5': 'closed', // Seasonal Closure
  '6': 'info', // Unconfirmed
  '7': 'info', // No to Minimum Delay
};

/* -------------------------------------------------------------- parsing */

export interface OdotItem {
  id: string;
  kind: RoadEventKind;
  title: string;
  description: string;
  road: string | null;
  dirText: string | null;
  lat: number;
  lng: number;
  endLat?: number;
  endLng?: number;
  startUtcMs: number | null;
  endUtcMs: number | null;
  updatedUtcMs: number | null;
  severity: RoadEvent['severity'];
  url?: string | null;
}

type Rec = Record<string, unknown>;
const obj = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const num = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
/** The API sends booleans as the strings "true" / "false". */
const bool = (v: unknown): boolean | null =>
  typeof v === 'boolean' ? v : /^true$/i.test(str(v)) ? true : /^false$/i.test(str(v)) ? false : null;
const validCoord = (lat: number, lng: number): boolean => lat > 41 && lat < 47 && lng > -125.5 && lng < -116;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * Find the row array in a TripCheck JSON envelope: under any of `names` at the top level (the live
 * shape: { "organization-information": {...}, "incidents": [...] }), one level down, or the body
 * itself if it is an array.
 */
export function rows(json: unknown, names: string[]): Rec[] {
  if (Array.isArray(json)) return json.map(obj);
  const top = obj(json);
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  for (const [k, v] of Object.entries(top)) {
    if (!wanted.has(k.toLowerCase())) continue;
    if (Array.isArray(v)) return v.map(obj);
    for (const [k2, v2] of Object.entries(obj(v))) {
      if (wanted.has(k2.toLowerCase()) && Array.isArray(v2)) return v2.map(obj);
    }
  }
  return [];
}

/**
 * Timestamps. Live data has both forms: "2026-11-13T20:01:31.713-08:00" (with offset) and, in
 * project schedules, "2026-11-13T22:00:00" (no offset: Oregon wall-clock time, read as Pacific).
 */
export function odotTimeToUtcMs(v: unknown): number | null {
  const s = str(v);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) return null;
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const ms = Date.parse(s);
    return Number.isFinite(ms) ? ms : null;
  }
  const ms = wallTimeToUtcMs(s.slice(0, 16), PACIFIC);
  return Number.isFinite(ms) ? ms : null;
}

/** "I5" -> "I-5", "US97" -> "US-97", "OR99E" -> "OR-99E", "US30BY" -> "US-30BY". */
export function odotRoad(routeId: unknown): string | null {
  const s = str(routeId).toUpperCase().replace(/\s+/g, '');
  if (!s) return null;
  const m = /^([A-Z]+)-?(\d+[A-Z]*)$/.exec(s);
  return m ? `${m[1]}-${m[2]}` : s;
}

/** Comments carry HTML comments and markdown links; keep the words, and report the first link. */
function cleanText(raw: string): { text: string; url: string | null } {
  let url: string | null = null;
  const text = raw
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, (_m, label: string, href: string) => {
      url ??= href;
      return label;
    })
    .replace(/<!--[\s\S]*$/, ' ') // unterminated comment (text cut off upstream)
    .replace(/\[([^\]]*)\]\([^)]*$/, '$1') // unterminated link
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s*•\s*/g, ' • ')
    .replace(/\s+/g, ' ')
    .trim();
  return { text, url };
}

const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);
const when = (ms: number): string => `${fmtDay(ms, PACIFIC)} ${fmtClock(ms, PACIFIC)}`;

/**
 * Incidents feed. One record per event on a state highway.
 * - `is-active` false with no schedule is dropped (nothing is happening and nothing is planned).
 * - `schedule.project-schedule` is the span of the whole project (often years), or the window of a
 *   planned one-off closure. It becomes startUtcMs / endUtcMs; the nightly hours inside a long
 *   project are only in the free-text comments, which are passed through.
 * - Kind comes from event-type-id (RW road work, VH vehicle incident, OB obstruction, ...), and a
 *   closure is recognised from impact-id 4 / 5 unless only ramps or a rest area are affected.
 */
export function parseOdotIncidents(json: unknown, nowMs: number = Date.now(), evidence?: EvidencePoint[]): OdotItem[] {
  const out: OdotItem[] = [];
  for (const r of rows(json, ['incidents'])) {
    const loc = obj(r.location);
    const start = obj(loc['start-location']);
    const end = obj(loc['end-location']);
    const lat = num(start['start-lat']);
    const lng = num(start['start-long']);
    if (!validCoord(lat, lng)) continue;
    const endLat = num(end['end-lat']);
    const endLng = num(end['end-long']);
    const road = odotRoad(loc['route-id']);
    evidence?.push({ road, lat, lng });

    const active = bool(r['is-active']);
    const proj = obj(obj(r.schedule)['project-schedule']);
    let startUtcMs = odotTimeToUtcMs(proj['start-date-time']);
    let endUtcMs = odotTimeToUtcMs(proj['end-date-time']);
    if (endUtcMs != null && endUtcMs < nowMs) {
      if (active !== true) continue; // planned window is over
      // Still marked active after its planned end: the schedule is stale, the condition is not.
      startUtcMs = null;
      endUtcMs = null;
    }
    const scheduled = startUtcMs != null || endUtcMs != null;
    if (active === false && !scheduled) continue;

    const type = str(r['event-type-id']).toUpperCase();
    const subtype = str(r['event-subtype-id']);
    const impactId = str(r['impact-id']);
    const impact = str(r['impact-desc']);
    const headline = cleanText(str(r.headline)).text;
    const { text: comments, url: commentUrl } = cleanText(str(r.comments));

    const laneCount = list(obj(r['travel-lanes'])['affected-lanes']).length;
    const rampCount = list(obj(r['off-hwy-lanes'])['affected-lanes']).length;
    const rampOnly = rampCount > 0 && laneCount === 0;
    const restArea = subtype === '7' || /rest area/i.test(headline);
    const roadClosed = (impactId === '4' || impactId === '5') && !rampOnly && !restArea;

    const kind: RoadEventKind = roadClosed
      ? 'closure'
      : type === 'RW'
        ? 'roadwork'
        : type === 'VH' || type === 'OB' || type === 'CN' || type === 'DS'
          ? 'incident'
          : type === 'WT'
            ? 'roadWeather'
            : 'other';
    let severity: RoadEvent['severity'] = roadClosed ? 'closed' : (IMPACT_SEVERITY[impactId] ?? 'minor');
    if (!roadClosed && severity === 'closed') severity = rampOnly ? 'minor' : 'info'; // ramp or rest area closed
    // A crash or debris on the road deserves at least a glance even when ODOT expects little delay.
    if (severity === 'info' && (type === 'VH' || type === 'OB') && impactId === '7') severity = 'minor';

    const dirText = str(loc.direction) || null;
    // location-desc usually already starts with the route ("I-5, 5 miles North of Woodburn").
    const desc = str(start['location-desc']) || str(loc['location-name']);
    const dir = normDir(dirText);
    const where =
      road && desc.toUpperCase().startsWith(road.toUpperCase())
        ? `${road}${dir ? ` ${dir}` : ''}${desc.slice(road.length)}`
        : [road, dir, desc].filter(Boolean).join(' ');
    // Most road work carries the same boilerplate headline; lead with the place instead.
    const boilerplate = /^Road construction is occurring\./i.test(headline);
    const lanes = list(obj(r['travel-lanes'])['affected-lanes'])
      .map((l) => [str(obj(l).direction), str(obj(l)['lane-type']).replace(/-/g, ' ')].filter(Boolean).join(' '))
      .filter(Boolean);
    const dayYear = (ms: number) => `${fmtDay(ms, PACIFIC)}, ${new Date(ms - 8 * 3_600_000).getUTCFullYear()}`;
    const window = !scheduled
      ? ''
      : active === false
        ? `Planned ${startUtcMs != null ? when(startUtcMs) : 'now'} to ${endUtcMs != null ? when(endUtcMs) : 'until further notice'} Pacific.`
        : `Project dates ${startUtcMs != null ? dayYear(startUtcMs) : 'now'} to ${
            endUtcMs != null ? dayYear(endUtcMs) : 'until further notice'
          }.`;
    out.push({
      id: `odot-inc-${str(r['incident-id']) || str(r['event-id'])}`,
      kind,
      title: clip(
        boilerplate && where
          ? `Road construction: ${where}`
          : headline || `${kind === 'roadwork' ? 'Road work' : 'Incident'}${where ? `: ${where}` : ''}`,
        140,
      ),
      description: [
        boilerplate ? headline : where ? `${where}.` : '',
        impact ? `${impact}.` : '',
        lanes.length ? `Affected: ${[...new Set(lanes)].join(', ')}.` : '',
        rampOnly ? 'Ramps only.' : '',
        window,
        clip(comments, 600),
      ]
        .filter(Boolean)
        .join(' '),
      road,
      dirText,
      lat,
      lng,
      ...(validCoord(endLat, endLng) ? { endLat, endLng } : {}),
      startUtcMs,
      endUtcMs,
      updatedUtcMs: odotTimeToUtcMs(r['update-time']) ?? odotTimeToUtcMs(r['create-time']),
      severity,
      url: str(r['info-url']) || commentUrl,
    });
  }
  return out;
}

/**
 * Road and weather reports: what ODOT crews report for a stretch of highway, including Oregon's
 * chain law condition ("driving-restriction"). This is Oregon's equivalent of chain controls.
 *
 * Kept: any stretch with a driving restriction (A to D), a commercial-vehicle restriction, wintry
 * pavement, or snow / severe weather. Dropped: "no restriction" stretches with nothing wintry.
 * Restriction A ("carry chains or traction tires") is the standing snow-zone notice on most
 * mountain stretches all winter, so on its own it is informational.
 */
export function parseOdotRoadReports(json: unknown, nowMs: number = Date.now(), evidence?: EvidencePoint[]): OdotItem[] {
  const out: OdotItem[] = [];
  for (const r of rows(json, ['road-weather-reports'])) {
    const loc = obj(r.location);
    const start = obj(loc['start-location']);
    const end = obj(loc['end-location']);
    const lat = num(start['start-lat']);
    const lng = num(start['start-long']);
    if (!validCoord(lat, lng)) continue;
    const endLat = num(end['end-lat']);
    const endLng = num(end['end-long']);
    const road = odotRoad(loc['route-id']);
    if (evidence) {
      evidence.push({ road, lat, lng });
      if (validCoord(endLat, endLng)) evidence.push({ road, lat: endLat, lng: endLng });
    }
    const expiry = odotTimeToUtcMs(r['expiry-time']);
    if (expiry != null && expiry < nowMs) continue;

    const restriction = str(obj(r['driving-restriction'])['restriction-id']).toUpperCase();
    const restricted = restriction !== '' && restriction !== '0';
    const cvr = obj(r['commercial-vehicle-restriction']);
    const cvrId = num(cvr['restriction-id']);
    const cvrActive = Number.isFinite(cvrId) && cvrId !== 0;
    const weatherId = num(obj(r['weather-conditions'])['weather-id']);
    const roadId = num(obj(r['road-conditions'])['road-cond-id']);
    const icy = roadId === 2 || roadId === 3 || roadId === 5 || roadId === 6;
    const snowing = weatherId === 7 || weatherId === 8 || weatherId >= 9;
    const fog = weatherId === 4;
    if (!restricted && !cvrActive && !icy && !snowing && !fog && roadId !== 4) continue;

    const chainsRequired = /^(B|B1|C|D)$/.test(restriction);
    const severity: RoadEvent['severity'] = chainsRequired
      ? 'major'
      : icy || weatherId >= 8 || roadId === 4
        ? 'minor'
        : cvrActive || snowing || fog
          ? 'minor'
          : 'info';

    const name = str(loc['location-name']).replace(/\b\w+/g, (w) => (/^(NB|SB|EB|WB|US|OR|I)$/.test(w) ? w : w[0] + w.slice(1).toLowerCase()));
    const place = [road, name].filter(Boolean).join(' ');
    const airC = num(r['air-temperature']);
    const snowRate = num(r['snowfall-accum-rate']);
    const snowDepth = num(r['adjacent-snow-depth']);
    const restrictionText = DRIVING_RESTRICTION[restriction] ?? (restricted ? `Driving restriction code ${restriction}` : '');
    const cvrText = cvrActive ? str(cvr['restriction-type']) || 'restriction in effect' : '';
    const mpStart = num(start['start-milepost']);
    const mpEnd = num(end['end-milepost']);

    const title = restricted
      ? chainsRequired
        ? `Chains required (condition ${restriction}): ${place}`
        : `Snow zone, carry chains or traction tires: ${place}`
      : cvrActive
        ? `${cvrText}: ${place}`
        : `Road report: ${ROAD[roadId] ?? WEATHER[weatherId] ?? 'conditions'}, ${place}`;
    out.push({
      id: `odot-rw-${str(r['station-id'])}`,
      kind: restricted ? 'chainControl' : 'roadWeather',
      title,
      description: [
        restrictionText ? `${restrictionText}.` : '',
        cvrText ? `Commercial vehicles: ${cvrText}${cvrId === 1 ? ' (visibility under 500 feet)' : ''}.` : '',
        WEATHER[weatherId] ? `Weather: ${WEATHER[weatherId].toLowerCase()}.` : '',
        ROAD[roadId] ? `Road: ${ROAD[roadId]}.` : '',
        Number.isFinite(airC) ? `Air ${fmtTempF(airC)}.` : '',
        // ODOT does not publish units for these two; -1 means "no report". Shown as reported.
        snowRate > 0 ? `Snowfall rate reading ${snowRate}.` : '',
        snowDepth > 0 ? `Roadside snow depth reading ${snowDepth}.` : '',
        Number.isFinite(mpStart) && Number.isFinite(mpEnd) ? `Mileposts ${mpStart} to ${mpEnd}.` : '',
        cleanText(str(r.comments)).text,
      ]
        .filter(Boolean)
        .join(' '),
      road,
      dirText: str(loc.direction) || (/\b(NB|SB|EB|WB)\b/.exec(str(loc['location-name'])) ?? [null])[0],
      lat,
      lng,
      ...(validCoord(endLat, endLng) ? { endLat, endLng } : {}),
      startUtcMs: null,
      endUtcMs: null,
      updatedUtcMs: odotTimeToUtcMs(r['entry-time']),
      severity,
    });
  }
  return out;
}

const TRAVEL_TIME = /\bTRAVEL TIME\b|\b\d+\s*MIN(S|UTES?)?\b|\bMIN(S|UTES)?\s+TO\b/i;
/** Permanent warnings shown year-round on curve-warning signs: not news. */
const STANDING_MESSAGE = /^(CAUTION )?SHARP CURVES AHEAD( USE CAUTION)?$/i;

/**
 * Message signs: Dms/Status has the text, Dms/Inventory the location; joined on device-id.
 * Kept classes: VMS_GP (general purpose), VMS_Drum (chain restriction signs), VMS_HWS (high wind).
 * Dropped: variable speed limits (VMS_VSS), travel-time and "miles ahead" signs (VMS_TT, VMS_Rider),
 * blank signs, travel times, standing curve warnings, and signs not in service.
 */
export function parseOdotSigns(statusJson: unknown, inventoryJson: unknown, evidence?: EvidencePoint[]): OdotItem[] {
  const where = new Map<string, Rec>();
  for (const r of rows(inventoryJson, ['dms-inventory-items'])) {
    where.set(str(r['device-id']), r);
    const lat = num(r.latitude);
    const lng = num(r.longitude);
    if (validCoord(lat, lng)) evidence?.push({ road: odotRoad(r['route-id']), lat, lng });
  }
  const out: OdotItem[] = [];
  for (const r of rows(statusJson, ['dmsItems'])) {
    const inv = where.get(str(r['device-id']));
    if (!inv) continue;
    const lat = num(inv.latitude);
    const lng = num(inv.longitude);
    if (!validCoord(lat, lng)) continue;
    const cls = str(inv.class);
    if (!/^VMS_(GP|Drum|HWS)$/i.test(cls)) continue;
    if (!/^in service$/i.test(str(r['dms-device-status']))) continue;
    const m = obj(r.dmsCurrentMessage);
    const page = (p: 1 | 2) =>
      [1, 2, 3]
        .map((i) => str(m[`phase${p}Line${i}`]))
        .filter(Boolean)
        .join(' ');
    const pages = [page(1), page(2)].filter(Boolean);
    const text = pages.join(' / ');
    const flat = pages.join(' ');
    if (!text || TRAVEL_TIME.test(flat) || STANDING_MESSAGE.test(flat)) continue;
    const road = odotRoad(inv['route-id']);
    const name = str(inv['device-name']);
    out.push({
      id: `odot-dms-${str(r['device-id'])}`,
      kind: 'sign',
      title: `Message sign: ${flat}`,
      description: `${text}. Sign: ${name || road || 'ODOT'}.`,
      road,
      dirText: (/\b(NB|SB|EB|WB)\b/i.exec(name) ?? [null])[0],
      lat,
      lng,
      startUtcMs: null,
      endUtcMs: null,
      updatedUtcMs: null,
      severity: /\bCLOSED\b|\bCLOSURE\b|CHAINS REQUIRED/i.test(flat)
        ? 'major'
        : /SNOW|ICE|ICY|WIND|FOG|CRASH|ACCIDENT|BLOCKED|FLOOD|FIRE|SLIDE|DETOUR|CONGESTION|ROADWORK|ROAD WORK|CHAINS/i.test(flat)
          ? 'minor'
          : 'info',
    });
  }
  return out;
}

/**
 * Cameras (Cctv/Inventory, live envelope key "CCTVInventoryRequest"). `cctv-url` is an http://
 * address on www.TripCheck.com, sometimes with spaces in it; the same file is served over https,
 * so the URL is upgraded and encoded. `cctv-other` is the readable location. There is no
 * in-service flag, no per-camera refresh rate (ODOT says most update every 5 minutes) and no
 * stream. Cameras on county and city roads carry route-id "CNTY" / "City".
 */
export function parseOdotCameras(json: unknown, evidence?: EvidencePoint[]): CameraItem[] {
  const out: CameraItem[] = [];
  for (const r of rows(json, ['CCTVInventoryRequest', 'cctv-inventory-items'])) {
    const lat = num(r.latitude);
    const lng = num(r.longitude);
    const raw = str(r['cctv-url']);
    if (!validCoord(lat, lng) || !/^https?:\/\//i.test(raw)) continue;
    const routeId = str(r['route-id']);
    const road = /^(cnty|city|local)$/i.test(routeId) ? null : odotRoad(routeId);
    evidence?.push({ road, lat, lng });
    const device = str(r['device-name']);
    const name = str(r['cctv-other']) || device;
    // Device names end in the direction, with or without a space: "OR42 at Camas Mtn EB", "AstoriaUS101MeglerBrNB".
    const dir = /(NB|SB|EB|WB)$/.exec(device) ?? /\b(NB|SB|EB|WB)\b/.exec(name);
    let imageUrl = raw.replace(/^http:\/\//i, 'https://').replace(/^https:\/\/(www\.)?tripcheck\.com/i, 'https://www.tripcheck.com');
    try {
      imageUrl = encodeURI(decodeURI(imageUrl));
    } catch {
      imageUrl = imageUrl.replace(/ /g, '%20');
    }
    out.push({
      id: `odot-cctv-${str(r['device-id'])}`,
      source: 'odot',
      name,
      road,
      dirText: dir ? dir[1] : null,
      lat,
      lng,
      imageUrl,
      streamUrl: null,
      pageUrl: null,
      refreshSeconds: null,
      inService: true,
    });
  }
  return out;
}

/* ------------------------------------------------------------- matching */

/** Same three tests as Caltrans: on the line, on a road the trip follows, not the opposite direction. */
export function matchOdotItems(items: OdotItem[], index: RouteIndex, evidencePoints: EvidencePoint[] = []): MatchedEvent[] {
  const cands = [];
  for (const item of items) {
    const a = index.project(item.lat, item.lng, MAX_OFF_ROUTE_M);
    const b = item.endLat != null && item.endLng != null ? index.project(item.endLat, item.endLng, MAX_OFF_ROUTE_M) : null;
    if (!a && !b) continue;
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
      source: 'odot',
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
      url: item.url || ODOT_URL,
    });
  }
  return out;
}

/* ---------------------------------------------------------------- fetch */

const cache = new Map<string, { at: number; json: unknown }>();

async function load(path: string, ttlMs: number, signal?: AbortSignal): Promise<unknown> {
  const url = `${ODOT_PROXY_BASE}/${path}`;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttlMs) return hit.json;
  const json = await getJson(url, signal, TIMEOUT_MS);
  cache.set(url, { at: Date.now(), json });
  return json;
}

const NEEDS_KEY_NOTE = 'Needs an ODOT API key (apiportal.odot.state.or.us).';

/** No key (proxy says so), key rejected (401), or no proxy route at all (HTML or 404). Not a 400 or 429. */
function needsKey(err: unknown): boolean {
  if (err instanceof SyntaxError) return true; // proxy route missing: the dev server answered with HTML
  if (!(err instanceof HttpError)) return false;
  if (err.status === 401 || err.status === 404) return true;
  return err.status === 503 && obj(err.body).error === 'odot_not_configured';
}

export async function fetchOdot(index: RouteIndex, signal?: AbortSignal): Promise<SourceResult> {
  const status = (s: RoadSourceStatus['status'], note: string, fetched = true): RoadSourceStatus => ({
    id: 'odot',
    label: LABEL,
    status: s,
    note,
    fetchedAtMs: fetched ? Date.now() : null,
    attribution: ODOT_ATTRIBUTION,
  });

  if (!oregonBounds(index)) return { matched: [], cameras: [], status: status('notOnRoute', 'Route does not enter Oregon.', false) };

  const evidence: EvidencePoint[] = [];
  const jobs = [
    { name: 'incidents', run: async () => parseOdotIncidents(await load('Incidents', CACHE_TTL_MS, signal), Date.now(), evidence) },
    {
      name: 'road and weather reports',
      run: async () => parseOdotRoadReports(await load('Rw/Reports', CACHE_TTL_MS, signal), Date.now(), evidence),
    },
    {
      name: 'message signs',
      run: async () => {
        const [st, inv] = await Promise.all([load('Dms/Status', CACHE_TTL_MS, signal), load('Dms/Inventory', INVENTORY_TTL_MS, signal)]);
        return parseOdotSigns(st, inv, evidence);
      },
    },
  ];
  // Cameras ride along in the same pass, but their failure never changes the source status.
  const cameraJob: Promise<CameraItem[] | null> = load('Cctv/Inventory', INVENTORY_TTL_MS, signal).then(
    (j) => parseOdotCameras(j, evidence),
    () => null,
  );
  const results = await pooled(jobs, 3, signal, (j) => j.run());
  const cameraItems = await cameraJob;
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
  const cameras = cameraItems ? matchCameras(cameraItems, index, evidence) : [];
  const camerasNotLoaded = cameraItems ? '' : ' Cameras not loaded.';

  const failures = results.flatMap((r, i) => (r.ok ? [] : [{ name: jobs[i].name, error: r.error }]));
  if (failures.some((f) => needsKey(f.error))) return { matched: [], cameras: [], status: status('needsKey', NEEDS_KEY_NOTE, false) };
  const why = (e: unknown) => (e instanceof HttpError ? ` (HTTP ${e.status}${e.status === 429 ? ', rate limited' : ''})` : '');
  if (failures.length === jobs.length) {
    return {
      matched: [],
      cameras,
      status: status('unavailable', `ODOT could not be loaded${why(failures[0].error)}.${camerasNotLoaded}`),
    };
  }

  const items = results.flatMap((r) => (r.ok ? r.value : []));
  const matched = matchOdotItems(items, index, evidence);
  const count = (...kinds: RoadEventKind[]) => matched.filter((m) => kinds.includes(m.kind)).length;
  const chainsRequired = matched.filter((m) => m.kind === 'chainControl' && m.severity === 'major').length;
  const snowZones = count('chainControl');
  const summary =
    onRouteSummary([
      count('incident', 'closure', 'other') > 0 ? countNoun(count('incident', 'closure', 'other'), 'incident') : null,
      count('roadwork') > 0 ? countNoun(count('roadwork'), 'road work zone') : null,
      snowZones > 0 ? `${countNoun(snowZones, 'snow zone')}${chainsRequired > 0 ? ` (${chainsRequired} requiring chains)` : ''}` : null,
      count('roadWeather') > 0 ? countNoun(count('roadWeather'), 'road report') : null,
      count('sign') > 0 ? countNoun(count('sign'), 'sign') : null,
      cameras.length > 0 ? countNoun(cameras.length, 'camera') : null,
    ]) + camerasNotLoaded;
  return failures.length > 0
    ? { matched, cameras, status: status('partial', `${summary} Not loaded: ${failures.map((f) => `${f.name}${why(f.error)}`).join(', ')}.`) }
    : { matched, cameras, status: status('ok', summary) };
}

/** Test hook. */
export function clearOdotCache(): void {
  cache.clear();
}
