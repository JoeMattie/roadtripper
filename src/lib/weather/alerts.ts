/**
 * NWS active alerts along the route (api.weather.gov: keyless, US only, `access-control-allow-origin: *`,
 * works from a browser without a custom User-Agent).
 *
 * What the live API showed (2026-11-14, CA/OR/WA): all 40 active alerts had `geometry: null`. Zone-based
 * products (wind advisories, winter storm warnings, ...) carry only `affectedZones` URLs; polygons come
 * with short-fused warnings only. `/zones?id=...&include_geometry=true` does not return geometry in bulk
 * and a single zone polygon is about 75 kB, so instead of downloading zone shapes this module asks NWS
 * which zones each route sample is in (`/zones?point=lat,lng`, small, HTTP-cacheable for 30 days) and
 * matches on zone id. That is one request per sample the first time a route is seen (cached per
 * location for the session), plus ONE alerts request for all states on the route (`area=CA,OR,WA`).
 */
import type { AlertsResult, TripTimeline, WxAlert } from '../../types';
import { cacheGet, cachePut, coordKey, mapLimit, roundCoord } from './openMeteo';
import { cachedNwsPoint, nwsGetJson } from './nws';

const ZONE_CONCURRENCY = 6;
/**
 * Each request has its own 15 s timeout; this bounds the zone lookups as a whole. When it runs out the
 * alerts are still fetched and matched against the samples whose zones are known (status 'partial').
 */
let TOTAL_BUDGET_MS = 60_000;
/** Test hook: change the zone-lookup budget. */
export function setAlertsBudgetMs(ms: number): void {
  TOTAL_BUDGET_MS = ms;
}

interface NwsFeature {
  id?: string;
  geometry: { type: string; coordinates: unknown } | null;
  properties: Record<string, unknown>;
}

/* ---------------------------------------------------------------- geometry */

type Ring = number[][];

function inRing(lng: number, lat: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Point in GeoJSON Polygon / MultiPolygon (holes respected). Other geometry types never match. */
export function pointInGeometry(lng: number, lat: number, geometry: { type: string; coordinates: unknown } | null): boolean {
  if (!geometry) return false;
  const polys: Ring[][] =
    geometry.type === 'Polygon'
      ? [geometry.coordinates as Ring[]]
      : geometry.type === 'MultiPolygon'
        ? (geometry.coordinates as Ring[][])
        : [];
  for (const rings of polys) {
    if (!rings.length || !inRing(lng, lat, rings[0])) continue;
    let inHole = false;
    for (let h = 1; h < rings.length; h++) {
      if (inRing(lng, lat, rings[h])) {
        inHole = true;
        break;
      }
    }
    if (!inHole) return true;
  }
  return false;
}

/* ------------------------------------------------------------------- zones */

/** Zone ids as "type/ID" (e.g. "forecast/CAZ081", "county/CAC093", "fire/CAZ281"); [] outside NWS coverage. */
async function zonesForPoint(lat: number, lng: number, signal?: AbortSignal): Promise<string[] | null> {
  const key = `z|${coordKey(lat, lng)}`;
  const hit = cacheGet<string[]>(key);
  if (hit) return hit;
  // The NWS forecast source's `/points` lookup already lists the same three zones: reuse it.
  const shared = cachedNwsPoint(lat, lng);
  if (shared) return shared.zones;
  try {
    const json = (await nwsGetJson(`/zones?point=${roundCoord(lat)},${roundCoord(lng)}`, signal, 15_000)) as {
      features?: NwsFeature[];
    };
    const ids: string[] = [];
    for (const f of json.features ?? []) {
      const m = /\/zones\/([a-z]+)\/([A-Z0-9]+)$/.exec(String(f.id ?? f.properties?.['@id'] ?? ''));
      if (m) ids.push(`${m[1]}/${m[2]}`);
    }
    cachePut(key, ids);
    return ids;
  } catch (e) {
    if (signal?.aborted) throw e;
    return null;
  }
}

/* ------------------------------------------------------------------ alerts */

const SEVERITIES = ['Extreme', 'Severe', 'Moderate', 'Minor', 'Unknown'] as const;

function toMs(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

function overlaps(alert: Pick<WxAlert, 'onsetUtcMs' | 'endsUtcMs' | 'sampleIndices'>, timeline: TripTimeline): boolean {
  const a = alert.onsetUtcMs ?? -Infinity;
  const b = alert.endsUtcMs ?? Infinity;
  for (const i of alert.sampleIndices) {
    const s = timeline.samples[i];
    if (s && s.etaUtcMs >= a && s.etaUtcMs <= b) return true;
  }
  return false;
}

const unavailable = (note: string): AlertsResult => ({ alerts: [], status: 'unavailable', note, fetchedAtMs: Date.now() });

/**
 * Active NWS alerts that touch the route. Only alerts matching at least one sample are returned,
 * ordered by severity then onset. Never throws: outside the US, or on failure, the result is
 * `status: 'unavailable'` with the reason in `note`. `status: 'partial'` means some samples could not
 * be matched to NWS zones.
 *
 * Matching: a sample belongs to an alert if it lies inside the alert's polygon (when it has one) or
 * in one of the alert's affected zones (public forecast, county, or fire weather zone). Matching is
 * at the route samples only, so an alert area the route clips for less than the sample spacing can
 * be missed, and marine zones are ignored.
 */
export async function fetchAlerts(timeline: TripTimeline, callerSignal?: AbortSignal): Promise<AlertsResult> {
  const budget = new AbortController();
  const onAbort = () => budget.abort();
  callerSignal?.addEventListener('abort', onAbort, { once: true });
  if (callerSignal?.aborted) budget.abort();
  const timer = setTimeout(() => budget.abort(), TOTAL_BUDGET_MS);
  const signal = budget.signal;
  try {
    const samples = timeline.samples;
    if (samples.length === 0) return unavailable('No route.');

    const zones: (string[] | null)[] = new Array<string[] | null>(samples.length).fill(null);
    let outOfTime = false;
    try {
      await mapLimit(samples, ZONE_CONCURRENCY, async (s, i) => {
        zones[i] = await zonesForPoint(s.lat, s.lng, signal);
      });
    } catch (e) {
      if (callerSignal?.aborted) throw e;
      if (!signal.aborted) throw e;
      outOfTime = true; // keep the zones found so far
    }
    const failedZones = zones.filter((z) => z == null).length;
    const states = new Set<string>();
    for (const z of zones) for (const id of z ?? []) states.add(id.split('/')[1].slice(0, 2));
    if (states.size === 0) {
      return unavailable(
        failedZones === samples.length
          ? outOfTime
            ? `NWS alerts unavailable (${TOTAL_BUDGET_MS / 1000} s limit).`
            : 'NWS alerts unavailable (api.weather.gov did not respond).'
          : 'NWS alerts cover the US only.',
      );
    }

    const area = [...states].sort().join(',');
    let features: NwsFeature[];
    try {
      // Not under the zone budget: it may already have run out, and this one request is the point of it all.
      const json = (await nwsGetJson(`/alerts/active?status=actual&area=${area}`, callerSignal, 15_000)) as {
        features?: NwsFeature[];
      };
      features = json.features ?? [];
    } catch (e) {
      if (callerSignal?.aborted) throw e;
      return unavailable(`NWS alerts unavailable (${e instanceof Error ? e.message : 'network error'}).`);
    }

    const alerts: WxAlert[] = [];
    for (const f of features) {
      const p = f.properties ?? {};
      const alertZones = new Set<string>();
      for (const u of (p.affectedZones as string[] | undefined) ?? []) {
        const m = /\/zones\/([a-z]+)\/([A-Z0-9]+)$/.exec(u);
        if (m) alertZones.add(`${m[1]}/${m[2]}`);
      }
      const sampleIndices: number[] = [];
      for (let i = 0; i < samples.length; i++) {
        const z = zones[i];
        if ((z && z.some((id) => alertZones.has(id))) || (f.geometry && pointInGeometry(samples[i].lng, samples[i].lat, f.geometry))) {
          sampleIndices.push(i);
        }
      }
      if (sampleIndices.length === 0) continue;
      const sev = String(p.severity ?? 'Unknown');
      const id = String(p.id ?? f.id ?? '');
      const alert: WxAlert = {
        id,
        event: String(p.event ?? 'Alert'),
        severity: (SEVERITIES as readonly string[]).includes(sev) ? (sev as WxAlert['severity']) : 'Unknown',
        headline: String(p.headline ?? p.event ?? ''),
        description: String(p.description ?? ''),
        areaDesc: String(p.areaDesc ?? ''),
        onsetUtcMs: toMs(p.onset) ?? toMs(p.effective),
        // `ends` is the event end; `expires` is only when this message is superseded, used as a fallback.
        endsUtcMs: toMs(p.ends) ?? toMs(p.expires),
        sampleIndices,
        overlapsTrip: false,
        url: typeof p['@id'] === 'string' ? (p['@id'] as string) : id ? `https://api.weather.gov/alerts/${id}` : null,
      };
      alert.overlapsTrip = overlaps(alert, timeline);
      alerts.push(alert);
    }
    alerts.sort(
      (a, b) =>
        SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) ||
        (a.onsetUtcMs ?? 0) - (b.onsetUtcMs ?? 0) ||
        a.sampleIndices[0] - b.sampleIndices[0],
    );

    const outside = zones.filter((z) => z != null && z.length === 0).length;
    const parts = [`Active NWS alerts for ${[...states].sort().join(', ')}.`];
    if (failedZones > 0) {
      parts.push(
        outOfTime
          ? `${samples.length - failedZones} of ${samples.length} points checked (${TOTAL_BUDGET_MS / 1000} s limit).`
          : `${failedZones} of ${samples.length} points not checked (zone lookup failed).`,
      );
    }
    if (outside > 0) parts.push(`${outside} points outside NWS coverage.`);
    return { alerts, status: failedZones > 0 ? 'partial' : 'ok', note: parts.join(' '), fetchedAtMs: Date.now() };
  } catch (e) {
    if (callerSignal?.aborted) return unavailable('Cancelled.');
    return unavailable(`NWS alerts unavailable (${e instanceof Error ? e.message : 'unknown error'}).`);
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Recompute `overlapsTrip` for a new timeline without refetching. Valid when only timing changed
 * (departure, stops, pace): sample locations, and so `sampleIndices`, are stable in that case.
 */
export function realignAlerts(result: AlertsResult, timeline: TripTimeline): AlertsResult {
  return { ...result, alerts: result.alerts.map((a) => ({ ...a, overlapsTrip: overlaps(a, timeline) })) };
}
