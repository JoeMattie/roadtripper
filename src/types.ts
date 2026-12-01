/**
 * Roadtripper shared contracts. THIS FILE IS THE INTEGRATION CONTRACT.
 * Do not change existing shapes; if you must add something, add optional fields only.
 *
 * Conventions
 * - All times are UTC epoch milliseconds (`...UtcMs`) or seconds of duration (`...S`).
 * - All stored units are metric: metres, km/h, mm, deg C. Display conversion lives in src/lib/format.ts.
 * - Coordinates in arrays are [lng, lat] (GeoJSON order). Named fields use `lat` / `lng`.
 * - Wind direction is meteorological: degrees the wind blows FROM (0 = from north).
 */

export type LngLat = [number, number];

export interface Place {
  label: string;
  lat: number;
  lng: number;
  /** IANA zone, e.g. "America/Los_Angeles". Filled by the geocoder when known. */
  timezone?: string;
}

export interface Waypoint {
  id: string;
  place: Place;
  /** Dwell time at this waypoint. 0 = drive-through via point. */
  stopMinutes: number;
  /**
   * Spend the night here: stay until the next day's start (see DrivingDays.startMinutes) instead of
   * for `stopMinutes`.
   */
  overnight?: boolean;
}

/**
 * How a trip is split into driving days. Absent = drive straight through.
 * Later days start at `startMinutes` local time where the vehicle spent the night.
 */
export interface DrivingDays {
  /** Drive only while it is light (sun above -6 degrees): park at civil dusk, go on at civil dawn. */
  daylightOnly: boolean;
  /** Most driving hours in one day. Reaching it ends the day wherever the vehicle is. null = no limit. */
  maxDriveHours: number | null;
  /** Local time each later day starts, minutes after midnight. null = at first light (civil dawn). */
  startMinutes: number | null;
}

export interface TripPlan {
  origin: Place;
  destination: Place;
  waypoints: Waypoint[];
  departureUtcMs: number;
  /**
   * Vehicle pace relative to the routing provider's estimate.
   * driveDuration = providerDuration / speedFactor. 1 = provider ETA, 0.85 = RV that is 15% slower.
   */
  speedFactor: number;
  /** Daylight-only driving, a daily driving limit, and the start time of later days. */
  days?: DrivingDays;
}

/* ------------------------------------------------------------------ routing */

export type RouteProviderId = 'tomtom' | 'osrm';

/** One drive leg between consecutive plan points (origin -> wp1 -> ... -> destination). */
export interface RouteLeg {
  coords: LngLat[];
  /** Metres from leg start, one per coord, starts at 0, monotonic. */
  cumDistM: number[];
  /** Provider drive seconds from leg start, one per coord, starts at 0, monotonic. No stops, no speedFactor. */
  cumTimeS: number[];
  distanceM: number;
  durationS: number;
}

export interface RouteResult {
  provider: RouteProviderId;
  /** True only when durations come from the provider's departure-time traffic model. */
  trafficAware: boolean;
  /**
   * 'segment' = provider returned per-segment durations.
   * 'leg' = only leg totals are real; within-leg times are distance-proportional estimates.
   */
  timePrecision: 'segment' | 'leg';
  /** Human sentence for the UI, e.g. "Baseline free-flow estimate (OSRM). No traffic prediction." */
  note: string;
  legs: RouteLeg[];
  distanceM: number;
  durationS: number;
  /** Provider's no-traffic duration and predicted delay, when it reports them. */
  noTrafficDurationS?: number;
  trafficDelayS?: number;
  /** Departure time the provider computed traffic for (trafficAware only). */
  computedForDepartureUtcMs?: number;
  fetchedAtMs: number;
  attribution: string;
  /**
   * Coarse driving directions: where the trip changes highway, not turn-by-turn. Ordered by distance.
   * Optional: absent when the provider gave no guidance.
   */
  directions?: RouteDirection[];
}

/** One coarse direction step, e.g. "Merge onto I-5 N toward Sacramento". */
export interface RouteDirection {
  /** Metres from the start of the whole trip (all legs), matching TripTimeline.path.distM. */
  distM: number;
  lat: number;
  lng: number;
  kind: 'depart' | 'highway' | 'exit' | 'fork' | 'waypoint' | 'arrive' | 'other';
  /** Full sentence for the list, e.g. "Take exit 221 for CA-58 E toward Bakersfield". */
  text: string;
  /** Road being joined, as signed: "I-5 N", "CA-99 N", "US-97". null if unnamed. */
  road: string | null;
  /** Sign destination if the provider gives one ("Sacramento"). */
  towards: string | null;
  /** Metres driven on this road before the next direction (0 for the last). */
  lengthM: number;
  legIndex: number;
}

export interface RouteRequest {
  points: Place[]; // origin, ...waypoints, destination
  departureUtcMs: number;
}

export interface RouteProvider {
  id: RouteProviderId;
  /** True if changing departure time changes the result (so the app must refetch). */
  departureSensitive: boolean;
  route(req: RouteRequest, signal?: AbortSignal): Promise<RouteResult>;
}

/** A town near the route: a place the schedule can end a day. */
export interface RouteTown {
  name: string;
  population: number;
  lat: number;
  lng: number;
  /** Metres from trip start of the nearest point on the route, and how far the town is from it. */
  distM: number;
  offRouteM: number;
}

/* ----------------------------------------------------------------- timeline */

/** A distance-based sample along the trip. Locations are stable when only departure time changes. */
export interface RouteSample {
  index: number;
  lat: number;
  lng: number;
  /** Metres from trip start. */
  distM: number;
  /** Arrival time at this point including speedFactor and upstream stops. */
  etaUtcMs: number;
  legIndex: number;
}

export interface StopEvent {
  /** The waypoint's id, or `night-N` for an overnight stop the schedule made on the road. */
  waypointId: string;
  label: string;
  lat: number;
  lng: number;
  distM: number;
  arriveUtcMs: number;
  departUtcMs: number;
  /**
   * Set when this stop runs overnight. `night` counts from 1. `reason`: 'dark' = parked for darkness,
   * 'hours' = the day's driving limit was reached, 'planned' = a waypoint marked for the night.
   */
  overnight?: { night: number; reason: 'dark' | 'hours' | 'planned' };
}

export interface TripTimeline {
  plan: TripPlan;
  route: RouteResult;
  /**
   * Full-resolution trip polyline with an absolute time at every vertex.
   * A stop appears as two consecutive vertices at the same coord with different tMs.
   * tMs is monotonic non-decreasing; distM is monotonic non-decreasing.
   */
  path: { coords: LngLat[]; distM: number[]; tMs: number[] };
  samples: RouteSample[];
  stops: StopEvent[];
  departUtcMs: number;
  arriveUtcMs: number;
  totalDistM: number;
  /** Driving seconds after speedFactor, excluding stops. */
  driveDurationS: number;
  stopDurationS: number;
}

export interface VehicleState {
  tMs: number;
  lat: number;
  lng: number;
  distM: number;
  remainingDistM: number;
  /** Compass bearing of travel, degrees clockwise from north. */
  bearingDeg: number;
  /** Instantaneous modelled speed, km/h (0 while stopped). */
  speedKph: number;
  stoppedAt: StopEvent | null;
  /** 'before' departure, 'driving', 'stopped', or 'arrived'. */
  phase: 'before' | 'driving' | 'stopped' | 'arrived';
  /** Fractional index into timeline.samples (for interpolating per-sample data). */
  sampleCursor: number;
}

/* ------------------------------------------------------------------ weather */

export interface HourlySeries {
  timesUtcMs: number[];
  tempC: (number | null)[];
  precipMm: (number | null)[]; // mm in the preceding hour
  precipProbPct: (number | null)[];
  snowfallCm: (number | null)[];
  windKph: (number | null)[]; // 10 m sustained
  gustKph: (number | null)[]; // 10 m gusts
  windDirDeg: (number | null)[];
  weatherCode: (number | null)[]; // WMO code
  visibilityM: (number | null)[];
}

export interface PointForecast {
  /** Requested location. */
  lat: number;
  lng: number;
  /** Grid cell the model actually answered for. */
  gridLat: number;
  gridLng: number;
  elevationM: number | null;
  timezone: string; // IANA
  utcOffsetS: number;
  series: HourlySeries;
  fetchedAtMs: number;
}

/** Forecast interpolated to a single instant. */
export interface WxAt {
  validUtcMs: number;
  tempC: number | null;
  precipMm: number | null;
  precipProbPct: number | null;
  snowfallCm: number | null;
  windKph: number | null;
  gustKph: number | null;
  windDirDeg: number | null;
  weatherCode: number | null;
  visibilityM: number | null;
}

export type HazardLevel = 0 | 1 | 2 | 3; // none, watch, caution, severe

export interface Hazard {
  level: HazardLevel;
  reasons: string[];
}

export interface SampleWeather {
  sample: RouteSample;
  /** null = sample ETA is outside forecast coverage or the fetch failed. */
  wx: WxAt | null;
  timezone: string | null;
  hazard: Hazard;
  /** Crosswind component relative to direction of travel, km/h of gust. null if unknown. */
  crosswindGustKph: number | null;
}

export interface ForecastMeta {
  source: string; // e.g. "Open-Meteo (best_match)"
  /** Model run / issue time if the provider exposes it, else null. */
  modelRunUtcMs: number | null;
  fetchedAtMs: number;
  coverageStartUtcMs: number | null;
  coverageEndUtcMs: number | null;
  attribution: string;
}

export interface RouteWeather {
  samples: SampleWeather[];
  /** One per timeline sample, same order. null where fetch failed. */
  forecasts: (PointForecast | null)[];
  meta: ForecastMeta;
  missingCount: number;
}

export interface HazardSegment {
  id: string;
  startIndex: number; // sample indices, inclusive
  endIndex: number;
  level: HazardLevel;
  startUtcMs: number;
  endUtcMs: number;
  startDistM: number;
  endDistM: number;
  peakGustKph: number | null;
  peakWindKph: number | null;
  peakPrecipMm: number | null;
  /** Short title, e.g. "Gusts to 48 mph". */
  label: string;
  reasons: string[];
  /** Sample index of the worst point; jump target. */
  peakIndex: number;
}

export interface VehicleWeather {
  wx: WxAt | null;
  timezone: string | null;
  hazard: Hazard;
  crosswindGustKph: number | null;
}

/** Regular lat/lng forecast grid bounded around the route. Model approximation, NOT radar. */
export interface WeatherGrid {
  /** Ascending. */
  lats: number[];
  lngs: number[];
  timesUtcMs: number[];
  /**
   * Flattened [t][latIdx][lngIdx]: index = (t * lats.length + latIdx) * lngs.length + lngIdx.
   * NaN where no data (cell outside the route corridor or fetch failed).
   */
  precipMm: Float32Array;
  windKph: Float32Array;
  gustKph: Float32Array;
  /** Wind vector components in km/h, direction of motion (u = eastward, v = northward). */
  windU: Float32Array;
  windV: Float32Array;
  tempC: Float32Array;
  stepDeg: number;
  /** Number of grid cells that were actually requested. */
  cellCount: number;
  meta: ForecastMeta;
}

export type GridField = 'precipMm' | 'windKph' | 'gustKph' | 'windU' | 'windV' | 'tempC';

export interface WxAlert {
  id: string;
  event: string; // "High Wind Warning"
  severity: 'Extreme' | 'Severe' | 'Moderate' | 'Minor' | 'Unknown';
  headline: string;
  description: string;
  areaDesc: string;
  onsetUtcMs: number | null;
  endsUtcMs: number | null;
  /** Timeline sample indices whose location falls in the alert area. */
  sampleIndices: number[];
  /** True if the vehicle's ETA at any affected sample falls inside [onset, ends]. */
  overlapsTrip: boolean;
  url: string | null;
}

export interface AlertsResult {
  alerts: WxAlert[];
  status: 'ok' | 'partial' | 'unavailable';
  note: string;
  fetchedAtMs: number;
}

/* ----------------------------------------------------------------------- ui */

export interface LayerState {
  precip: boolean;
  wind: boolean;
  gusts: boolean;
  alerts: boolean;
  /**
   * Composite view: the forecast field ignores the sim clock and instead shows, at every spot in the
   * corridor, the forecast for the time the vehicle passes the nearest point of the route.
   */
  composite?: boolean;
  /**
   * Live NOAA weather radar. Observation of the present, never a forecast: it must be labelled with
   * its observation time and must not be drawn when the sim clock is far from the present.
   */
  radar?: boolean;
  /** State DOT road conditions (chain controls, closures, roadwork, incidents) along the route. */
  roads?: boolean;
  /** Traffic camera icons along the route; each opens the live image. */
  cameras?: boolean;
}

/** Where the route forecast (timeline, vehicle panel, hazards, optimizer) comes from. */
export type ForecastSourceId = 'openmeteo' | 'nws';

export interface ForecastSourceStatus {
  id: ForecastSourceId;
  label: string; // "Open-Meteo model" / "NWS forecast"
  status: 'idle' | 'loading' | 'ready' | 'partial' | 'unavailable';
  /** Why it is partial/unavailable, or a one-line description when ready. */
  note: string;
  /**
   * True for the source actually supplying the route forecast. Normally the selected one; during a
   * fallback it is the other source, standing in because the selected one failed or does not cover the trip.
   */
  inUse?: boolean;
}

/* ----------------------------------------------------------------- optimize */
/* "Find best departure time": scan candidate departures and score what the driver wants to avoid. */

export type AvoidKind = 'wind' | 'rain' | 'ice' | 'fog' | 'nightGrades' | 'traffic';

export interface OptimizeRequest {
  avoid: AvoidKind[];
  /** Earliest and latest departure to consider. */
  windowStartUtcMs: number;
  windowEndUtcMs: number;
  /** Spacing between candidate departures. */
  stepMinutes: number;
  /** Score every departure as if the plan drove in daylight only (true) or day and night (false). Absent = as the plan says. */
  daylightOnly?: boolean;
}

/** A sustained steep stretch of the route. */
export interface GradeSegment {
  kind: 'climb' | 'descent';
  startDistM: number;
  endDistM: number;
  /** Signed average grade in percent (+ uphill in the direction of travel). */
  avgGradePct: number;
  /** Steepest smoothed grade inside the segment, absolute percent. */
  maxGradePct: number;
  /** Signed elevation change over the segment, metres. */
  elevChangeM: number;
  /** Highest point in the segment, metres. */
  peakElevM: number;
  lat: number; // midpoint, for labelling / jumping
  lng: number;
}

export interface ElevationProfile {
  /** Metres from trip start, ascending; same length as elevM. */
  distM: number[];
  elevM: number[];
  spacingM: number;
  segments: GradeSegment[];
  source: string;
  /** Plain-language caveat about resolution/accuracy for the UI. */
  note: string;
  fetchedAtMs: number;
}

export interface TrafficPoint {
  departureUtcMs: number;
  travelTimeS: number;
  noTrafficTravelTimeS: number;
  /** travelTimeS - noTrafficTravelTimeS, never negative. */
  delayS: number;
}

/** Provider-predicted whole-trip travel time for a set of departure times. */
export interface TrafficProfile {
  points: TrafficPoint[]; // ascending by departure; failed departures are omitted
  status: 'ok' | 'partial' | 'unavailable';
  note: string;
  fetchedAtMs: number;
}

export interface KindScore {
  /** Penalty contribution, >= 0; lower is better. Comparable across candidates, not across kinds. */
  penalty: number;
  /** Minutes of the drive affected (for traffic: minutes of predicted delay). */
  minutes: number;
  /** One short line for the UI, imperial units, e.g. "42 min of gusts over 35 mph, peak 48 mph near mi 730". */
  detail: string;
  /** Worst moment, as a jump target. */
  worst?: { utcMs: number; distM: number; label: string };
}

export interface CandidateScore {
  departureUtcMs: number;
  arriveUtcMs: number;
  /** Sum of the selected kinds' penalties. Lower is better. */
  total: number;
  byKind: Partial<Record<AvoidKind, KindScore>>;
  /** How much of this trip the forecast covers. Candidates that are not 'full' rank after those that are. */
  coverage: 'full' | 'partial' | 'none';
  /** When driving starts, if the departure waits at the start for first light. */
  rollsUtcMs?: number;
  /** Overnight stops on this trip, the wait for first light at the start included. */
  nights?: number;
}

export interface OptimizeResult {
  request: OptimizeRequest;
  /** Ascending by departure time. */
  candidates: CandidateScore[];
  /** Indices into `candidates`, best first. */
  ranked: number[];
  /** Score of the departure that was set when the search ran (may fall outside the window). */
  current: CandidateScore;
  /** Kinds the user asked for that could not be scored, with the reason. */
  unavailable: Partial<Record<AvoidKind, string>>;
  /** Caveats to show with the result. */
  notes: string[];
  computedAtMs: number;
}

export interface OptimizeState {
  status: 'idle' | 'running' | 'done' | 'error';
  /** Short progress line while running, e.g. "Checking traffic for 25 departure times". */
  progress: string | null;
  result: OptimizeResult | null;
  error: string | null;
}

/* ---------------------------------------------------------- road conditions */
/* State DOT data (Caltrans, ODOT TripCheck). Mostly current conditions; scheduled items carry times. */

export type RoadSourceId = 'caltrans' | 'odot';
export type RoadEventKind = 'closure' | 'chainControl' | 'laneClosure' | 'incident' | 'roadwork' | 'sign' | 'roadWeather' | 'other';

export interface RoadEvent {
  id: string;
  source: RoadSourceId;
  kind: RoadEventKind;
  /** Short headline, e.g. "Chain controls R2: Siskiyou Summit". */
  title: string;
  description: string;
  road: string | null; // "I-5"
  direction: string | null; // "NB", "SB", ...
  lat: number;
  lng: number;
  /** Scheduled window if the source gives one. Both null = a current condition with no schedule. */
  startUtcMs: number | null;
  endUtcMs: number | null;
  updatedUtcMs: number | null;
  severity: 'info' | 'minor' | 'major' | 'closed';
  /** Nearest timeline sample, metres along the route, and metres off the route line. */
  sampleIndex: number;
  distM: number;
  offRouteM: number;
  /** When the vehicle passes this point. */
  etaUtcMs: number;
  /**
   * Scheduled items: whether the window contains the ETA.
   * null for unscheduled current conditions (true now, unknown at ETA).
   */
  activeAtEta: boolean | null;
  url: string | null;
}

export interface RoadSourceStatus {
  id: RoadSourceId;
  label: string; // "Caltrans" / "ODOT TripCheck"
  status: 'ok' | 'partial' | 'unavailable' | 'needsKey' | 'notOnRoute';
  note: string;
  fetchedAtMs: number | null;
  attribution: string;
}

/** A roadside traffic camera on the route, from the state DOT's public camera list. */
export interface RoadCamera {
  id: string;
  source: RoadSourceId;
  /** Location name as the DOT gives it, e.g. "I-5 : Siskiyou Summit". */
  name: string;
  road: string | null;
  /** Direction the camera looks or the carriageway it covers, if stated. */
  direction: string | null;
  lat: number;
  lng: number;
  /** Still image, refreshed by the DOT every minute or few. Hot-linked, not copied. */
  imageUrl: string;
  /** Live video stream (HLS or similar) when the DOT offers one. */
  streamUrl: string | null;
  /** The DOT's own page for this camera, if there is one. */
  pageUrl: string | null;
  /** How often the still image is refreshed at the source, if stated. */
  refreshSeconds: number | null;
  /** False when the DOT marks the camera out of service. */
  inService: boolean;
  /** Nearest timeline sample, metres along the route, metres off the route line, and ETA there. */
  sampleIndex: number;
  distM: number;
  offRouteM: number;
  etaUtcMs: number;
}

export interface RoadConditionsResult {
  /** Ordered by distance along the route. */
  events: RoadEvent[];
  sources: RoadSourceStatus[];
  /** Traffic cameras along the route, ordered by distance. Absent if no source provided any. */
  cameras?: RoadCamera[];
}

/* ---------------------------------------------------------------- live GPS */

/** A device position fix, for live tracking during the drive. */
export interface GpsFix {
  lat: number;
  lng: number;
  /** Horizontal accuracy radius in metres. */
  accuracyM: number;
  /** Direction of travel, degrees clockwise from north, when the device reports it. */
  headingDeg: number | null;
  /** Ground speed in metres per second, when the device reports it. */
  speedMps: number | null;
  /** When the fix was taken (UTC ms). */
  atMs: number;
}

export interface LiveState {
  /** 'off' until the user turns tracking on. */
  status: 'off' | 'locating' | 'tracking' | 'denied' | 'unavailable';
  fix: GpsFix | null;
  /** Metres from the fix to the nearest point of the route, and how far along the route that point is. */
  offRouteM: number | null;
  routeDistM: number | null;
  /** True when the fix is close enough to the route to count as being on it. */
  onRoute: boolean;
  /** Short message for 'denied' / 'unavailable'. */
  message: string | null;
}
