import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { DrivingDays, LayerState, Place, RoadCamera, RoadEvent, TripPlan } from './types';
import { defaultPlan } from './lib/presets';
import { vehicleAt, withDaylightOnly } from './lib/timeline';
import { vehicleWeather } from './lib/weather/evaluate';
import { fmtDuration, fmtLocal, fmtMiles } from './lib/format';
import { useTrip } from './state/useTrip';
import { RATES, useClock } from './state/useClock';
import { useIsMobile } from './state/useIsMobile';
import { readPref, usePref, writePref } from './state/prefs';
import { TRAFFIC_UNAVAILABLE_NOTE, useOptimize } from './state/useOptimize';
import { useLive } from './state/useLive';
import MapView from './components/MapView';
import TripForm from './components/TripForm';
import PlaybackBar from './components/PlaybackBar';
import RouteTimeline from './components/RouteTimeline';
import VehiclePanel from './components/VehiclePanel';
import HazardList from './components/HazardList';
import DataStatus from './components/DataStatus';
import LayerToggles from './components/LayerToggles';
import OptimizeModal from './components/OptimizeModal';
import ForecastSourceSwitch from './components/ForecastSourceSwitch';
import RoadConditions from './components/RoadConditions';
import Directions from './components/Directions';
import CameraModal from './components/CameraModal';
import LoadProgress, { type LoadStage } from './components/LoadProgress';
import './App.css';

const isPlace = (v: unknown): v is Place => {
  const p = v as Place | null;
  return !!p && typeof p.label === 'string' && Number.isFinite(p.lat) && Number.isFinite(p.lng);
};
const isDays = (v: unknown): v is DrivingDays => {
  const d = v as DrivingDays | null;
  return (
    !!d &&
    typeof d.daylightOnly === 'boolean' &&
    (d.maxDriveHours === null || (Number.isFinite(d.maxDriveHours) && d.maxDriveHours > 0)) &&
    (d.startMinutes === null || (Number.isFinite(d.startMinutes) && d.startMinutes >= 0 && d.startMinutes < 24 * 60))
  );
};
const isPlan = (v: unknown): v is TripPlan => {
  const p = v as TripPlan | null;
  return (
    !!p &&
    isPlace(p.origin) &&
    isPlace(p.destination) &&
    Array.isArray(p.waypoints) &&
    p.waypoints.every(
      (w) =>
        !!w &&
        typeof w.id === 'string' &&
        isPlace(w.place) &&
        Number.isFinite(w.stopMinutes) &&
        (w.overnight === undefined || typeof w.overnight === 'boolean'),
    ) &&
    (p.days === undefined || isDays(p.days)) &&
    Number.isFinite(p.departureUtcMs) &&
    Number.isFinite(p.speedFactor) &&
    p.speedFactor > 0.3 &&
    p.speedFactor < 2
  );
};

/**
 * Starting trip: the one saved from last time if there is one, otherwise San Diego to Portland this
 * coming Friday at 10 PM Pacific. A saved or default departure that is no longer usable (already in
 * the past, or "next Friday" when that is a week away and beyond most forecasts) becomes the next
 * half hour from now.
 */
function initialPlan(): TripPlan {
  const fallback = defaultPlan();
  const plan = readPref<TripPlan>('plan', fallback, isPlan);
  const now = Date.now();
  const HALF_HOUR = 30 * 60_000;
  const soon = Math.ceil((now + 60_000) / HALF_HOUR) * HALF_HOUR;
  const stale = plan.departureUtcMs < now - 5 * 60_000;
  const tooFar = plan === fallback && plan.departureUtcMs - now > 6 * 24 * 3_600_000;
  return stale || tooFar ? { ...plan, departureUtcMs: soon } : plan;
}
const INITIAL_PLAN = initialPlan();
const NO_ROAD_EVENTS: RoadEvent[] = [];
const NO_CAMERAS: RoadCamera[] = [];
const DEFAULT_LAYERS: LayerState = {
  precip: true,
  wind: true,
  gusts: false,
  alerts: true,
  composite: false,
  radar: false,
  roads: true,
  cameras: true,
};
const isLayers = (v: unknown): v is LayerState =>
  !!v && typeof v === 'object' && Object.values(v as object).every((x) => typeof x === 'boolean');
const isTab = (v: unknown): v is Tab => v === 'plan' || v === 'drive' || v === 'timeline' || v === 'data';

type Tab = 'plan' | 'drive' | 'timeline' | 'data';
const TAB_LABEL: Record<Tab, string> = { plan: 'Plan', drive: 'Drive', timeline: 'Timeline', data: 'Data' };
const DESKTOP_TABS: Tab[] = ['plan', 'drive', 'data'];
const MOBILE_TABS: Tab[] = ['plan', 'drive', 'timeline', 'data'];

export default function App() {
  const trip = useTrip(INITIAL_PLAN);
  // Live GPS tracking: re-anchors the schedule to real progress without re-routing on every fix.
  const tracking = useLive({
    timeline: trip.timeline,
    onReanchor: (departureUtcMs) => trip.changeDeparture(departureUtcMs, false),
  });
  // The clock runs at real time only while tracking is actually working; if location was denied
  // the normal controls stay usable.
  const liveClock = tracking.live.status === 'locating' || tracking.live.status === 'tracking';
  const clock = useClock(trip.timeline, liveClock);
  const isMobile = useIsMobile();
  // Everything below persists across reloads (see state/prefs.ts).
  const [storedLayers, setLayers] = usePref<LayerState>('layers', DEFAULT_LAYERS, isLayers);
  const layers = useMemo(() => ({ ...DEFAULT_LAYERS, ...storedLayers }), [storedLayers]);
  const [follow, setFollow] = usePref('follow', false);
  // Turning live tracking on starts following the vehicle; the user can still switch Follow off.
  const wasTracking = useRef(false);
  useEffect(() => {
    if (tracking.enabled && !wasTracking.current) setFollow(true);
    wasTracking.current = tracking.enabled;
  }, [tracking.enabled, setFollow]);
  const [sidebarOpen, setSidebarOpen] = usePref('sidebarOpen', true);
  const [sheetOpen, setSheetOpen] = usePref('sheetOpen', true);
  const [tab, setTab] = usePref<Tab>('tab', 'plan', isTab);
  // Open by default where there is room for it; on a phone it starts as a chip.
  const [directionsOpen, setDirectionsOpen] = usePref('directionsOpen', !isMobile);

  // Remember the trip itself: places, stops, pace, and departure.
  useEffect(() => {
    writePref('plan', trip.plan);
  }, [trip.plan]);
  const optimize = useOptimize({ plan: trip.plan, route: trip.route, forecast: trip.forecast, towns: trip.towns });
  const [optimizeOpen, setOptimizeOpen] = useState(false);
  const openOptimize = () => setOptimizeOpen(true);
  // Traffic can only be scored when the plotted route itself came from a traffic-aware provider.
  const trafficAvailable = trip.route?.trafficAware ?? false;

  // Once the trip is playing, the forecast at the vehicle is what matters.
  useEffect(() => {
    if (clock.playing) setTab('drive');
  }, [clock.playing]);

  // The Timeline tab only exists on mobile (on desktop the chart lives in the dock).
  const tabs = isMobile ? MOBILE_TABS : DESKTOP_TABS;
  const activeTab: Tab = tabs.includes(tab) ? tab : 'drive';

  // Mobile: the map fills whatever the sheet leaves, so publish the sheet's live height.
  const appRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const app = appRef.current;
    const sheet = sheetRef.current;
    if (!app) return;
    if (!isMobile || !sheet) {
      app.style.removeProperty('--sheet-h');
      return;
    }
    const publish = () => app.style.setProperty('--sheet-h', `${Math.round(sheet.getBoundingClientRect().height)}px`);
    publish();
    const ro = new ResizeObserver(publish);
    ro.observe(sheet);
    return () => ro.disconnect();
  }, [isMobile]);

  const { timeline, routeWeather } = trip;
  const vehicle = useMemo(() => (timeline ? vehicleAt(timeline, clock.simTimeMs) : null), [timeline, clock.simTimeMs]);
  const vWeather = useMemo(
    () => (timeline && routeWeather && vehicle ? vehicleWeather(routeWeather, timeline, vehicle) : null),
    [timeline, routeWeather, vehicle],
  );
  const alerts = trip.alertsResult?.alerts ?? [];
  const roadEvents = trip.roads?.events ?? NO_ROAD_EVENTS;
  const cameras = trip.roads?.cameras ?? NO_CAMERAS;
  // The traffic camera whose live image is open, if any (not persisted).
  const [cameraId, setCameraId] = useState<string | null>(null);
  // Bumped by the "zoom to route" button.
  const [fitSignal, setFitSignal] = useState(0);
  const hazardCount = trip.hazardSegments.length + alerts.filter((a) => a.overlapsTrip).length;
  const originTz = trip.plan.origin.timezone ?? null;
  const sourceLabel = trip.sources.find((x) => x.id === trip.using)?.label;

  // What the loading bar reports. Counts come from the fetchers when they know them.
  const stages = useMemo<LoadStage[]>(() => {
    const count = (p: [number, number] | null) => (p ? { done: p[0], total: p[1] } : {});
    const haveRoute = !!timeline;
    const fc = trip.sources.find((x) => x.id === trip.using);
    const forecastFailed = !trip.forecastLoading && haveRoute && !routeWeather;
    const roadsFailed = trip.roads?.sources.filter((x) => x.status === 'unavailable') ?? [];
    return [
      {
        id: 'route',
        label: 'Route',
        status: trip.busy ? 'loading' : trip.error ? 'error' : haveRoute ? 'done' : 'pending',
        note: trip.error ?? undefined,
      },
      {
        id: 'forecast',
        label: `Forecast (${fc?.label ?? 'route'})`,
        status: !haveRoute ? 'pending' : trip.forecastLoading ? 'loading' : forecastFailed ? 'error' : 'done',
        ...(trip.forecastLoading ? count(trip.forecastProgress) : {}),
        note: forecastFailed ? fc?.note : undefined,
      },
      {
        id: 'grid',
        label: 'Map layer',
        status: !haveRoute
          ? 'pending'
          : trip.gridStatus === 'loading'
            ? 'loading'
            : trip.gridStatus === 'error'
              ? 'error'
              : trip.gridStatus === 'ready'
                ? 'done'
                : 'pending',
        ...(trip.gridStatus === 'loading' ? count(trip.gridProgress) : {}),
        note: trip.gridStatus === 'error' ? 'The forecast map layer could not be loaded from either source.' : undefined,
      },
      {
        id: 'roads',
        label: 'Road conditions',
        status: !haveRoute ? 'pending' : trip.roadsLoading ? 'loading' : roadsFailed.length ? 'error' : 'done',
        note: roadsFailed.length ? roadsFailed.map((x) => `${x.label}: ${x.note}`).join(' ') : undefined,
      },
      {
        id: 'alerts',
        label: 'Weather alerts',
        status: !haveRoute
          ? 'pending'
          : trip.alertsLoading
            ? 'loading'
            : trip.alertsResult?.status === 'unavailable'
              ? 'skipped'
              : 'done',
        note: trip.alertsResult?.status === 'unavailable' ? trip.alertsResult.note : undefined,
      },
    ];
  }, [
    timeline,
    routeWeather,
    trip.busy,
    trip.error,
    trip.sources,
    trip.using,
    trip.forecastLoading,
    trip.forecastProgress,
    trip.gridStatus,
    trip.gridProgress,
    trip.roads,
    trip.roadsLoading,
    trip.alertsLoading,
    trip.alertsResult,
  ]);
  const loadBar = <LoadProgress stages={stages} />;

  const playback = (
    <PlaybackBar
      timeline={timeline}
      vehicle={vehicle}
      timezone={vWeather?.timezone ?? originTz}
      playing={clock.playing}
      rate={clock.rate}
      rates={RATES}
      onPlayPause={clock.playPause}
      onRate={clock.setRate}
      onSeek={clock.seek}
      onRestart={clock.restart}
      departureUtcMs={trip.plan.departureUtcMs}
      originTimezone={originTz}
      onDepartureChange={trip.changeDeparture}
      onOptimize={openOptimize}
      live={tracking.live}
      liveSupported={tracking.supported}
      onLiveToggle={tracking.toggle}
    />
  );

  const chart = (
    <RouteTimeline
      timeline={timeline}
      routeWeather={routeWeather}
      hazardSegments={trip.hazardSegments}
      alerts={alerts}
      simTimeMs={clock.simTimeMs}
      onSeek={clock.seek}
      loading={trip.forecastLoading}
      sourceLabel={sourceLabel}
      roadEvents={roadEvents}
      directions={trip.route?.directions}
      elevation={trip.elevation}
    />
  );

  const overnights = timeline ? timeline.stops.filter((s) => s.overnight) : [];
  const nights = overnights.length;
  const nightS = overnights.reduce((sum, s) => sum + (s.departUtcMs - s.arriveUtcMs) / 1000, 0);
  const summary = timeline && (
    <dl className="tripsum">
      <div>
        <dt>Depart</dt>
        <dd>{fmtLocal(timeline.departUtcMs, originTz)}</dd>
      </div>
      <div>
        <dt>Arrive</dt>
        <dd>{fmtLocal(timeline.arriveUtcMs, trip.plan.destination.timezone ?? originTz)}</dd>
      </div>
      <div>
        <dt>Distance</dt>
        <dd>{fmtMiles(timeline.totalDistM)}</dd>
      </div>
      <div>
        <dt>Drive / stops</dt>
        <dd>
          {fmtDuration(timeline.driveDurationS)} / {fmtDuration(timeline.stopDurationS - nightS)}
        </dd>
      </div>
      {nights > 0 && (
        <div>
          <dt>Nights</dt>
          <dd>{nights}</dd>
        </div>
      )}
    </dl>
  );

  const tabStrip = (
    <div className="tabs" role="tablist" aria-label="Sections" style={{ gridTemplateColumns: `repeat(${tabs.length}, 1fr)` }}>
      {tabs.map((id) => (
        <button
          key={id}
          type="button"
          role="tab"
          id={`tab-${id}`}
          aria-selected={activeTab === id}
          aria-controls={`pane-${id}`}
          className={`tabs__tab${activeTab === id ? ' is-active' : ''}`}
          onClick={() => {
            setTab(id);
            setSheetOpen(true);
          }}
        >
          {TAB_LABEL[id]}
          {id === 'drive' && hazardCount > 0 && <span className="tabs__count">{hazardCount}</span>}
        </button>
      ))}
    </div>
  );

  /* Panes stay mounted (hidden) so unsaved form edits survive a tab switch. */
  const pane = (id: Tab, children: React.ReactNode) => (
    <div
      className={`app__scroll${id === 'timeline' ? ' app__scroll--chart' : ''}`}
      role="tabpanel"
      id={`pane-${id}`}
      aria-labelledby={`tab-${id}`}
      hidden={activeTab !== id}
    >
      {children}
    </div>
  );

  const panes = (
    <>
      {pane(
        'plan',
        <>
          {isMobile && summary}
          <TripForm
            plan={trip.plan}
            onSubmit={trip.submit}
            onDepartureChange={trip.changeDeparture}
            onOptimize={openOptimize}
            busy={trip.busy}
            error={trip.error}
          />
        </>,
      )}
      {pane(
        'drive',
        <>
          <VehiclePanel
            vehicle={vehicle}
            weather={vWeather}
            timeline={timeline}
            loading={trip.forecastLoading}
            sourceLabel={sourceLabel}
            live={tracking.live}
          />
          <HazardList
            segments={trip.hazardSegments}
            alerts={alerts}
            alertsNote={trip.alertsResult?.note ?? null}
            timeline={timeline}
            routeWeather={routeWeather}
            onSeek={clock.seek}
            loading={trip.forecastLoading}
          />
          <RoadConditions
            result={trip.roads}
            loading={trip.roadsLoading}
            timeline={timeline}
            onSeek={clock.seek}
            cameras={cameras}
            onOpenCamera={setCameraId}
            simTimeMs={clock.simTimeMs}
          />
        </>,
      )}
      {isMobile && pane('timeline', chart)}
      {pane(
        'data',
        <>
          <ForecastSourceSwitch source={trip.source} sources={trip.sources} onChange={trip.setSource} />
          <DataStatus
          route={trip.route}
          routeWeather={routeWeather}
          grid={trip.grid}
          gridStatus={trip.gridStatus}
          alertsResult={trip.alertsResult}
          errors={trip.errors}
          source={trip.source}
          sources={trip.sources}
          forecastLoading={trip.forecastLoading}
          roadSources={trip.roads?.sources}
          radarOn={layers.radar ?? false}
          radarNote="Live radar: NOAA/NWS MRMS quality-controlled base reflectivity (1 km, contiguous US), from NCEP. Observation of the present, drawn only while the clock is within an hour of now."
          />
        </>,
      )}
    </>
  );

  const cls = ['app', isMobile ? 'app--mobile' : 'app--desktop'];
  if (!isMobile && !sidebarOpen) cls.push('app--collapsed');
  if (isMobile && !sheetOpen) cls.push('app--sheet-min');

  return (
    <div ref={appRef} className={cls.join(' ')}>
      {/* The map keeps the same tree position in both layouts so it is never remounted. */}
      <div className="app__map">
        <MapView
          timeline={timeline}
          grid={trip.grid}
          routeWeather={routeWeather}
          hazardSegments={trip.hazardSegments}
          alerts={alerts}
          layers={layers}
          simTimeRef={clock.simTimeRef}
          followVehicle={follow}
          onSeek={clock.seek}
          gridStatus={trip.gridStatus}
          forecastLoading={trip.forecastLoading}
          roadEvents={roadEvents}
          cameras={cameras}
          onCameraOpen={setCameraId}
          activeCameraId={cameraId}
          gps={tracking.live.fix}
          onViewChange={trip.onViewChange}
          fitRouteSignal={fitSignal}
        />
      </div>

      <OptimizeModal
        open={optimizeOpen}
        onClose={() => setOptimizeOpen(false)}
        plan={trip.plan}
        timeline={timeline}
        originTimezone={originTz}
        trafficAvailable={trafficAvailable}
        trafficNote={trafficAvailable ? null : TRAFFIC_UNAVAILABLE_NOTE}
        state={optimize.state}
        onRun={optimize.run}
        onApply={(departureUtcMs, daylightOnly) => {
          const next = withDaylightOnly(trip.plan, daylightOnly);
          if (next !== trip.plan) trip.submit({ ...next, departureUtcMs }, true);
          else trip.changeDeparture(departureUtcMs, true);
          setOptimizeOpen(false);
          optimize.reset(); // scores were computed against the old departure's route timing
        }}
      />

      {/* Driving directions float over the map and can be tucked away into a chip. */}
      {timeline &&
        (directionsOpen ? (
          <section className="app__dir" aria-label="Driving directions">
            <button
              type="button"
              className="app__dir-hide"
              onClick={() => setDirectionsOpen(false)}
              aria-label="Hide directions"
              title="Hide directions"
            >
              ×
            </button>
            <Directions route={trip.route} timeline={timeline} simTimeMs={clock.simTimeMs} onSeek={clock.seek} />
          </section>
        ) : (
          <button
            type="button"
            className="app__dir-chip"
            onClick={() => setDirectionsOpen(true)}
            aria-label="Show driving directions"
          >
            <span aria-hidden="true">↱</span> Directions
          </button>
        ))}

      <CameraModal
        cameras={cameras}
        cameraId={cameraId}
        timeline={timeline}
        onClose={() => setCameraId(null)}
        onSelect={setCameraId}
        onSeek={clock.seek}
      />

      {timeline && (
        <button
          type="button"
          className="app__fit"
          onClick={() => setFitSignal((n) => n + 1)}
          aria-label="Zoom to route"
          title="Zoom to route"
        >
          <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
            <path d="M3 7V3h4M13 3h4v4M17 13v4h-4M7 17H3v-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M7 13c1.5-.5 1-3 2.5-3.5S12 8.5 13 7" fill="none" stroke="var(--accent)" strokeWidth="1.8" strokeLinecap="round" />
          </svg>
          <span>Route</span>
        </button>
      )}

      <div className="app__layers">
        <LayerToggles layers={layers} onChange={setLayers} followVehicle={follow} onFollowChange={setFollow} />
      </div>

      {isMobile ? (
        <section ref={sheetRef} className="sheet" aria-label="Trip controls">
          <button
            type="button"
            className="sheet__handle"
            onClick={() => setSheetOpen((o) => !o)}
            aria-expanded={sheetOpen}
            aria-label={sheetOpen ? 'Collapse panel to see more map' : 'Expand panel'}
          >
            <span aria-hidden="true" />
          </button>
          <div className="sheet__load">{loadBar}</div>
          <div className="sheet__playback">{playback}</div>
          {tabStrip}
          <div className="sheet__body" hidden={!sheetOpen}>
            {panes}
          </div>
        </section>
      ) : (
        <>
          <aside className="app__sidebar" aria-label="Trip planner">
            <header className="brand">
              <div className="brand__mark" aria-hidden="true" />
              <div>
                <h1 className="brand__name">Roadtripper</h1>
                <p className="brand__tag">Drive the forecast before you drive the road</p>
              </div>
              <button
                type="button"
                className="brand__collapse"
                onClick={() => setSidebarOpen(false)}
                aria-label="Hide planner"
                title="Hide planner"
              >
                ‹
              </button>
            </header>
            {summary}
            {tabStrip}
            {panes}
          </aside>

          <div className="app__load">{loadBar}</div>

          {!sidebarOpen && (
            <button type="button" className="app__reopen" onClick={() => setSidebarOpen(true)} aria-label="Show planner">
              › Plan
            </button>
          )}

          <section className="app__dock" aria-label="Playback and route timeline">
            {playback}
            {chart}
          </section>
        </>
      )}
    </div>
  );
}
