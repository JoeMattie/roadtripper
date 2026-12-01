import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AlertsResult,
  ElevationProfile,
  ForecastMeta,
  ForecastSourceId,
  ForecastSourceStatus,
  HazardSegment,
  PointForecast,
  RoadConditionsResult,
  RouteResult,
  RouteTown,
  RouteWeather,
  TripPlan,
  TripTimeline,
  WeatherGrid,
} from '../types';
import { fetchRoute, getRouteProvider } from '../lib/routing';
import { readPref, writePref } from './prefs';
import { buildTimeline, hasDrivingDays } from '../lib/timeline';
import { fetchTownsAlongRoute } from '../lib/towns';
import { routeGeometryKey } from '../lib/elevation';
import { fetchPointForecasts } from '../lib/weather/openMeteo';
import { evaluateRouteWeather } from '../lib/weather/evaluate';
import { findHazardSegments } from '../lib/weather/hazards';
import { fetchWeatherGrid } from '../lib/weather/grid';
import { fetchNoaaWeatherGrid } from '../lib/weather/noaaGrid';
import { fetchHrrrWeatherGrid, planHrrrRequest, type HrrrBox, type HrrrWeatherGrid } from '../lib/weather/hrrrGrid';
import { fetchAlerts, realignAlerts } from '../lib/weather/alerts';
import { fetchNwsPointForecasts } from '../lib/weather/nws';
import { fetchRoadConditions, realignRoadConditions } from '../lib/roads';
import { fetchElevationProfile } from '../lib/elevation';

export type GridStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface TripData {
  plan: TripPlan;
  route: RouteResult | null;
  timeline: TripTimeline | null;
  /** Raw per-sample forecasts behind routeWeather; the departure optimizer re-evaluates these. */
  forecast: { forecasts: (PointForecast | null)[]; meta: ForecastMeta } | null;
  /**
   * True while the active source's route forecast is still on its way (as opposed to missing or
   * failed). Panels show a spinner instead of their "no forecast" states while this is set.
   */
  forecastLoading: boolean;
  /** [done, total] request counts while the route forecast / map layer is loading, when known. */
  forecastProgress: [number, number] | null;
  gridProgress: [number, number] | null;
  routeWeather: RouteWeather | null;
  hazardSegments: HazardSegment[];
  grid: WeatherGrid | null;
  gridStatus: GridStatus;
  alertsResult: AlertsResult | null;
  alertsLoading: boolean;
  /** State DOT road conditions matched to the route, realigned to the current departure. */
  roads: RoadConditionsResult | null;
  roadsLoading: boolean;
  /** Ground elevation along the route, with its steep grades. Depends on the road only, not on time. */
  elevation: ElevationProfile | null;
  elevationLoading: boolean;
  /** Towns near the route, where nights can fall. Loaded only for trips with driving days. */
  towns: RouteTown[] | null;
  busy: boolean;
  error: string | null;
  errors: string[];
  /** Which source feeds the route forecast (timeline, vehicle panel, hazards, optimizer). */
  source: ForecastSourceId;
  /** The source actually supplying the route forecast (differs from `source` during a fallback). */
  using: ForecastSourceId;
  sources: ForecastSourceStatus[];
  setSource: (id: ForecastSourceId) => void;
  /** Tell the trip what the map is showing, so the forecast layer can load for that area. */
  onViewChange: (view: { south: number; west: number; north: number; east: number }) => void;
  submit: (plan: TripPlan, keepWeather?: boolean) => void;
  changeDeparture: (departureUtcMs: number, final?: boolean) => void;
}

/** Grow a view by a fifth on each side, so panning a little doesn't need a new download. */
function padBox(b: HrrrBox): HrrrBox {
  const dy = (b.north - b.south) * 0.2;
  const dx = (b.east - b.west) * 0.2;
  return { south: b.south - dy, north: b.north + dy, west: b.west - dx, east: b.east + dx };
}

/**
 * Which area to load for what the map is showing: the visible area, padded a little. The client picks
 * the finest grid step that fits its download budget, so zooming in sharpens the picture and zooming
 * out trades detail for coverage.
 */
function pickBox(tl: TripTimeline, view: HrrrBox): { box: HrrrBox; stepDeg: number } | null {
  return planHrrrRequest(tl, { box: padBox(view) });
}

/** True if at least one grid value is a real number (a grid can load but be all NaN). */
function hasAnyData(g: WeatherGrid): boolean {
  const a = g.windKph;
  for (let i = 0; i < a.length; i++) if (!Number.isNaN(a[i])) return true;
  return false;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isAbort = (e: unknown) => e instanceof DOMException && e.name === 'AbortError';

/**
 * Owns the trip data pipeline:
 *   plan -> route (cached) -> timeline -> { point forecasts, grid, alerts } -> route weather + hazards.
 * Departure-only changes skip the network wherever the cached data still applies.
 */
export function useTrip(initialPlan: TripPlan): TripData {
  const [plan, setPlan] = useState(initialPlan);
  const [route, setRoute] = useState<RouteResult | null>(null);
  const [timeline, setTimeline] = useState<TripTimeline | null>(null);
  // Open-Meteo route forecast. Like NWS below, fetched only while it is the selected source.
  const [wx, setWx] = useState<{ key: string; forecasts: (PointForecast | null)[]; meta: ForecastMeta } | null>(null);
  // NWS is the default route-forecast source; Open-Meteo is the alternative and the fallback.
  const [source, setSourceState] = useState<ForecastSourceId>(() =>
    readPref<ForecastSourceId>('source', 'nws', (v): v is ForecastSourceId => v === 'nws' || v === 'openmeteo'),
  );
  // Once the user picks a source themselves, the automatic fallback below never overrides it.
  const sourceRef = useRef(source);
  sourceRef.current = source;
  // When the selected source cannot supply this trip's route forecast (failed, rate-limited, outside
  // its area, or beyond its horizon), the other source's data is used instead. The selection itself
  // does not change; `fallback` records which source is standing in.
  const [fallback, setFallback] = useState<ForecastSourceId | null>(null);
  const [fallbackReason, setFallbackReason] = useState('');
  const setSource = useCallback((id: ForecastSourceId) => {
    setFallback(null);
    setSourceState(id);
    writePref('source', id);
  }, []);
  /** The source whose route forecast is actually in use. */
  const using: ForecastSourceId = fallback ?? source;
  // NWS forecast, fetched only once the user picks it (about 140 requests per new route).
  const [nws, setNws] = useState<{
    key: string;
    forecasts: (PointForecast | null)[];
    meta: ForecastMeta;
    status: 'ready' | 'partial' | 'unavailable';
    note: string;
  } | null>(null);
  const [nwsLoading, setNwsLoading] = useState(false);
  const [wxFailed, setWxFailed] = useState(false);
  // Request counts for the loading bar: [done, total] while a fetch is in flight.
  const [forecastProgress, setForecastProgress] = useState<[number, number] | null>(null);
  const [gridProgress, setGridProgress] = useState<[number, number] | null>(null);
  const [grid, setGrid] = useState<WeatherGrid | null>(null);
  const [gridStatus, setGridStatus] = useState<GridStatus>('idle');
  const [alertsRaw, setAlertsRaw] = useState<AlertsResult | null>(null);
  const [alertsLoading, setAlertsLoading] = useState(false);
  const [roadsRaw, setRoadsRaw] = useState<RoadConditionsResult | null>(null);
  const [roadsLoading, setRoadsLoading] = useState(false);
  const [elevation, setElevation] = useState<ElevationProfile | null>(null);
  const [elevationLoading, setElevationLoading] = useState(false);
  // Towns for the route they were loaded for; a timeline is only built with towns of its own road.
  const [townsFor, setTownsFor] = useState<{ key: string; towns: RouteTown[] } | null>(null);
  const townsRef = useRef<{ key: string; towns: RouteTown[] } | null>(null);
  const townsOf = (r: RouteResult) => {
    const t = townsRef.current;
    return t && t.key === routeGeometryKey(r) ? t.towns : undefined;
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<string[]>([]);

  const routeRef = useRef<RouteResult | null>(null);
  const planRef = useRef(plan);
  const runRef = useRef<AbortController | null>(null);
  const gridRunRef = useRef<AbortController | null>(null);
  const gridTimer = useRef<number | undefined>(undefined);

  const addError = (e: string) => setErrors((prev) => (prev.includes(e) ? prev : [...prev, e]));

  // The map's visible bounds, and the grid currently on screen, for viewport-driven loading.
  const viewRef = useRef<HrrrBox | null>(null);
  const gridRef = useRef<WeatherGrid | null>(null);

  const loadGrid = useCallback((tl: TripTimeline, delayMs: number) => {
    window.clearTimeout(gridTimer.current);
    gridRunRef.current?.abort();
    const ac = new AbortController();
    gridRunRef.current = ac;
    setGridStatus('loading');
    setGridProgress(null);
    gridTimer.current = window.setTimeout(() => {
      // The selected source governs the map layer too. Each is the other's last-resort fallback,
      // and the grid's own meta.source says which one actually supplied it.
      const onProgress = (done: number, total: number) => !ac.signal.aborted && setGridProgress([done, total]);
      const noaa = () =>
        fetchNoaaWeatherGrid(tl, undefined, ac.signal, onProgress).then((g) =>
          hasAnyData(g) ? g : Promise.reject(new Error('NOAA grid came back empty')),
        );
      const openMeteo = () =>
        fetchWeatherGrid(tl, undefined, ac.signal, onProgress).then((g) =>
          hasAnyData(g) ? g : Promise.reject(new Error(`Open-Meteo grid came back empty (${g.meta.source})`)),
        );
      // HRRR 3 km (with GFS beyond its horizon) from the grid service.
      // Load the area the map is showing (padded so small pans stay inside it); before the map has
      // reported a view, the client falls back to a box around the route.
      const view = viewRef.current;
      const box = view ? pickBox(tl, view)?.box : undefined;
      const hrrr = () =>
        fetchHrrrWeatherGrid(tl, box ? { box } : undefined, ac.signal, onProgress).then((g) =>
          hasAnyData(g) ? g : Promise.reject(new Error('HRRR grid came back empty')),
        );
      // HRRR is the best map data there is, so it always goes first when the service is reachable.
      // After that the selected source decides: GFS from NOAA or the Open-Meteo grid.
      const chain = sourceRef.current === 'openmeteo' ? [hrrr, openMeteo, noaa] : [hrrr, noaa, openMeteo];
      // Try each in order; if all fail, report the first failure (the source the user asked for).
      const attempt = (i: number, firstError?: unknown): Promise<WeatherGrid> =>
        chain[i]().catch((e) => {
          if (ac.signal.aborted || isAbort(e)) throw e;
          setGridProgress(null);
          if (i + 1 >= chain.length) throw firstError ?? e;
          return attempt(i + 1, firstError ?? e);
        });
      attempt(0)
        .then((g) => {
          if (ac.signal.aborted) return;
          gridRef.current = g;
          setGrid(g);
          setGridStatus('ready');
        })
        .catch((e) => {
          if (ac.signal.aborted || isAbort(e)) return;
          setGridStatus('error');
          addError(`Forecast map layer: ${msg(e)}`);
        });
    }, delayMs);
  }, []);

  /**
   * The map moved. Reload the forecast layer when part of what is visible has no data, or when the
   * visible area is small enough to get a finer grid than the one on screen.
   */
  const onViewChange = useCallback(
    (view: HrrrBox) => {
      viewRef.current = view;
      const tl = timelineRef.current;
      if (!tl) return;
      const cur = gridRef.current as Partial<HrrrWeatherGrid> | null;
      if (cur && !cur.box) return; // a fallback grid (GFS / Open-Meteo) is route-based; leave it
      if (cur?.box && cur.stepDeg != null) {
        const want = pickBox(tl, view);
        if (!want) return;
        const b = cur.box;
        const w = want.box;
        const covered = w.south >= b.south && w.north <= b.north && w.west >= b.west && w.east <= b.east;
        const finer = want.stepDeg < cur.stepDeg - 1e-9;
        if (covered && !finer) return;
      }
      loadGrid(tl, 500);
    },
    [loadGrid],
  );

  const submit = useCallback(
    (next: TripPlan, keepWeather = false) => {
      runRef.current?.abort();
      const ac = new AbortController();
      runRef.current = ac;
      planRef.current = next;
      setPlan(next);
      setBusy(true);
      setError(null);
      setErrors([]);

      (async () => {
        const r = await fetchRoute(
          { points: [next.origin, ...next.waypoints.map((w) => w.place), next.destination], departureUtcMs: next.departureUtcMs },
          ac.signal,
        );
        if (ac.signal.aborted) return;
        const tl = buildTimeline(next, r, { towns: townsOf(r) });
        routeRef.current = r;
        setRoute(r);
        setTimeline(tl);
        setBusy(false);

        // Independent downstream fetches; one failing must not blank the others.
        // On a departure-only re-route keep showing the previous forecast until the new one lands
        // (routeWeather is only derived when the forecast count matches the new samples).
        // Route forecasts (NWS or Open-Meteo) are fetched by the source effects below, keyed on the
        // sample locations, so a departure-only re-route on the same road reuses what is loaded.
        setWxFailed(false);

        if (!keepWeather) {
          gridRef.current = null;
          setGrid(null);
        }
        loadGrid(tl, keepWeather ? 0 : 1200); // give the map a moment to fit the route and report its view

        if (!keepWeather) setAlertsRaw(null);
        setAlertsLoading(true);
        fetchAlerts(tl, ac.signal)
          .then((res) => !ac.signal.aborted && setAlertsRaw(res))
          .catch((e) => !isAbort(e) && !ac.signal.aborted && addError(`Alerts: ${msg(e)}`))
          .finally(() => !ac.signal.aborted && setAlertsLoading(false));

        // Nights end in towns when the plan has driving days. Cached per road; the timeline is rebuilt
        // with them when they arrive (sample locations don't move, so nothing else reloads).
        if (hasDrivingDays(next) && !townsOf(r)) {
          fetchTownsAlongRoute(r, ac.signal)
            .then((towns) => {
              if (ac.signal.aborted) return;
              const t = { key: routeGeometryKey(r), towns };
              townsRef.current = t;
              setTownsFor(t);
              if (routeRef.current === r) setTimeline(buildTimeline(planRef.current, r, { towns }));
            })
            .catch((e) => !isAbort(e) && !ac.signal.aborted && addError(`Towns: ${msg(e)}`));
        }

        // Cached per road geometry, so a departure-only re-route on the same road costs nothing.
        if (!keepWeather) setElevation(null);
        setElevationLoading(true);
        fetchElevationProfile(r, ac.signal)
          .then((p) => !ac.signal.aborted && setElevation(p))
          .catch((e) => !isAbort(e) && !ac.signal.aborted && addError(`Elevation: ${msg(e)}`))
          .finally(() => !ac.signal.aborted && setElevationLoading(false));

        if (!keepWeather) setRoadsRaw(null);
        setRoadsLoading(true);
        fetchRoadConditions(tl, ac.signal)
          .then((res) => !ac.signal.aborted && setRoadsRaw(res))
          .catch((e) => !isAbort(e) && !ac.signal.aborted && addError(`Road conditions: ${msg(e)}`))
          .finally(() => !ac.signal.aborted && setRoadsLoading(false));
      })().catch((e) => {
        if (ac.signal.aborted || isAbort(e)) return;
        setBusy(false);
        setError(msg(e));
      });
    },
    [loadGrid],
  );

  const changeDeparture = useCallback(
    (departureUtcMs: number, final = true) => {
      const next = { ...planRef.current, departureUtcMs };
      const r = routeRef.current;
      const sensitive = getRouteProvider().departureSensitive;
      // Traffic-aware providers must re-route for the new departure before weather is realigned.
      // While a slider is being dragged (final = false) we preview on the current route instead,
      // so the drag stays instant and does not spend a routing request per step.
      if (!r || (sensitive && final)) {
        submit(next, true);
        return;
      }
      planRef.current = next;
      setPlan(next);
      const tl = buildTimeline(next, r, { towns: townsOf(r) });
      setTimeline(tl); // sample locations are unchanged, so cached point forecasts realign instantly
      loadGrid(tl, 350); // grid window may have moved; debounced, cache-backed
    },
    [submit, loadGrid],
  );

  // Sample locations only change with the route, not the departure time, so this key is stable
  // across departure changes and the NWS fetch is not repeated for them.
  const samplesKey = useMemo(() => {
    if (!timeline) return '';
    const ss = timeline.samples;
    const a = ss[0];
    const b = ss[ss.length - 1];
    const m = ss[ss.length >> 1];
    return `${ss.length}|${a.lat},${a.lng}|${m.lat},${m.lng}|${b.lat},${b.lng}`;
  }, [timeline]);
  const timelineRef = useRef(timeline);
  timelineRef.current = timeline;

  useEffect(() => {
    const tl = timelineRef.current;
    if (using !== 'nws' || !tl || !samplesKey) return;
    if (nws?.key === samplesKey) return;
    const ac = new AbortController();
    setNwsLoading(true);
    setForecastProgress(null);
    fetchNwsPointForecasts(
      tl.samples.map((s) => ({ lat: s.lat, lng: s.lng })),
      ac.signal,
      (done, total) => !ac.signal.aborted && setForecastProgress([done, total]),
    )
      .then((res) => {
        if (ac.signal.aborted) return;
        setNws({ key: samplesKey, ...res });
        setNwsLoading(false);
      })
      .catch((e) => {
        if (ac.signal.aborted || isAbort(e)) return;
        setNws({
          key: samplesKey,
          forecasts: tl.samples.map(() => null),
          meta: { source: 'NWS gridpoint forecast', modelRunUtcMs: null, fetchedAtMs: Date.now(), coverageStartUtcMs: null, coverageEndUtcMs: null, attribution: 'National Weather Service' },
          status: 'unavailable',
          note: msg(e),
        });
        setNwsLoading(false);
      });
    return () => {
      ac.abort();
      setNwsLoading(false);
    };
  }, [using, samplesKey, nws?.key]);

  // The map layer follows the selected source: reload it when the source changes.
  const gridSourceRef = useRef(source);
  useEffect(() => {
    if (gridSourceRef.current === source) return;
    gridSourceRef.current = source;
    const tl = timelineRef.current;
    if (tl) loadGrid(tl, 0);
  }, [source, loadGrid]);

  // Open-Meteo route forecast: fetched while it is the selected source.
  useEffect(() => {
    const tl = timelineRef.current;
    if (using !== 'openmeteo' || !tl || !samplesKey) return;
    if (wx?.key === samplesKey) return;
    const ac = new AbortController();
    setWxFailed(false);
    setForecastProgress(null);
    fetchPointForecasts(
      tl.samples.map((s) => ({ lat: s.lat, lng: s.lng })),
      ac.signal,
      (done, total) => !ac.signal.aborted && setForecastProgress([done, total]),
    )
      .then((res) => !ac.signal.aborted && setWx({ key: samplesKey, ...res }))
      .catch((e) => {
        if (ac.signal.aborted || isAbort(e)) return;
        setWxFailed(true);
        addError(`Route forecast: ${msg(e)}`);
      });
    return () => ac.abort();
  }, [using, samplesKey, wx?.key]);

  const nwsCurrent = nws && nws.key === samplesKey ? nws : null;
  const wxCurrent = wx && wx.key === samplesKey ? wx : null;
  // The forecast behind everything route-aligned.
  const activeWx = using === 'nws' ? nwsCurrent : wxCurrent;

  // A new route starts again from the selected source.
  useEffect(() => {
    setFallback(null);
  }, [samplesKey]);

  const forecastLoading =
    busy ||
    (!!timeline &&
      !(activeWx && activeWx.forecasts.length === timeline.samples.length) &&
      (using === 'nws' ? nwsLoading || !nwsCurrent : !wxFailed));

  const sources = useMemo<ForecastSourceStatus[]>(() => {
    const omAllNull = !!wxCurrent && wxCurrent.forecasts.every((f) => f === null);
    const standIn = (id: ForecastSourceId) => fallback === id;
    const replaced = (id: ForecastSourceId) => fallback !== null && source === id;
    return [
      {
        id: 'nws',
        label: 'NOAA / NWS',
        inUse: using === 'nws',
        status: nwsLoading ? 'loading' : nwsCurrent ? nwsCurrent.status : using === 'nws' && timeline ? 'loading' : 'idle',
        note: replaced('nws')
          ? `${fallbackReason || 'The NWS forecast could not supply this trip'}, so the route forecast is coming from Open-Meteo instead.`
          : standIn('nws')
            ? `Standing in for Open-Meteo. ${nwsCurrent ? nwsCurrent.note || nwsCurrent.meta.source : ''}`.trim()
            : nwsCurrent
              ? nwsCurrent.note || nwsCurrent.meta.source
              : 'NWS forecaster-adjusted route forecast (US only, about 7 days) with the map layer from NOAA models.',
      },
      {
        id: 'openmeteo',
        label: 'Open-Meteo',
        inUse: using === 'openmeteo',
        status: wxFailed
          ? 'unavailable'
          : wxCurrent
            ? omAllNull
              ? 'unavailable'
              : wxCurrent.forecasts.some((f) => f === null)
                ? 'partial'
                : 'ready'
            : using === 'openmeteo' && timeline
              ? 'loading'
              : 'idle',
        note: replaced('openmeteo')
          ? `${fallbackReason || 'Open-Meteo could not supply this trip'}, so the route forecast is coming from NOAA / NWS instead.`
          : standIn('openmeteo')
            ? `Standing in for NOAA / NWS. ${wxCurrent ? wxCurrent.meta.source : ''}`.trim()
            : wxCurrent
              ? wxCurrent.meta.source
              : 'Model output via Open-Meteo for both the route forecast and the map layer. Worldwide, about 10 days. Free tier is limited per network.',
      },
    ];
  }, [timeline, source, using, fallback, fallbackReason, wxCurrent, wxFailed, nwsCurrent, nwsLoading]);

  const routeWeather = useMemo(
    () =>
      timeline && activeWx && activeWx.forecasts.length === timeline.samples.length
        ? evaluateRouteWeather(timeline, activeWx.forecasts, activeWx.meta)
        : null,
    [timeline, activeWx],
  );
  // Decide whether the selected source can supply this trip; if not, hand over to the other one.
  // Only the selected source is judged here: if the stand-in fails too, there is nowhere left to go.
  useEffect(() => {
    if (fallback !== null || !timeline) return;
    let reason: string | null = null;
    if (source === 'nws') {
      if (nwsCurrent?.status === 'unavailable') reason = `The NWS forecast did not load (${nwsCurrent.note || 'no data'})`;
    } else if (wxFailed) {
      reason = 'Open-Meteo did not load';
    } else if (wxCurrent && wxCurrent.forecasts.length > 0 && wxCurrent.forecasts.every((f) => f === null)) {
      reason = `Open-Meteo returned no forecast (${wxCurrent.meta.source})`;
    }
    // Loaded, but most of this trip's arrival times are outside what it covers (NWS: about 7 days).
    if (!reason && routeWeather && routeWeather.samples.length > 0 && routeWeather.missingCount >= routeWeather.samples.length / 2) {
      reason = `${source === 'nws' ? 'The NWS forecast' : 'Open-Meteo'} does not cover most of this trip's arrival times`;
    }
    if (!reason) return;
    setFallbackReason(reason);
    setFallback(source === 'nws' ? 'openmeteo' : 'nws');
  }, [fallback, timeline, source, nwsCurrent, wxCurrent, wxFailed, routeWeather]);

  const hazardSegments = useMemo(() => (routeWeather ? findHazardSegments(routeWeather) : []), [routeWeather]);
  const alertsResult = useMemo(
    () => (alertsRaw && timeline ? realignAlerts(alertsRaw, timeline) : alertsRaw),
    [alertsRaw, timeline],
  );

  // Self-heal after a rate limit or timeout: failed points come back as null (and are not cached),
  // so re-ask a little after Open-Meteo's per-minute window has rolled over. Cached points are free.
  const retryCount = useRef(0);
  useEffect(() => {
    if (!timeline || !wxCurrent || using !== 'openmeteo') return;
    const failed = wxCurrent.forecasts.some((f) => f === null);
    if (!failed) {
      retryCount.current = 0;
      return;
    }
    if (retryCount.current >= 3) return;
    const ac = new AbortController();
    const timer = window.setTimeout(() => {
      retryCount.current += 1;
      fetchPointForecasts(
        timeline.samples.map((s) => ({ lat: s.lat, lng: s.lng })),
        ac.signal,
      )
        .then((res) => !ac.signal.aborted && setWx({ key: wxCurrent.key, ...res }))
        .catch(() => {});
      loadGrid(timeline, 0);
    }, 70_000);
    return () => {
      window.clearTimeout(timer);
      ac.abort();
    };
  }, [timeline, wxCurrent, using, loadGrid]);

  const roads = useMemo(
    () => (roadsRaw && timeline ? realignRoadConditions(roadsRaw, timeline) : roadsRaw),
    [roadsRaw, timeline],
  );

  // Initial load.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    submit(initialPlan);
  }, [submit, initialPlan]);

  return {
    plan,
    route,
    timeline,
    forecastLoading,
    forecastProgress,
    gridProgress,
    forecast: timeline && activeWx && activeWx.forecasts.length === timeline.samples.length ? activeWx : null,
    routeWeather,
    hazardSegments,
    grid,
    gridStatus,
    alertsResult,
    alertsLoading,
    roads,
    roadsLoading,
    elevation,
    elevationLoading,
    towns: townsFor && route && townsFor.key === routeGeometryKey(route) ? townsFor.towns : null,
    busy,
    error,
    errors,
    source,
    using,
    sources,
    setSource,
    onViewChange,
    submit,
    changeDeparture,
  };
}
