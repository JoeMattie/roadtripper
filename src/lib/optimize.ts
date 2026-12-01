/**
 * "Find best departure time": score candidate departures against what the driver wants to avoid.
 * Pure and synchronous; everything it needs is already in memory.
 *
 * UNIT. Every penalty is in "caution-equivalent minutes": one minute of driving in conditions at the
 * caution level of src/lib/weather/hazards.ts (e.g. gusts of 35 mph) is 1 point. A watch-level minute
 * is 0.25, a severe minute 4, so one severe hour (240) outranks three watch-level hours (45) and even
 * three caution-level hours (180). The non-weather kinds are mapped onto the same scale (see
 * OPTIMIZE_WEIGHTS) so that selecting several kinds gives one sensible ranking; that mapping is a
 * judgment call, which is why KindScore says penalties are not strictly comparable across kinds.
 *
 * TIMING. Without driving days the timeline is built once from the current plan and shifted to each
 * candidate departure, which is exact (departure only offsets every time). With driving days (daylight
 * only, a daily limit, planned nights) where the nights fall depends on the departure, so each
 * candidate gets its own timeline. Either way the route's traffic-adjusted segment timing is that of
 * the CURRENT departure, not of each candidate.
 */
import type {
  AvoidKind,
  CandidateScore,
  ElevationProfile,
  ForecastMeta,
  GradeSegment,
  HourlySeries,
  KindScore,
  OptimizeRequest,
  OptimizeResult,
  PointForecast,
  RouteResult,
  RouteTown,
  TrafficProfile,
  TripPlan,
  TripTimeline,
  WxAt,
} from '../types';
import { DEFAULT_TZ, KPH_TO_MPH, M_TO_MI, fmtLocal } from './format';
import { isDark } from './sun';
import { buildTimeline, hasDrivingDays, timeAtDist, withDaylightOnly } from './timeline';
import { crosswindComponent, sampleHeadingDeg, wxAtTime } from './weather/evaluate';
import { HAZARD_THRESHOLDS, hazardFactors } from './weather/hazards';
import type { HazardFactor } from './weather/hazards';

export interface ScoreInput {
  /** Current plan (its departure is the "current" candidate). */
  plan: TripPlan;
  route: RouteResult;
  /** One per timeline sample, as in RouteWeather.forecasts. */
  forecasts: (PointForecast | null)[];
  meta: ForecastMeta;
  /** null = not fetched / failed. */
  elevation: ElevationProfile | null;
  /** null = not fetched / unavailable. */
  traffic: TrafficProfile | null;
  request: OptimizeRequest;
  /** Reasons for kinds the caller already knows are unavailable (e.g. elevation fetch failed). */
  unavailable?: Partial<Record<AvoidKind, string>>;
  /** Towns along the route, so nights fall in them as they do on the trip itself. */
  towns?: RouteTown[];
}

export const OPTIMIZE_WEIGHTS = {
  /** Points per minute at hazard level 0..3 (none, watch, caution, severe). */
  level: [0, 0.25, 1, 4],
  /**
   * Rain below the watch threshold (0.1 to 2.5 mm/h) still counts a little, scaled by the forecast
   * probability of precipitation when the model gives one: a 30 % chance of drizzle is 0.03 / min.
   */
  lightRain: 0.1,
  /** Fog weather code (45 / 48) with visibility missing or above the watch threshold: watch level. */
  fogCodeLevel: 1,
  /**
   * Night grades: per minute on a steep segment in the dark, (|average grade| / 5 %)^2, so 5 % counts
   * like a caution-level minute, 4 % 0.64, 6 % 1.44, 7 % about 2. Descents are multiplied by 1.5
   * (brake heat and speed control on a heavy vehicle).
   */
  gradeRefPct: 5,
  descentFactor: 1.5,
  /**
   * Traffic: half a point per minute of drive time beyond the quickest departure in the traffic
   * profile (annoying, not dangerous). Scored on predicted travel time, not the provider's "delay":
   * its free-flow baseline changes with departure (it may pick another route), so delay alone
   * understates the difference between departures.
   */
  trafficPerExtraMinute: 0.5,
} as const;

const MAX_CANDIDATES = 400;
const MIN_STEP_MIN = 5;
const WEATHER_KINDS: AvoidKind[] = ['wind', 'rain', 'ice', 'fog'];
const FOG_CODES = [45, 48];

/**
 * Candidate departures from window start to window end inclusive, `stepMinutes` apart (minimum 5).
 * A window that would give more than 400 candidates has its step widened to fit. An empty or
 * reversed window gives just the window start.
 */
export function candidateDepartures(req: OptimizeRequest): number[] {
  const start = req.windowStartUtcMs;
  const end = req.windowEndUtcMs;
  if (!Number.isFinite(start)) return [];
  if (!Number.isFinite(end) || end <= start) return [start];
  let stepMs = Math.max(MIN_STEP_MIN, Number.isFinite(req.stepMinutes) ? req.stepMinutes : 60) * 60_000;
  const span = end - start;
  if (span / stepMs + 1 > MAX_CANDIDATES) stepMs = Math.ceil(span / (MAX_CANDIDATES - 1) / 60_000) * 60_000;
  const out: number[] = [];
  for (let t = start; t <= end + 1; t += stepMs) out.push(t);
  return out;
}

/* ---------------------------------------------------------------- helpers */

const mi = (m: number) => Math.round(m * M_TO_MI);
const mph = (kph: number) => Math.round(kph * KPH_TO_MPH);
function dur(minutes: number): string {
  const m = Math.round(minutes);
  if (m < 60) return `${m} min`;
  return m % 60 === 0 ? `${m / 60} h` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

interface WxAcc {
  penalty: number;
  minutes: number;
  /** Minutes at level 3. */
  severeMinutes: number;
  worstScore: number;
  worstIndex: number;
  worstLabel: string;
  /** Kind-specific peak: gust km/h, rain mm/h, lowest visibility m. */
  peak: number | null;
}
const newAcc = (): WxAcc => ({ penalty: 0, minutes: 0, severeMinutes: 0, worstScore: 0, worstIndex: -1, worstLabel: '', peak: null });

function addTo(acc: WxAcc, weight: number, level: number, minutes: number, i: number, label: string, tiebreak: number) {
  if (weight <= 0) return;
  acc.penalty += weight * minutes;
  acc.minutes += minutes;
  if (level >= 3) acc.severeMinutes += minutes;
  const score = weight * 1e6 + tiebreak;
  if (score > acc.worstScore) {
    acc.worstScore = score;
    acc.worstIndex = i;
    acc.worstLabel = label;
  }
}

function topFactor(factors: HazardFactor[], kinds: string[]): HazardFactor | null {
  for (const f of factors) if (kinds.includes(f.kind)) return f; // factors are sorted worst first
  return null;
}

/* ------------------------------------------------------------------ engine */

/** A candidate's timing: its timeline, plus an offset to add to every time in it. */
interface Timed {
  timeline: TripTimeline;
  shift: number;
  /** Driving minutes attributed to each sample (half the drive time to each neighbour, stops excluded). */
  sampleMinutes: number[];
}

interface Prepared {
  input: ScoreInput;
  /** The current plan's timing; reused, shifted, for every candidate when the plan has no driving days. */
  base: Timed;
  /** True when each departure needs its own timeline. */
  perCandidate: boolean;
  headings: (number | null)[];
  series: (HourlySeries | null)[];
  kinds: AvoidKind[];
  weatherKinds: AvoidKind[];
  elevation: ElevationProfile | null;
  traffic: TrafficProfile | null;
  /** Quickest sampled departure in the traffic profile (earliest on a tie). */
  trafficBest: { travelTimeS: number; departureUtcMs: number } | null;
  /** Zone for clock times in detail lines. */
  tz: string;
}

function timed(timeline: TripTimeline, shift: number): Timed {
  const s = timeline.samples;
  const n = s.length;
  // Driving time between consecutive samples, with any stop inside that interval removed.
  const drive = new Array<number>(Math.max(0, n - 1)).fill(0);
  for (let i = 0; i < n - 1; i++) {
    let ms = s[i + 1].etaUtcMs - s[i].etaUtcMs;
    for (const st of timeline.stops) {
      if (st.distM >= s[i].distM && st.distM < s[i + 1].distM) ms -= st.departUtcMs - st.arriveUtcMs;
    }
    drive[i] = Math.max(0, ms) / 60_000;
  }
  const sampleMinutes = s.map((_, i) => ((i > 0 ? drive[i - 1] : 0) + (i < n - 1 ? drive[i] : 0)) / 2);
  return { timeline, shift, sampleMinutes };
}

function prepare(input: ScoreInput, kinds: AvoidKind[]): Prepared {
  const timeline = buildTimeline(input.plan, input.route, { towns: input.towns });
  const s = timeline.samples;
  let trafficBest: Prepared['trafficBest'] = null;
  for (const pt of input.traffic?.points ?? []) {
    if (!trafficBest || pt.travelTimeS < trafficBest.travelTimeS) trafficBest = { travelTimeS: pt.travelTimeS, departureUtcMs: pt.departureUtcMs };
  }
  return {
    input,
    base: timed(timeline, 0),
    perCandidate: hasDrivingDays(input.plan),
    headings: s.map((_, i) => sampleHeadingDeg(s, i)),
    series: s.map((_, i) => input.forecasts[i]?.series ?? null),
    kinds,
    weatherKinds: kinds.filter((k) => WEATHER_KINDS.includes(k)),
    elevation: input.elevation,
    traffic: input.traffic,
    trafficBest,
    tz: input.plan.origin.timezone || DEFAULT_TZ,
  };
}

function timingFor(pre: Prepared, departureUtcMs: number): Timed {
  const base = pre.base;
  if (!pre.perCandidate) return { ...base, shift: departureUtcMs - base.timeline.departUtcMs };
  if (departureUtcMs === base.timeline.departUtcMs) return base;
  return timed(buildTimeline({ ...pre.input.plan, departureUtcMs }, pre.input.route, { towns: pre.input.towns }), 0);
}

function gradeWeight(seg: GradeSegment): number {
  const W = OPTIMIZE_WEIGHTS;
  const steep = Math.abs(seg.avgGradePct) / W.gradeRefPct;
  return steep * steep * (seg.kind === 'descent' ? W.descentFactor : 1);
}

function interpTraffic(traffic: TrafficProfile, departureUtcMs: number, pick: (p: TrafficProfile['points'][number]) => number): number {
  const p = traffic.points;
  if (p.length === 0) return 0;
  if (departureUtcMs <= p[0].departureUtcMs) return pick(p[0]);
  const last = p[p.length - 1];
  if (departureUtcMs >= last.departureUtcMs) return pick(last);
  let lo = 0;
  let hi = p.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (p[mid].departureUtcMs <= departureUtcMs) lo = mid;
    else hi = mid;
  }
  const span = p[hi].departureUtcMs - p[lo].departureUtcMs;
  const f = span > 0 ? (departureUtcMs - p[lo].departureUtcMs) / span : 0;
  return pick(p[lo]) + (pick(p[hi]) - pick(p[lo])) * f;
}

/**
 * Predicted whole-trip travel time in seconds for a departure: linear in time between the departures
 * the provider was asked about (however many there are), nearest one outside their range.
 */
export function trafficTravelTimeAt(traffic: TrafficProfile, departureUtcMs: number): number {
  return interpTraffic(traffic, departureUtcMs, (p) => p.travelTimeS);
}

/** The provider's own delay figure (travel time minus ITS free-flow time for that departure), interpolated the same way. */
export function trafficDelayAt(traffic: TrafficProfile, departureUtcMs: number): number {
  return interpTraffic(traffic, departureUtcMs, (p) => p.delayS);
}

function scoreOne(pre: Prepared, departureUtcMs: number): CandidateScore {
  const W = OPTIMIZE_WEIGHTS;
  const timing = timingFor(pre, departureUtcMs);
  const { shift, timeline } = timing;
  const samples = timeline.samples;
  const nights = timeline.stops.filter((s) => s.overnight);
  /** When the vehicle actually leaves: later than the departure when it waits at the start for first light. */
  const rollsUtcMs = nights[0]?.distM === 0 ? nights[0].departUtcMs + shift : null;
  const leaveMs = rollsUtcMs ?? departureUtcMs;
  const n = samples.length;
  const byKind: Partial<Record<AvoidKind, KindScore>> = {};
  let coverage: CandidateScore['coverage'] = 'full';

  if (pre.weatherKinds.length > 0) {
    const want = (k: AvoidKind) => pre.weatherKinds.includes(k);
    const wind = newAcc();
    const rain = newAcc();
    const ice = newAcc();
    const fog = newAcc();
    let covered = 0;
    for (let i = 0; i < n; i++) {
      const ser = pre.series[i];
      const eta = samples[i].etaUtcMs + shift;
      const wx: WxAt | null = ser ? wxAtTime(ser, eta) : null;
      if (!wx) continue;
      covered++;
      const minutes = timing.sampleMinutes[i];
      const factors = hazardFactors(wx, crosswindComponent(wx.gustKph, wx.windDirDeg, pre.headings[i]));

      if (want('wind')) {
        const f = topFactor(factors, ['gust', 'crosswind', 'wind']);
        if (f) addTo(wind, W.level[f.level], f.level, minutes, i, f.reason, wx.gustKph ?? 0);
        if (wx.gustKph != null && (wind.peak == null || wx.gustKph > wind.peak)) wind.peak = wx.gustKph;
      }
      if (want('rain')) {
        const f = topFactor(factors, ['rain', 'storm']);
        const snowing = (wx.snowfallCm ?? 0) >= HAZARD_THRESHOLDS.snowCmH[0];
        const mm = wx.precipMm ?? 0;
        if (f) {
          addTo(rain, W.level[f.level], f.level, minutes, i, f.reason, mm);
        } else if (!snowing && mm >= HAZARD_THRESHOLDS.icePrecipMm) {
          const prob = wx.precipProbPct == null ? 1 : Math.min(1, Math.max(0, wx.precipProbPct / 100));
          addTo(rain, W.lightRain * prob, 0, minutes, i, 'Light rain', mm);
        }
        if (!snowing && mm > 0 && (rain.peak == null || mm > rain.peak)) rain.peak = mm;
      }
      if (want('ice')) {
        const f = topFactor(factors, ['ice', 'snow']);
        if (f) addTo(ice, W.level[f.level], f.level, minutes, i, f.reason, Math.max(0, 50 - (wx.tempC ?? 50)));
      }
      if (want('fog')) {
        const f = topFactor(factors, ['visibility']);
        const foggy = wx.weatherCode != null && FOG_CODES.includes(wx.weatherCode);
        const level = Math.max(f ? f.level : 0, foggy ? W.fogCodeLevel : 0);
        if (level > 0) addTo(fog, W.level[level], level, minutes, i, f ? f.reason : 'Fog', 1e5 - Math.min(1e5, wx.visibilityM ?? 1e5));
        if (level > 0 && wx.visibilityM != null && (fog.peak == null || wx.visibilityM < fog.peak)) fog.peak = wx.visibilityM;
      }
    }
    coverage = n > 0 && covered === n ? 'full' : covered === 0 ? 'none' : 'partial';
    const gap = coverage === 'full' ? '' : coverage === 'none' ? 'No forecast for this departure' : ` (forecast covers ${covered} of ${n} points)`;

    const finish = (kind: AvoidKind, acc: WxAcc, none: string, some: (where: string) => string) => {
      let detail: string;
      if (coverage === 'none') detail = gap;
      else if (acc.minutes <= 0) detail = none + gap;
      else detail = some(acc.worstIndex >= 0 ? ` near mi ${mi(samples[acc.worstIndex].distM)}` : '') + gap;
      const score: KindScore = { penalty: acc.penalty, minutes: Math.round(acc.minutes), detail };
      if (acc.worstIndex >= 0) {
        const w = samples[acc.worstIndex];
        score.worst = { utcMs: w.etaUtcMs + shift, distM: w.distM, label: acc.worstLabel };
      }
      byKind[kind] = score;
    };
    const sev = (acc: WxAcc) => (acc.severeMinutes >= 1 ? `, ${dur(acc.severeMinutes)} of it severe` : '');
    const gustWatch = mph(HAZARD_THRESHOLDS.gustKph[0]);
    if (want('wind')) {
      finish('wind', wind, `No gusts over ${gustWatch} mph`, (where) =>
        `${dur(wind.minutes)} of strong wind${sev(wind)}${wind.peak != null ? `, peak gust ${mph(wind.peak)} mph` : ''}${where}`,
      );
    }
    if (want('rain')) {
      finish('rain', rain, 'No rain', (where) => {
        const inh = rain.peak != null ? rain.peak / 25.4 : null;
        const peak = inh == null ? '' : `, heaviest ${inh < 0.1 ? inh.toFixed(2) : inh.toFixed(1)} in/h`;
        return `${dur(rain.minutes)} of rain${sev(rain)}${peak}${where}`;
      });
    }
    if (want('ice')) {
      finish('ice', ice, 'No snow or ice', (where) => `${dur(ice.minutes)} of snow or ice risk${sev(ice)}; worst: ${ice.worstLabel}${where}`);
    }
    if (want('fog')) {
      finish('fog', fog, 'No fog', (where) => {
        const m = fog.peak != null ? fog.peak / 1609.344 : null;
        const low = m == null ? '' : `, visibility down to ${m < 0.1 ? 'under 0.1' : m.toFixed(1)} mi`;
        return `${dur(fog.minutes)} of fog${sev(fog)}${low}${where}`;
      });
    }
  }

  if (pre.kinds.includes('nightGrades') && pre.elevation) {
    let penalty = 0;
    let minutes = 0;
    let dark = 0;
    let worst: { w: number; seg: GradeSegment; t: number } | null = null;
    const segs = pre.elevation.segments;
    for (const seg of segs) {
      const t0 = timeAtDist(timeline, seg.startDistM) + shift;
      const t1 = timeAtDist(timeline, seg.endDistM) + shift;
      // Dark fraction from the two ends: a grade entered at dusk counts for half its time.
      const frac = ((isDark(t0, seg.lat, seg.lng) ? 1 : 0) + (isDark(t1, seg.lat, seg.lng) ? 1 : 0)) / 2;
      if (frac === 0) continue;
      const min = (Math.max(0, t1 - t0) / 60_000) * frac;
      const w = gradeWeight(seg);
      dark++;
      minutes += min;
      penalty += min * w;
      if (!worst || w > worst.w) worst = { w, seg, t: (t0 + t1) / 2 };
    }
    let detail: string;
    if (segs.length === 0) detail = 'No sustained steep grades on this route';
    else if (!worst) detail = `All ${segs.length} steep grades in daylight`;
    else {
      const g = Math.abs(worst.seg.avgGradePct).toFixed(0);
      detail = `${dur(minutes)} on ${dark} of ${segs.length} steep grades after dark; steepest ${g}% ${worst.seg.kind} near mi ${mi(worst.seg.startDistM)}`;
    }
    const score: KindScore = { penalty, minutes: Math.round(minutes), detail };
    if (worst) {
      const g = Math.abs(worst.seg.avgGradePct).toFixed(0);
      score.worst = { utcMs: worst.t, distM: (worst.seg.startDistM + worst.seg.endDistM) / 2, label: `${g}% ${worst.seg.kind} in the dark` };
    }
    byKind.nightGrades = score;
  }

  if (pre.kinds.includes('traffic') && pre.traffic && pre.trafficBest) {
    const best = pre.trafficBest;
    const extraMin = Math.max(0, trafficTravelTimeAt(pre.traffic, leaveMs) - best.travelTimeS) / 60;
    const delayMin = trafficDelayAt(pre.traffic, leaveMs) / 60;
    const p = pre.traffic.points;
    const outside = leaveMs < p[0].departureUtcMs || leaveMs > p[p.length - 1].departureUtcMs;
    const quickest = fmtLocal(best.departureUtcMs, pre.tz, false);
    const provider = delayMin >= 0.5 ? `; provider's delay estimate ${dur(delayMin)}` : '';
    byKind.traffic = {
      penalty: extraMin * OPTIMIZE_WEIGHTS.trafficPerExtraMinute,
      minutes: Math.round(extraMin),
      detail:
        (extraMin < 0.5
          ? p.length > 1
            ? `As quick as the quickest departure checked (${quickest})`
            : 'Only one departure time was checked for traffic'
          : `About ${dur(extraMin)} longer drive than the quickest departure (${quickest})`) +
        provider +
        (outside ? ' (nearest departure checked)' : ''),
    };
  }

  let total = 0;
  for (const k of pre.kinds) total += byKind[k]?.penalty ?? 0;
  const score: CandidateScore = { departureUtcMs, arriveUtcMs: timeline.arriveUtcMs + shift, total, byKind, coverage };
  if (nights.length > 0) score.nights = nights.length;
  if (rollsUtcMs != null) score.rollsUtcMs = rollsUtcMs;
  return score;
}

const COVERAGE_RANK = { full: 0, partial: 1, none: 2 } as const;
/** Time spent at the start waiting for first light. Departures that wait the same trip out rank after the one that doesn't. */
const waitMs = (c: CandidateScore) => (c.rollsUtcMs == null ? 0 : c.rollsUtcMs - c.departureUtcMs);

/**
 * Score every candidate departure in the request window, and the plan's own departure.
 *
 * - `request.daylightOnly`, when set, overrides the plan's daylight-only setting for every candidate
 *   and for the current departure.
 * - Kinds that cannot be scored (no forecast loaded, no elevation, no traffic profile, or listed in
 *   `input.unavailable`) are reported in `unavailable` and left out of every candidate's `byKind` and
 *   `total`, so totals stay comparable across candidates.
 * - `coverage` describes the forecast only, and only when a weather kind is being scored: 'full'
 *   means every route sample has a forecast at its arrival time. Samples without a forecast add
 *   nothing to the penalty, which is why partial candidates are never ranked ahead of full ones:
 *   `ranked` orders by coverage (full, partial, none), then total penalty (to 0.1), then the shortest
 *   wait for first light, then closeness to the current departure, then the earlier departure.
 */
export function scoreDepartures(given: ScoreInput): OptimizeResult {
  const request = given.request;
  // The search can switch daylight-only driving on or off; the current departure is scored the same way.
  const input = request.daylightOnly == null ? given : { ...given, plan: withDaylightOnly(given.plan, request.daylightOnly) };
  const unavailable: Partial<Record<AvoidKind, string>> = {};
  const requested = [...new Set(request.avoid)];
  const hasForecast = input.forecasts.some((f) => f != null);
  const kinds: AvoidKind[] = [];
  for (const k of requested) {
    const given = input.unavailable?.[k];
    if (given) unavailable[k] = given;
    else if (WEATHER_KINDS.includes(k) && !hasForecast) unavailable[k] = 'No forecast loaded.';
    else if (k === 'nightGrades' && !input.elevation) unavailable[k] = 'No elevation data.';
    else if (k === 'traffic' && (!input.traffic || input.traffic.status === 'unavailable' || input.traffic.points.length === 0)) {
      unavailable[k] = input.traffic?.note || 'No traffic prediction.';
    } else kinds.push(k);
  }

  const pre = prepare(input, kinds);
  const candidates = candidateDepartures(request).map((t) => scoreOne(pre, t));
  const current = scoreOne(pre, input.plan.departureUtcMs);
  const now = input.plan.departureUtcMs;
  const ranked = candidates
    .map((_, i) => i)
    .sort((a, b) => {
      const A = candidates[a];
      const B = candidates[b];
      return (
        COVERAGE_RANK[A.coverage] - COVERAGE_RANK[B.coverage] ||
        Math.round(A.total * 10) - Math.round(B.total * 10) ||
        waitMs(A) - waitMs(B) ||
        Math.abs(A.departureUtcMs - now) - Math.abs(B.departureUtcMs - now) ||
        A.departureUtcMs - B.departureUtcMs
      );
    });

  const notes: string[] = ['Score: minutes of rough conditions, weighted by severity. Lower is better.'];
  if (kinds.includes('traffic') && input.traffic?.status === 'partial') {
    const n = input.traffic.points.length;
    notes.push(`Traffic checked at ${n} departure ${n === 1 ? 'time' : 'times'}; some could not be checked.`);
  }

  return { request, candidates, ranked, current, unavailable, notes, computedAtMs: Date.now() };
}
