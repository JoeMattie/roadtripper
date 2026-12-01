import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AvoidKind,
  ElevationProfile,
  ForecastMeta,
  OptimizeRequest,
  OptimizeState,
  PointForecast,
  RouteResult,
  RouteTown,
  TrafficProfile,
  TripPlan,
} from '../types';
import { fetchElevationProfile } from '../lib/elevation';
import { scoreDepartures } from '../lib/optimize';
import { hasDrivingDays } from '../lib/timeline';
import { fetchTownsAlongRoute } from '../lib/towns';
import { fetchTrafficProfile, trafficProfileAvailable } from '../lib/routing/traffic';

const IDLE: OptimizeState = { status: 'idle', progress: null, result: null, error: null };
/** Cap on routing requests per search; traffic between sampled departures is interpolated. */
const MAX_TRAFFIC_SAMPLES = 36;

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isAbort = (e: unknown) => e instanceof DOMException && e.name === 'AbortError';

export const TRAFFIC_UNAVAILABLE_NOTE =
  'Traffic needs a routing provider with a departure-time traffic model. This session is using the free-flow OSRM baseline.';

function trafficSampleTimes(req: OptimizeRequest): number[] {
  const HOUR = 3_600_000;
  // Daylight only: a departure late in the window can wait until the next dawn, so look that far too.
  const end = req.windowEndUtcMs + (req.daylightOnly ? 12 * HOUR : 0);
  const span = Math.max(0, end - req.windowStartUtcMs);
  // Hourly when it fits, otherwise the smallest whole-hour spacing that stays under the cap.
  const stepMs = Math.max(1, Math.ceil(span / HOUR / (MAX_TRAFFIC_SAMPLES - 1))) * HOUR;
  const out: number[] = [];
  for (let t = req.windowStartUtcMs; t <= end; t += stepMs) out.push(t);
  if (out[out.length - 1] !== end) out.push(end);
  return out;
}

export interface OptimizeInputs {
  plan: TripPlan;
  route: RouteResult | null;
  forecast: { forecasts: (PointForecast | null)[]; meta: ForecastMeta } | null;
  /** Towns the trip already loaded; fetched here when the search adds driving days the trip doesn't have. */
  towns: RouteTown[] | null;
}

/**
 * "Find best departure time": gathers what the selected criteria need (elevation for night grades,
 * a traffic profile for traffic), then scores every candidate departure against the cached forecast.
 */
export function useOptimize(inputs: OptimizeInputs) {
  const [state, setState] = useState<OptimizeState>(IDLE);
  const inputsRef = useRef(inputs);
  inputsRef.current = inputs;
  const runRef = useRef<AbortController | null>(null);

  useEffect(() => () => runRef.current?.abort(), []);

  const reset = useCallback(() => {
    runRef.current?.abort();
    setState(IDLE);
  }, []);

  const run = useCallback((request: OptimizeRequest) => {
    runRef.current?.abort();
    const ac = new AbortController();
    runRef.current = ac;
    const { plan, route, forecast, towns: tripTowns } = inputsRef.current;

    if (!route || !forecast) {
      setState({ status: 'error', progress: null, result: null, error: 'The route and its forecast have to finish loading first.' });
      return;
    }

    const progress = (text: string) => !ac.signal.aborted && setState({ status: 'running', progress: text, result: null, error: null });
    const unavailable: Partial<Record<AvoidKind, string>> = {};

    (async () => {
      progress('Preparing');

      const wantGrades = request.avoid.includes('nightGrades');
      const wantTraffic = request.avoid.includes('traffic');

      const elevationJob: Promise<ElevationProfile | null> = wantGrades
        ? fetchElevationProfile(route, ac.signal).catch((e) => {
            if (isAbort(e)) throw e;
            unavailable.nightGrades = `Elevation data could not be loaded (${msg(e)}).`;
            return null;
          })
        : Promise.resolve(null);

      let trafficJob: Promise<TrafficProfile | null> = Promise.resolve(null);
      if (wantTraffic) {
        if (!trafficProfileAvailable()) {
          unavailable.traffic = TRAFFIC_UNAVAILABLE_NOTE;
        } else {
          const times = trafficSampleTimes(request);
          progress(`Checking traffic for ${times.length} departure times`);
          const points = [plan.origin, ...plan.waypoints.map((w) => w.place), plan.destination];
          trafficJob = fetchTrafficProfile(points, times, ac.signal).then((p) => {
            if (p.status === 'unavailable') {
              unavailable.traffic = p.note;
              return null;
            }
            return p;
          });
        }
      } else if (wantGrades) {
        progress('Loading the elevation profile');
      }

      // Nights fall in towns: load them if this search drives in daylight and the trip hasn't yet.
      const townsJob: Promise<RouteTown[] | null> =
        tripTowns || !(request.daylightOnly || hasDrivingDays(plan))
          ? Promise.resolve(tripTowns)
          : fetchTownsAlongRoute(route, ac.signal).catch((e) => {
              if (isAbort(e)) throw e;
              return null;
            });

      const [elevation, traffic, towns] = await Promise.all([elevationJob, trafficJob, townsJob]);
      if (ac.signal.aborted) return;

      progress('Scoring departure times');
      // Let the progress line paint before the synchronous scoring pass.
      await new Promise((r) => setTimeout(r, 0));
      const result = scoreDepartures({
        plan,
        route,
        forecasts: forecast.forecasts,
        meta: forecast.meta,
        elevation,
        traffic,
        request,
        unavailable,
        towns: towns ?? undefined,
      });
      if (!ac.signal.aborted) setState({ status: 'done', progress: null, result, error: null });
    })().catch((e) => {
      if (ac.signal.aborted || isAbort(e)) return;
      setState({ status: 'error', progress: null, result: null, error: msg(e) });
    });
  }, []);

  return { state, run, reset };
}
