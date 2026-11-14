/**
 * Shared geometry and trip-alignment helpers for the road-condition sources.
 *
 * Matching is geometric because the routing providers do not tell us road names: a feed item is
 * projected onto the trip polyline, and road names / directions from the FEED are then used to
 * reject items on crossing or parallel roads and on the opposite carriageway (see acceptRoads and
 * directionAgrees).
 */
import type { LngLat, RoadCamera, RoadEvent, RoadSourceId, TripTimeline } from '../../types';
import { bearingDeg, timeAtDist } from '../timeline';

const M_PER_DEG = 111_195;
const CELL_DEG = 0.01; // ~1.1 km of latitude
const DEG = Math.PI / 180;

export interface Projection {
  /** Metres along the trip. */
  distM: number;
  /** Metres from the route line. */
  offRouteM: number;
}

export interface RouteIndex {
  totalDistM: number;
  /** [minLng, minLat, maxLng, maxLat] of the whole path. */
  bbox: [number, number, number, number];
  /** Nearest point on the route within maxM (maxM up to ~1 km), else null. */
  project(lat: number, lng: number, maxM: number): Projection | null;
  /** Direction of travel around distM, measured over a baseline so local wiggles do not matter. */
  bearingAt(distM: number, baselineM: number): number;
  /** Path vertices, thinned to about one per `everyM` metres. */
  pointsEvery(everyM: number): LngLat[];
}

const indexCache = new WeakMap<TripTimeline['path'], RouteIndex>();

/** Spatial index over timeline.path. Depends only on geometry, so it survives departure changes. */
export function routeIndex(timeline: TripTimeline): RouteIndex {
  const cached = indexCache.get(timeline.path);
  if (cached) return cached;

  const { coords, distM } = timeline.path;
  const n = coords.length;
  const cells = new Map<number, number[]>();
  const key = (cx: number, cy: number) => (cy + 20_000) * 100_000 + (cx + 40_000);
  const bbox: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];

  for (let i = 0; i < n; i++) {
    const [lng, lat] = coords[i];
    if (lng < bbox[0]) bbox[0] = lng;
    if (lat < bbox[1]) bbox[1] = lat;
    if (lng > bbox[2]) bbox[2] = lng;
    if (lat > bbox[3]) bbox[3] = lat;
    if (i === n - 1) break;
    const b = coords[i + 1];
    if (b[0] === lng && b[1] === lat) continue; // dwell / duplicate vertex
    const x0 = Math.floor(Math.min(lng, b[0]) / CELL_DEG);
    const x1 = Math.floor(Math.max(lng, b[0]) / CELL_DEG);
    const y0 = Math.floor(Math.min(lat, b[1]) / CELL_DEG);
    const y1 = Math.floor(Math.max(lat, b[1]) / CELL_DEG);
    for (let cy = y0; cy <= y1; cy++) {
      for (let cx = x0; cx <= x1; cx++) {
        const k = key(cx, cy);
        const list = cells.get(k);
        if (list) list.push(i);
        else cells.set(k, [i]);
      }
    }
  }

  const positionAt = (d: number): LngLat => {
    if (n === 0) return [0, 0];
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (distM[mid] < d) lo = mid + 1;
      else hi = mid;
    }
    if (lo <= 0) return coords[0];
    if (lo >= n) return coords[n - 1];
    const d0 = distM[lo - 1];
    const d1 = distM[lo];
    const f = d1 > d0 ? (d - d0) / (d1 - d0) : 0;
    const a = coords[lo - 1];
    const b = coords[lo];
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  };

  const index: RouteIndex = {
    totalDistM: timeline.totalDistM,
    bbox,
    project(lat, lng, maxM) {
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || n < 2) return null;
      const cosLat = Math.cos(lat * DEG);
      const ry = Math.ceil(maxM / (CELL_DEG * M_PER_DEG));
      const rx = Math.ceil(maxM / (CELL_DEG * M_PER_DEG * Math.max(0.2, cosLat)));
      const cx0 = Math.floor(lng / CELL_DEG);
      const cy0 = Math.floor(lat / CELL_DEG);
      let best: Projection | null = null;
      let bestSq = maxM * maxM;
      for (let cy = cy0 - ry; cy <= cy0 + ry; cy++) {
        for (let cx = cx0 - rx; cx <= cx0 + rx; cx++) {
          const list = cells.get(key(cx, cy));
          if (!list) continue;
          for (const i of list) {
            const a = coords[i];
            const b = coords[i + 1];
            // Local flat-earth metres with the query point at the origin.
            const ax = (a[0] - lng) * cosLat * M_PER_DEG;
            const ay = (a[1] - lat) * M_PER_DEG;
            const bx = (b[0] - lng) * cosLat * M_PER_DEG;
            const by = (b[1] - lat) * M_PER_DEG;
            const dx = bx - ax;
            const dy = by - ay;
            const len2 = dx * dx + dy * dy;
            const f = len2 > 0 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / len2)) : 0;
            const px = ax + dx * f;
            const py = ay + dy * f;
            const sq = px * px + py * py;
            if (sq <= bestSq) {
              bestSq = sq;
              best = { distM: distM[i] + (distM[i + 1] - distM[i]) * f, offRouteM: Math.sqrt(sq) };
            }
          }
        }
      }
      return best;
    },
    bearingAt(d, baselineM) {
      const a = positionAt(Math.max(0, d - baselineM / 2));
      const b = positionAt(Math.min(timeline.totalDistM, d + baselineM / 2));
      return bearingDeg(a, b);
    },
    pointsEvery(everyM) {
      const out: LngLat[] = [];
      let next = 0;
      for (let i = 0; i < n; i++) {
        if (distM[i] >= next || i === n - 1) {
          out.push(coords[i]);
          next = distM[i] + everyM;
        }
      }
      return out;
    },
  };
  indexCache.set(timeline.path, index);
  return index;
}

/* ------------------------------------------------------------ directions */

export type Dir = 'NB' | 'SB' | 'EB' | 'WB';
const DIR_HEADING: Record<Dir, number> = { NB: 0, EB: 90, SB: 180, WB: 270 };

/** "North", "NB", "n", "Northbound" -> "NB". Two-way descriptions ("North / South") and blanks -> null. */
export function normDir(text: string | null | undefined): Dir | null {
  const t = (text ?? '').trim().toUpperCase();
  if (!t || /[/&,]|\bAND\b|BOTH|BTH/.test(t)) return null;
  if (/^(N|NB|NORTH|NORTHBOUND)$/.test(t)) return 'NB';
  if (/^(S|SB|SOUTH|SOUTHBOUND)$/.test(t)) return 'SB';
  if (/^(E|EB|EAST|EASTBOUND)$/.test(t)) return 'EB';
  if (/^(W|WB|WEST|WESTBOUND)$/.test(t)) return 'WB';
  return null;
}

export const angleDiff = (a: number, b: number): number => Math.abs(((a - b + 540) % 360) - 180);

/**
 * Is an item signed for `dir` on our side of the road? Highway directions are nominal (I-5 "North"
 * can run due west for a while), so the route bearing is taken over a long baseline and the
 * tolerance is wide: only clearly opposite traffic is rejected. Unknown direction passes.
 */
export function directionAgrees(dir: Dir | null, routeBearing: number, toleranceDeg = 110): boolean {
  return dir == null || angleDiff(DIR_HEADING[dir], routeBearing) <= toleranceDeg;
}

/* ------------------------------------------------------ road acceptance */

export interface RoadEvidence {
  road: string | null;
  distM: number;
  /** For segment items (closures): where the other end projects, when it is also on the route. */
  otherDistM?: number | null;
  /** Segment items: both ends lie within 100 m of the line. */
  bothWithin100M?: boolean;
}

/**
 * Which feed road names does the trip actually drive on (as opposed to cross)?
 * A road qualifies when the feed items that sit on our line are spread along it:
 *  - items of that road span at least `minSpanM` along the route, or
 *  - one segment item has both ends hugging the line (<= 100 m) at least 1 km apart.
 * A crossing road only ever touches the line near one interchange, so it fails both. The cost: a
 * road the trip uses briefly, with a single point item on it, is not recognised. (Signed
 * directions cannot rescue that case: on the real I-5 route, SR-118 "West" runs within 45 degrees
 * of I-5 "North" where they cross.)
 */
export function acceptRoads(items: RoadEvidence[], minSpanM = 3000): Set<string> {
  const span = new Map<string, [number, number]>();
  const ok = new Set<string>();
  for (const it of items) {
    if (!it.road) continue;
    const s = span.get(it.road);
    const lo = Math.min(it.distM, it.otherDistM ?? it.distM);
    const hi = Math.max(it.distM, it.otherDistM ?? it.distM);
    if (s) {
      s[0] = Math.min(s[0], lo);
      s[1] = Math.max(s[1], hi);
    } else span.set(it.road, [lo, hi]);
    if (it.otherDistM != null && it.bothWithin100M && Math.abs(it.otherDistM - it.distM) >= 1000) ok.add(it.road);
  }
  for (const [road, [lo, hi]] of span) if (hi - lo >= minSpanM) ok.add(road);
  return ok;
}

/** Location of ANY feed record on a named road, used only to learn which roads the trip follows. */
export interface EvidencePoint {
  road: string | null;
  lat: number;
  lng: number;
}

/**
 * Project evidence points onto the route. Idle devices count too (blank signs, chain control
 * points showing R-0, dry-road reports): they say nothing about conditions but they do show that
 * the trip runs along that road, so a lone active item on it is not mistaken for a crossing road.
 */
export function projectEvidence(points: EvidencePoint[], index: RouteIndex, maxM: number): RoadEvidence[] {
  const out: RoadEvidence[] = [];
  for (const p of points) {
    if (!p.road) continue;
    const hit = index.project(p.lat, p.lng, maxM);
    if (hit) out.push({ road: p.road, distM: hit.distM });
  }
  return out;
}

/* ------------------------------------------------------------- alignment */

/** A feed item matched to the route; everything except the departure-dependent fields. */
export type MatchedEvent = Omit<RoadEvent, 'sampleIndex' | 'etaUtcMs' | 'activeAtEta'>;

const SEVERITY_RANK: Record<RoadEvent['severity'], number> = { info: 0, minor: 1, major: 2, closed: 3 };
/** Scheduled items that miss the ETA are still shown when they start soon after or ended just before it. */
const NEAR_MISS_BEFORE_MS = 2 * 3_600_000;
const NEAR_MISS_AFTER_MS = 3_600_000;
export const MAX_EVENTS_PER_SOURCE = 80;

function nearestSampleByDist(timeline: TripTimeline, distM: number): number {
  const s = timeline.samples;
  if (s.length === 0) return -1;
  let lo = 0;
  let hi = s.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (s[mid].distM < distM) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 && distM - s[lo - 1].distM < s[lo].distM - distM ? lo - 1 : lo;
}

/**
 * Attach ETA-dependent fields and decide what is worth showing for this departure.
 * - Unscheduled current conditions: activeAtEta null (true now, unknown at ETA); always kept.
 * - Scheduled: activeAtEta true/false; kept when active at the ETA or a near miss; dropped once ended.
 * - Per source, the most severe MAX_EVENTS_PER_SOURCE survive. Result is ordered by distance.
 */
export function alignEvents(pool: MatchedEvent[], timeline: TripTimeline, nowMs: number = Date.now()): RoadEvent[] {
  const bySource = new Map<RoadSourceId, RoadEvent[]>();
  for (const m of pool) {
    if (m.endUtcMs != null && m.endUtcMs < nowMs) continue;
    const etaUtcMs = timeAtDist(timeline, m.distM);
    let activeAtEta: boolean | null = null;
    if (m.startUtcMs != null || m.endUtcMs != null) {
      activeAtEta = (m.startUtcMs == null || etaUtcMs >= m.startUtcMs) && (m.endUtcMs == null || etaUtcMs <= m.endUtcMs);
      if (!activeAtEta) {
        const startsSoon = m.startUtcMs != null && m.startUtcMs > etaUtcMs && m.startUtcMs - etaUtcMs <= NEAR_MISS_BEFORE_MS;
        const justEnded = m.endUtcMs != null && m.endUtcMs < etaUtcMs && etaUtcMs - m.endUtcMs <= NEAR_MISS_AFTER_MS;
        if (!startsSoon && !justEnded) continue;
      }
    }
    const ev: RoadEvent = { ...m, sampleIndex: nearestSampleByDist(timeline, m.distM), etaUtcMs, activeAtEta };
    const list = bySource.get(m.source);
    if (list) list.push(ev);
    else bySource.set(m.source, [ev]);
  }
  const activeRank = (e: RoadEvent) => (e.activeAtEta === true ? 2 : e.activeAtEta === null ? 1 : 0);
  const better = (a: RoadEvent, b: RoadEvent) =>
    activeRank(b) - activeRank(a) || SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.id.localeCompare(b.id);
  const out: RoadEvent[] = [];
  for (const all of bySource.values()) {
    // Agencies file one record per lane group and per night, so the same spot can carry several
    // scheduled entries. Show the one that matters most for this ETA and say how many were folded in.
    const groups = new Map<string, RoadEvent[]>();
    for (const e of all) {
      const k = e.activeAtEta === null ? e.id : `${e.kind === 'closure' ? 'laneClosure' : e.kind}|${e.road}|${e.direction}|${Math.round(e.distM / 250)}`;
      const g = groups.get(k);
      if (g) g.push(e);
      else groups.set(k, [e]);
    }
    const list: RoadEvent[] = [];
    for (const g of groups.values()) {
      g.sort(better);
      const extra = g.length - 1;
      list.push(
        extra > 0
          ? { ...g[0], description: `${g[0].description} (+${extra} more here.)` }
          : g[0],
      );
    }
    list.sort(
      (a, b) =>
        SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || activeRank(b) - activeRank(a) || a.distM - b.distM,
    );
    out.push(...list.slice(0, MAX_EVENTS_PER_SOURCE));
  }
  return out.sort((a, b) => a.distM - b.distM || a.id.localeCompare(b.id));
}

/** "3 closures", "1 sign": for the one-line source notes. Zero counts are left out by the caller. */
export function countNoun(n: number, singular: string, plural = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

/** "158 closures, 1 sign, 23 weather stations on route." or "Nothing reported on route." */
export function onRouteSummary(parts: (string | null)[]): string {
  const shown = parts.filter((p): p is string => !!p);
  return shown.length ? `${shown.join(', ')} on route.` : 'Nothing reported on route.';
}

/* --------------------------------------------------------------- cameras */

/** A camera from a feed, before it is matched to a route. */
export interface CameraItem {
  id: string;
  source: RoadSourceId;
  name: string;
  road: string | null;
  dirText: string | null;
  lat: number;
  lng: number;
  imageUrl: string;
  streamUrl: string | null;
  pageUrl: string | null;
  refreshSeconds: number | null;
  inService: boolean;
}

/** A camera matched to the route; everything except the departure-dependent fields. */
export type MatchedCamera = Omit<RoadCamera, 'sampleIndex' | 'etaUtcMs'>;

/** Cameras stand beside the road, and feed coordinates are of the pole, not the lane. */
const CAMERA_MAX_OFF_ROUTE_M = 350;
/** An out-of-service camera is still listed when no working one is within this far along the route. */
const CAMERA_GAP_M = 40_000;

/**
 * Cameras on the roads the trip follows, ordered by distance.
 *  - within CAMERA_MAX_OFF_ROUTE_M of the line, on a road accepted by acceptRoads (cameras count
 *    as evidence themselves, together with `evidencePoints` from the other feeds);
 *  - a camera labelled for the opposite direction is dropped only when another camera covers the
 *    same spot (within 500 m), so a lone "SB" camera still shows the pass;
 *  - identical locations and images are listed once;
 *  - out-of-service cameras are dropped unless that leaves a CAMERA_GAP_M hole.
 * No thinning by spacing: the map decides density.
 */
export function matchCameras(items: CameraItem[], index: RouteIndex, evidencePoints: EvidencePoint[] = []): MatchedCamera[] {
  const roads = acceptRoads(projectEvidence([...evidencePoints, ...items.map((c) => ({ road: c.road, lat: c.lat, lng: c.lng }))], index, 100));
  interface Cand {
    cam: MatchedCamera;
    opposite: boolean;
  }
  const cands: Cand[] = [];
  const seen = new Set<string>();
  for (const c of items) {
    if (!c.road || !roads.has(c.road)) continue;
    const hit = index.project(c.lat, c.lng, CAMERA_MAX_OFF_ROUTE_M);
    if (!hit) continue;
    const key = `${c.lat.toFixed(4)},${c.lng.toFixed(4)}|${c.imageUrl}`;
    const where = `${c.lat.toFixed(4)},${c.lng.toFixed(4)}|${c.name.toLowerCase()}`;
    if (seen.has(key) || seen.has(where)) continue;
    seen.add(key);
    seen.add(where);
    const dir = normDir(c.dirText);
    cands.push({
      cam: {
        id: c.id,
        source: c.source,
        name: c.name,
        road: c.road,
        direction: dir,
        lat: c.lat,
        lng: c.lng,
        imageUrl: c.imageUrl,
        streamUrl: c.streamUrl,
        pageUrl: c.pageUrl,
        refreshSeconds: c.refreshSeconds,
        inService: c.inService,
        distM: hit.distM,
        offRouteM: Math.round(hit.offRouteM),
      },
      opposite: !directionAgrees(dir, index.bearingAt(hit.distM, 20_000)),
    });
  }
  cands.sort((a, b) => a.cam.distM - b.cam.distM);

  const working = cands.filter((c) => c.cam.inService);
  const ours = working.filter((c) => !c.opposite);
  const kept = working.filter((c) => !c.opposite || !ours.some((o) => Math.abs(o.cam.distM - c.cam.distM) <= 500)).map((c) => c.cam);
  for (const c of cands) {
    if (c.cam.inService) continue;
    if (!kept.some((k) => k.inService && Math.abs(k.distM - c.cam.distM) <= CAMERA_GAP_M)) kept.push(c.cam);
  }
  return kept.sort((a, b) => a.distM - b.distM || a.id.localeCompare(b.id));
}

/** Attach the departure-dependent fields (nearest sample and ETA). */
export function alignCameras(pool: MatchedCamera[], timeline: TripTimeline): RoadCamera[] {
  return pool
    .map((c) => ({ ...c, sampleIndex: nearestSampleByDist(timeline, c.distM), etaUtcMs: timeAtDist(timeline, c.distM) }))
    .sort((a, b) => a.distM - b.distM || a.id.localeCompare(b.id));
}

/* ----------------------------------------------------------------- fetch */

export class HttpError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown) {
    super(`HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

export function isAbort(err: unknown, signal?: AbortSignal): boolean {
  return !!signal?.aborted || (err instanceof DOMException && err.name === 'AbortError');
}

export function abortError(signal?: AbortSignal): unknown {
  return signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
}

/** GET JSON with a timeout. Throws HttpError for non-2xx and SyntaxError for a non-JSON body. */
export async function getJson(
  url: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  repair?: (text: string) => string,
): Promise<unknown> {
  const timeout = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined;
  const combined =
    signal && timeout && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);
  const res = await fetch(url, { signal: combined, headers: { Accept: 'application/json' } });
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    if (res.ok && repair && /^\s*[{[]/.test(text)) {
      try {
        return JSON.parse(repair(text));
      } catch {
        /* fall through to the error below */
      }
    }
    if (!res.ok) throw new HttpError(res.status, text.slice(0, 200));
    throw new SyntaxError(`Expected JSON from ${url.split('?')[0]}`);
  }
  if (!res.ok) throw new HttpError(res.status, body);
  return body;
}

/** Run tasks with bounded concurrency; results keep input order. Rejects only on abort. */
export async function pooled<T, R>(
  items: T[],
  limit: number,
  signal: AbortSignal | undefined,
  run: (item: T) => Promise<R>,
): Promise<({ ok: true; value: R } | { ok: false; error: unknown })[]> {
  const results = new Array<{ ok: true; value: R } | { ok: false; error: unknown }>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      if (signal?.aborted) throw abortError(signal);
      const i = next++;
      if (i >= items.length) return;
      try {
        results[i] = { ok: true, value: await run(items[i]) };
      } catch (error) {
        if (isAbort(error, signal)) throw abortError(signal);
        results[i] = { ok: false, error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
