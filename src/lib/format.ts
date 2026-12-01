/** Display + timezone helpers. Internals stay UTC/metric; everything user-facing goes through here. */

export const KPH_TO_MPH = 0.621371;
export const M_TO_MI = 0.000621371;

export const mph = (kph: number | null | undefined): number | null =>
  kph == null || Number.isNaN(kph) ? null : kph * KPH_TO_MPH;
export const miles = (m: number): number => m * M_TO_MI;
export const M_TO_FT = 3.28084;
export const feet = (m: number): number => m * M_TO_FT;
/** "3,120 ft" */
export const fmtFeet = (m: number | null | undefined): string =>
  m == null || Number.isNaN(m) ? '--' : `${Math.round(feet(m)).toLocaleString('en-US')} ft`;
export const degF = (c: number | null | undefined): number | null =>
  c == null || Number.isNaN(c) ? null : (c * 9) / 5 + 32;
export const inches = (mm: number | null | undefined): number | null =>
  mm == null || Number.isNaN(mm) ? null : mm / 25.4;

export const fmtMph = (kph: number | null | undefined): string => {
  const v = mph(kph);
  return v == null ? '--' : `${Math.round(v)} mph`;
};
export const fmtMiles = (m: number | null | undefined): string =>
  m == null ? '--' : `${Math.round(miles(m)).toLocaleString('en-US')} mi`;
export const fmtTempF = (c: number | null | undefined): string => {
  const v = degF(c);
  return v == null ? '--' : `${Math.round(v)}°F`;
};
export const fmtPrecip = (mm: number | null | undefined): string => {
  const v = inches(mm);
  if (v == null) return '--';
  if (v === 0) return '0 in/h';
  return v < 0.01 ? '<0.01 in/h' : `${v.toFixed(2)} in/h`;
};

export function fmtDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
export const compass = (deg: number | null | undefined): string =>
  deg == null || Number.isNaN(deg) ? '--' : COMPASS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];

export const DEFAULT_TZ = 'America/Los_Angeles';

const dtfCache = new Map<string, Intl.DateTimeFormat>();
function dtf(key: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  let f = dtfCache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', opts);
    dtfCache.set(key, f);
  }
  return f;
}

/** "Fri 10:00 PM PDT" */
export function fmtLocal(utcMs: number, tz: string | null | undefined = DEFAULT_TZ, withZone = true): string {
  const zone = tz || DEFAULT_TZ;
  return dtf(`full|${zone}|${withZone}`, {
    timeZone: zone,
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
    ...(withZone ? { timeZoneName: 'short' } : {}),
  }).format(utcMs);
}

/** "10:00 PM" */
export function fmtClock(utcMs: number, tz: string | null | undefined = DEFAULT_TZ): string {
  const zone = tz || DEFAULT_TZ;
  return dtf(`clock|${zone}`, { timeZone: zone, hour: 'numeric', minute: '2-digit' }).format(utcMs);
}

/** "Fri, Nov 13" */
export function fmtDay(utcMs: number, tz: string | null | undefined = DEFAULT_TZ): string {
  const zone = tz || DEFAULT_TZ;
  return dtf(`day|${zone}`, { timeZone: zone, weekday: 'short', month: 'short', day: 'numeric' }).format(utcMs);
}

/** "Nov 13, 4:00 PM UTC" for issue/fetch times. */
export function fmtUtc(utcMs: number): string {
  return (
    dtf('utc', { timeZone: 'UTC', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(utcMs) +
    ' UTC'
  );
}

/** Offset of `tz` from UTC at instant `utcMs`, in ms (negative west of Greenwich). */
export function tzOffsetMs(utcMs: number, tz: string): number {
  const parts = dtf(`parts|${tz}`, {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(utcMs);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** Wall-clock "YYYY-MM-DDTHH:mm" in `tz` -> UTC ms. DST-safe (two-pass). */
export function wallTimeToUtcMs(wall: string, tz: string = DEFAULT_TZ): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(wall);
  if (!m) return NaN;
  const naive = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  let guess = naive - tzOffsetMs(naive, tz);
  guess = naive - tzOffsetMs(guess, tz);
  return guess;
}

/** UTC ms -> "YYYY-MM-DDTHH:mm" wall clock in `tz` (for <input type="datetime-local">). */
export function utcMsToWallTime(utcMs: number, tz: string = DEFAULT_TZ): string {
  const d = new Date(utcMs + tzOffsetMs(utcMs, tz));
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/** Hour of day (0-23.99) in `tz`; used for day/night shading. */
export function localHour(utcMs: number, tz: string = DEFAULT_TZ): number {
  const d = new Date(utcMs + tzOffsetMs(utcMs, tz));
  return d.getUTCHours() + d.getUTCMinutes() / 60;
}

/** WMO weather code -> short label. */
export function wmoLabel(code: number | null | undefined): string {
  if (code == null) return 'No data';
  if (code === 0) return 'Clear';
  if (code <= 2) return 'Partly cloudy';
  if (code === 3) return 'Overcast';
  if (code <= 48) return 'Fog';
  if (code <= 57) return 'Drizzle';
  if (code <= 65) return 'Rain';
  if (code <= 67) return 'Freezing rain';
  if (code <= 77) return 'Snow';
  if (code <= 82) return 'Rain showers';
  if (code <= 86) return 'Snow showers';
  return 'Thunderstorm';
}

export const HAZARD_LABEL = ['Clear', 'Watch', 'Caution', 'Severe'] as const;
