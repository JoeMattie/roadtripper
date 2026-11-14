import { useEffect, useRef, type RefObject } from 'react';
import 'maplibre-gl/dist/maplibre-gl.css';
import '../map/map.css';
import type { GpsFix, HazardSegment, LayerState, RoadCamera, RoadEvent, RouteWeather, TripTimeline, WeatherGrid, WxAlert } from '../types';
import { MapEngine, type MapViewBounds } from '../map/engine';
import MapLegend from '../map/MapLegend';

const NO_ROAD_EVENTS: RoadEvent[] = [];
const NO_CAMERAS: RoadCamera[] = [];

export type { MapViewBounds };

export interface MapViewProps {
  timeline: TripTimeline | null;
  grid: WeatherGrid | null;
  routeWeather: RouteWeather | null;
  hazardSegments: HazardSegment[];
  alerts: WxAlert[];
  /** precip / wind / gusts / alerts toggles */
  layers: LayerState;
  /** Mutable clock, read inside the map's own requestAnimationFrame loop. Never causes a React render. */
  simTimeRef: RefObject<number>;
  followVehicle: boolean;
  /** State DOT road events (closures, chain controls, roadwork...) drawn when `layers.roads` is not false. */
  roadEvents?: RoadEvent[];
  /** Traffic cameras along the route, drawn when `layers.cameras` is not false. */
  cameras?: RoadCamera[];
  /** A camera marker was clicked or tapped: open its image. The map never moves the clock for this. */
  onCameraOpen?: (cameraId: string) => void;
  /** Camera whose image is currently open; its marker gets a highlighted ring. */
  activeCameraId?: string | null;
  /** Live device position. When set, the vehicle marker (and Follow) use it instead of the simulated position. */
  gps?: GpsFix | null;
  /**
   * The visible map area changed and has settled (debounced; throttled while the follow camera is running).
   * Bounds are the whole map canvas, including the parts under floating panels.
   */
  onViewChange?: (view: MapViewBounds) => void;
  /** Change this number to bring the whole route back into view (the "zoom to route" button). */
  fitRouteSignal?: number;
  /** Forecast grid fetch state. While 'loading' the map says so instead of showing a no-data message. */
  gridStatus?: 'idle' | 'loading' | 'ready' | 'error';
  /** True while the route forecast is being fetched: "no forecast" pins are held back until it finishes. */
  forecastLoading?: boolean;
  /** User clicked the route, a forecast pin or an alert badge: jump the clock to that point's ETA. */
  onSeek?: (tMs: number) => void;
}

/**
 * Full-bleed map: basemap, route, vehicle and the animated forecast layer.
 * This component is a thin React shell; all drawing lives in src/map/engine.ts and is driven imperatively.
 */
export default function MapView(props: MapViewProps) {
  const { timeline, grid, routeWeather, hazardSegments, alerts, layers, simTimeRef, followVehicle, roadEvents = NO_ROAD_EVENTS } = props;
  const { gridStatus = 'idle', forecastLoading = false, cameras = NO_CAMERAS, activeCameraId = null, gps = null } = props;
  const rootRef = useRef<HTMLDivElement>(null);
  const glRef = useRef<HTMLDivElement>(null);
  const legendRef = useRef<HTMLElement>(null);
  const validRef = useRef<HTMLElement>(null);
  const bannerRef = useRef<HTMLDivElement>(null);
  const radarRef = useRef<HTMLElement>(null);
  const failRef = useRef<HTMLElement>(null);
  const recenterRef = useRef<HTMLButtonElement>(null);
  const engineRef = useRef<MapEngine | null>(null);

  const latest = useRef(props);
  useEffect(() => {
    latest.current = props;
  });

  // Create / destroy the map. Safe under StrictMode's mount -> unmount -> mount.
  useEffect(() => {
    const container = glRef.current;
    const root = rootRef.current;
    if (!container || !root) return;
    const engine = new MapEngine({
      container,
      ui: { root, legend: legendRef.current, valid: validRef.current, banner: bannerRef.current, radar: radarRef.current, fail: failRef.current, recenter: recenterRef.current },
      simTimeRef,
      getOnSeek: () => latest.current.onSeek,
      getOnCameraOpen: () => latest.current.onCameraOpen,
      getOnViewChange: () => latest.current.onViewChange,
    });
    engineRef.current = engine;
    const p = latest.current;
    engine.setLoading(p.gridStatus ?? 'idle', p.forecastLoading ?? false);
    engine.setLayers(p.layers);
    engine.setGrid(p.grid);
    engine.setRouteWeather(p.routeWeather);
    engine.setHazards(p.hazardSegments);
    engine.setAlerts(p.alerts);
    engine.setRoadEvents(p.roadEvents ?? NO_ROAD_EVENTS);
    engine.setCameras(p.cameras ?? NO_CAMERAS);
    engine.setActiveCamera(p.activeCameraId ?? null);
    engine.setTimeline(p.timeline);
    engine.setGps(p.gps ?? null);
    engine.setFollow(p.followVehicle);
    return () => {
      engineRef.current = null;
      engine.destroy();
    };
  }, [simTimeRef]);

  useEffect(() => engineRef.current?.setLoading(gridStatus, forecastLoading), [gridStatus, forecastLoading]);
  const fitSeen = useRef(props.fitRouteSignal);
  useEffect(() => {
    if (props.fitRouteSignal === fitSeen.current) return;
    fitSeen.current = props.fitRouteSignal;
    engineRef.current?.zoomToRoute();
  }, [props.fitRouteSignal]);
  useEffect(() => engineRef.current?.setLayers(layers), [layers]);
  useEffect(() => engineRef.current?.setGrid(grid), [grid]);
  useEffect(() => engineRef.current?.setRouteWeather(routeWeather), [routeWeather]);
  useEffect(() => engineRef.current?.setHazards(hazardSegments), [hazardSegments]);
  useEffect(() => engineRef.current?.setAlerts(alerts), [alerts]);
  useEffect(() => engineRef.current?.setRoadEvents(roadEvents), [roadEvents]);
  useEffect(() => engineRef.current?.setCameras(cameras), [cameras]);
  useEffect(() => engineRef.current?.setActiveCamera(activeCameraId), [activeCameraId]);
  useEffect(() => engineRef.current?.setTimeline(timeline), [timeline]);
  useEffect(() => engineRef.current?.setGps(gps), [gps]);
  useEffect(() => engineRef.current?.setFollow(followVehicle), [followVehicle]);

  return (
    <div className="mv-map" ref={rootRef}>
      <div className="mv-map__gl" ref={glRef} role="application" aria-label="Route map with forecast layer" />
      <div className="mv-map__vignette" aria-hidden="true" />
      <div className="mv-map__banner" ref={bannerRef} role="status" hidden />
      <button type="button" className="mv-map__recenter" ref={recenterRef} hidden>
        Re-centre on vehicle
      </button>
      <MapLegend
        layers={layers}
        grid={grid}
        routeWeather={routeWeather}
        rootRef={legendRef}
        validRef={validRef}
        radarRef={radarRef}
        failRef={failRef}
      />
    </div>
  );
}
