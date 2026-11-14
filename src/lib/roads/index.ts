/**
 * State DOT road conditions along the trip (Caltrans + ODOT TripCheck).
 *
 * Planning aid only: almost everything here is the condition RIGHT NOW, hours before the vehicle
 * gets there. Only scheduled items (lane closures, planned work) can honestly be compared with an
 * arrival time; `activeAtEta` is null for everything else.
 */
import type { RoadConditionsResult, TripTimeline } from '../../types';
import { clearCaltransCache, fetchCaltrans } from './caltrans';
import { type MatchedCamera, type MatchedEvent, abortError, alignCameras, alignEvents, routeIndex } from './match';
import { clearOdotCache, fetchOdot } from './odot';

/**
 * Everything matched to the route, including scheduled items that are not relevant to the current
 * departure. Kept off the result object so a departure change can re-select without refetching.
 */
const pools = new WeakMap<RoadConditionsResult, { events: MatchedEvent[]; cameras: MatchedCamera[] }>();

/**
 * Fetch road conditions for the route. Never throws for source problems (each source reports its
 * own status); only an abort rejects, with AbortError.
 */
export async function fetchRoadConditions(timeline: TripTimeline, signal?: AbortSignal): Promise<RoadConditionsResult> {
  if (signal?.aborted) throw abortError(signal);
  const index = routeIndex(timeline);
  const [caltrans, odot] = await Promise.all([fetchCaltrans(index, signal), fetchOdot(index, signal)]);
  if (signal?.aborted) throw abortError(signal);

  const pool = { events: [...caltrans.matched, ...odot.matched], cameras: [...caltrans.cameras, ...odot.cameras] };
  const result: RoadConditionsResult = {
    events: alignEvents(pool.events, timeline),
    sources: [caltrans.status, odot.status],
    ...(pool.cameras.length > 0 ? { cameras: alignCameras(pool.cameras, timeline) } : {}),
  };
  pools.set(result, pool);
  return result;
}

/**
 * Recompute etaUtcMs / activeAtEta (and which scheduled items are worth showing) after a departure,
 * pace or stop change, without refetching. The route geometry must be unchanged; after a route
 * change call fetchRoadConditions again (feeds are cached for a few minutes, so that is cheap).
 */
export function realignRoadConditions(result: RoadConditionsResult, timeline: TripTimeline): RoadConditionsResult {
  // Results that did not come from fetchRoadConditions in this session (e.g. restored from
  // storage) only know their visible events; realign those.
  const pool = pools.get(result) ?? {
    events: result.events.map(({ sampleIndex: _s, etaUtcMs: _e, activeAtEta: _a, ...rest }) => rest),
    cameras: (result.cameras ?? []).map(({ sampleIndex: _s, etaUtcMs: _e, ...rest }) => rest),
  };
  const next: RoadConditionsResult = {
    events: alignEvents(pool.events, timeline),
    sources: result.sources,
    ...(pool.cameras.length > 0 ? { cameras: alignCameras(pool.cameras, timeline) } : {}),
  };
  pools.set(next, pool);
  return next;
}

/** Test hook. */
export function clearRoadConditionsCache(): void {
  clearCaltransCache();
  clearOdotCache();
}
