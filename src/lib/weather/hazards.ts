/**
 * Hazard rules for a high-profile vehicle (RV / trailer). Pure.
 * Planning aid only: not a substitute for Caltrans / TripCheck restrictions or NWS warnings.
 */
import type { Hazard, HazardLevel, HazardSegment, RouteWeather, SampleWeather, WxAt } from '../../types';
import { KPH_TO_MPH } from '../format';

/**
 * Thresholds as [watch, caution, severe], metric. A value at or beyond a threshold reaches that level
 * (for visibility and temperature, at or below).
 *
 * Tuned for a high-profile RV, deliberately more conservative than for a car:
 * - gustKph: 40 / 56 / 72 km/h = 25 / 35 / 45 mph. NWS Wind Advisory gust criterion in most
 *   offices is around 45 mph; many RV makers and Caltrans high-profile advisories say stop near there.
 * - crosswindGustKph: the gust component perpendicular to travel, 32 / 48 / 64 km/h = 20 / 30 / 40 mph.
 *   Lower than the raw gust numbers because a pure beam gust is what actually pushes the vehicle.
 * - windKph: sustained 10 m wind, 32 / 48 / 64 km/h = 20 / 30 / 40 mph.
 * - rainMmH: liquid precipitation in the hour, 2.5 / 7.6 / 15 mm (0.1 / 0.3 / 0.6 in): moderate, heavy, very heavy.
 * - snowCmH: snowfall in the hour, 0.1 / 1 / 3 cm. Any snow is at least a watch.
 * - visibilityM: 1600 / 800 / 400 m (1, 1/2, 1/4 mile). Model visibility is a rough diagnostic.
 * - Icing: precipitation >= icePrecipMm with temperature <= iceWatchTempC is a watch (bridges freeze
 *   first), <= iceTempC a caution. Freezing rain / drizzle weather codes are severe.
 * - Thunderstorm weather codes are a caution.
 */
export const HAZARD_THRESHOLDS = {
  gustKph: [40, 56, 72],
  crosswindGustKph: [32, 48, 64],
  windKph: [32, 48, 64],
  rainMmH: [2.5, 7.6, 15],
  snowCmH: [0.1, 1, 3],
  visibilityM: [1600, 800, 400],
  icePrecipMm: 0.1,
  iceWatchTempC: 2,
  iceTempC: 0,
  /** WMO codes: freezing drizzle 56/57, freezing rain 66/67. */
  freezingRainCodes: [56, 57, 66, 67],
  /** WMO codes: thunderstorm 95, with hail 96/99. */
  thunderstormCodes: [95, 96, 99],
} as const;

export type HazardKind = 'gust' | 'crosswind' | 'wind' | 'ice' | 'snow' | 'rain' | 'visibility' | 'storm';

export interface HazardFactor {
  kind: HazardKind;
  level: HazardLevel;
  /** The triggering value in metric units (km/h, mm, cm, m, deg C); null for code-only factors. */
  value: number | null;
  reason: string;
}

/** Tie-break order when several factors share the top level: wind first, since that is the RV concern. */
const KIND_ORDER: HazardKind[] = ['gust', 'crosswind', 'wind', 'ice', 'snow', 'rain', 'visibility', 'storm'];

function levelAbove(v: number | null, th: readonly number[]): HazardLevel {
  if (v == null || Number.isNaN(v)) return 0;
  return v >= th[2] ? 3 : v >= th[1] ? 2 : v >= th[0] ? 1 : 0;
}
function levelBelow(v: number | null, th: readonly number[]): HazardLevel {
  if (v == null || Number.isNaN(v)) return 0;
  return v <= th[2] ? 3 : v <= th[1] ? 2 : v <= th[0] ? 1 : 0;
}

const mphText = (kph: number) => `${Math.round(kph * KPH_TO_MPH)} mph`;
const inchText = (mm: number) => {
  const v = mm / 25.4;
  return v < 0.1 ? v.toFixed(2) : v.toFixed(1);
};
const milesText = (m: number) => {
  const mi = m / 1609.344;
  return mi < 0.1 ? '<0.1 mi' : `${mi.toFixed(1)} mi`;
};

/** Every threshold that fired, worst first. Empty when nothing is hazardous or wx is null. */
export function hazardFactors(wx: WxAt | null, crosswindGustKph: number | null): HazardFactor[] {
  if (!wx) return [];
  const T = HAZARD_THRESHOLDS;
  const out: HazardFactor[] = [];
  const add = (kind: HazardKind, level: HazardLevel, value: number | null, reason: string) => {
    if (level > 0) out.push({ kind, level, value, reason });
  };

  if (wx.gustKph != null) add('gust', levelAbove(wx.gustKph, T.gustKph), wx.gustKph, `Gusts ${mphText(wx.gustKph)}`);
  if (crosswindGustKph != null) {
    add(
      'crosswind',
      levelAbove(crosswindGustKph, T.crosswindGustKph),
      crosswindGustKph,
      `Crosswind gusts ${mphText(crosswindGustKph)}`,
    );
  }
  if (wx.windKph != null) add('wind', levelAbove(wx.windKph, T.windKph), wx.windKph, `Sustained wind ${mphText(wx.windKph)}`);

  const code = wx.weatherCode;
  const precip = wx.precipMm ?? 0;
  const snow = wx.snowfallCm ?? 0;
  const wet = precip >= T.icePrecipMm || snow >= T.snowCmH[0];
  if (code != null && (T.freezingRainCodes as readonly number[]).includes(code)) {
    add('ice', 3, wx.tempC, 'Freezing rain');
  } else if (wet && wx.tempC != null) {
    const f = Math.round((wx.tempC * 9) / 5 + 32);
    if (wx.tempC <= T.iceTempC) add('ice', 2, wx.tempC, `Precipitation at ${f}°F`);
    else if (wx.tempC <= T.iceWatchTempC) add('ice', 1, wx.tempC, `Precipitation near freezing (${f}°F)`);
  }

  if (wx.snowfallCm != null) {
    add('snow', levelAbove(wx.snowfallCm, T.snowCmH), wx.snowfallCm, `Snow ${inchText(wx.snowfallCm * 10)} in/h`);
  }
  // Rain rule applies to liquid only: when snow is falling the snow rule already covers it.
  if (wx.precipMm != null && snow < T.snowCmH[0]) {
    add('rain', levelAbove(wx.precipMm, T.rainMmH), wx.precipMm, `Rain ${inchText(wx.precipMm)} in/h`);
  }
  if (wx.visibilityM != null) {
    add('visibility', levelBelow(wx.visibilityM, T.visibilityM), wx.visibilityM, `Visibility ${milesText(wx.visibilityM)}`);
  }
  if (code != null && (T.thunderstormCodes as readonly number[]).includes(code)) add('storm', 2, null, 'Thunderstorms');

  out.sort((a, b) => b.level - a.level || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  return out;
}

/** Overall hazard: the worst factor's level, with every reason listed worst first. Level 0 for null wx. */
export function assessHazard(wx: WxAt | null, crosswindGustKph: number | null): Hazard {
  const factors = hazardFactors(wx, crosswindGustKph);
  return { level: factors.length ? factors[0].level : 0, reasons: factors.map((f) => f.reason) };
}

function segmentLabel(kind: HazardKind, peak: { gust: number | null; cross: number | null; wind: number | null; precip: number | null; snow: number | null; vis: number | null }): string {
  switch (kind) {
    case 'gust':
      return peak.gust != null ? `Gusts to ${mphText(peak.gust)}` : 'Strong gusts';
    case 'crosswind':
      return peak.cross != null ? `Crosswind gusts to ${mphText(peak.cross)}` : 'Strong crosswind';
    case 'wind':
      return peak.wind != null ? `Winds to ${mphText(peak.wind)}` : 'Strong wind';
    case 'ice':
      return 'Icing risk';
    case 'snow':
      return peak.snow != null ? `Snow to ${inchText(peak.snow * 10)} in/h` : 'Snow';
    case 'rain':
      return peak.precip != null ? `Rain to ${inchText(peak.precip)} in/h` : 'Heavy rain';
    case 'visibility':
      return peak.vis != null ? `Visibility down to ${milesText(peak.vis)}` : 'Low visibility';
    case 'storm':
      return 'Thunderstorms';
  }
}

const maxNullable = (a: number | null, b: number | null): number | null =>
  b == null || Number.isNaN(b) ? a : a == null ? b : Math.max(a, b);

function buildSegment(samples: SampleWeather[], startIndex: number, endIndex: number): HazardSegment {
  let level: HazardLevel = 0;
  let peakIndex = startIndex;
  let peakScore = -1;
  let gust: number | null = null;
  let wind: number | null = null;
  let precip: number | null = null;
  let cross: number | null = null;
  let snow: number | null = null;
  let vis: number | null = null;
  const worst = new Map<HazardKind, HazardFactor>();

  for (let i = startIndex; i <= endIndex; i++) {
    const s = samples[i];
    if (s.wx) {
      gust = maxNullable(gust, s.wx.gustKph);
      wind = maxNullable(wind, s.wx.windKph);
      precip = maxNullable(precip, s.wx.precipMm);
      snow = maxNullable(snow, s.wx.snowfallCm);
      if (s.wx.visibilityM != null) vis = vis == null ? s.wx.visibilityM : Math.min(vis, s.wx.visibilityM);
    }
    cross = maxNullable(cross, s.crosswindGustKph);
    if (s.hazard.level > level) level = s.hazard.level;
    // Worst point: highest level, then strongest gust.
    const score = s.hazard.level * 1000 + (s.wx?.gustKph ?? 0);
    if (s.hazard.level > 0 && score > peakScore) {
      peakScore = score;
      peakIndex = i;
    }
    for (const f of hazardFactors(s.wx, s.crosswindGustKph)) {
      const cur = worst.get(f.kind);
      const better =
        !cur ||
        f.level > cur.level ||
        (f.level === cur.level &&
          f.value != null &&
          cur.value != null &&
          (f.kind === 'visibility' || f.kind === 'ice' ? f.value < cur.value : f.value > cur.value));
      if (better) worst.set(f.kind, f);
    }
  }

  const factors = [...worst.values()].sort(
    (a, b) => b.level - a.level || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind),
  );
  const first = samples[startIndex].sample;
  const last = samples[endIndex].sample;
  return {
    id: `hz-${startIndex}-${endIndex}`,
    startIndex,
    endIndex,
    level,
    startUtcMs: first.etaUtcMs,
    endUtcMs: last.etaUtcMs,
    startDistM: first.distM,
    endDistM: last.distM,
    peakGustKph: gust,
    peakWindKph: wind,
    peakPrecipMm: precip,
    label: factors.length ? segmentLabel(factors[0].kind, { gust, cross, wind, precip, snow, vis }) : 'Hazard',
    reasons: factors.map((f) => f.reason),
    peakIndex,
  };
}

/**
 * Runs of consecutive samples with hazard level >= 1. A single clear (or no-data) sample between two
 * hazardous ones does not split a run; two or more do. Segments start and end on hazardous samples.
 * `level` is the worst level in the run, `label` names the worst factor with the run's peak value,
 * `reasons` gives each factor's worst reading.
 */
export function findHazardSegments(rw: RouteWeather): HazardSegment[] {
  const s = rw.samples;
  const out: HazardSegment[] = [];
  let start = -1;
  let lastHaz = -1;
  for (let i = 0; i < s.length; i++) {
    if (s[i].hazard.level >= 1) {
      if (start < 0) start = i;
      lastHaz = i;
    } else if (start >= 0 && i - lastHaz >= 2) {
      out.push(buildSegment(s, start, lastHaz));
      start = -1;
    }
  }
  if (start >= 0) out.push(buildSegment(s, start, lastHaz));
  return out;
}
