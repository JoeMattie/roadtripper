/** DOM builders for map popups and markers. Everything uses textContent: alert text comes from an external feed. */
import type { RoadCamera, RoadEvent, RouteSample, SampleWeather, StopEvent, TripTimeline, WxAlert } from '../types';
import { DEFAULT_TZ, HAZARD_LABEL, KPH_TO_MPH, compass, fmtDuration, fmtLocal, fmtMiles, fmtMph, fmtPrecip, fmtTempF } from '../lib/format';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

const DAY_MS = 24 * 3600_000;

/** "12 min", "3 h", "2 d". */
function fmtAge(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} d`;
}

/** One end of a time window. `dated` adds the calendar date; the year appears only when it would be ambiguous. */
function fmtEnd(utcMs: number, tz: string, dated: boolean, withYear: boolean, withZone: boolean): string {
  if (!dated) return fmtLocal(utcMs, tz, withZone);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz || DEFAULT_TZ,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(withYear ? { year: 'numeric' } : {}),
    hour: 'numeric',
    minute: '2-digit',
    ...(withZone ? { timeZoneName: 'short' } : {}),
  }).format(utcMs);
}

const yearIn = (utcMs: number, tz: string): number =>
  Number(new Intl.DateTimeFormat('en-US', { timeZone: tz || DEFAULT_TZ, year: 'numeric' }).format(utcMs));

/**
 * A time window in words. Short windows read "Fri 10:00 PM to Sat, 4:00 AM PST"; anything a day or longer
 * (where a bare weekday would be ambiguous) carries dates, and years when they differ from this year or
 * from each other. Returns null when neither end is known.
 */
export function fmtWindow(startUtcMs: number | null, endUtcMs: number | null, tz: string, nowMs: number = Date.now()): string | null {
  if (startUtcMs == null && endUtcMs == null) return null;
  const thisYear = yearIn(nowMs, tz);
  if (startUtcMs != null && endUtcMs != null) {
    const dated = Math.abs(endUtcMs - startUtcMs) >= DAY_MS;
    const y0 = yearIn(startUtcMs, tz);
    const y1 = yearIn(endUtcMs, tz);
    const years = dated && (y0 !== y1 || y0 !== thisYear);
    return `${fmtEnd(startUtcMs, tz, dated, years, false)} to ${fmtEnd(endUtcMs, tz, dated, years, true)}`;
  }
  const only = (startUtcMs ?? endUtcMs) as number;
  const dated = Math.abs(only - nowMs) >= DAY_MS;
  const text = fmtEnd(only, tz, dated, dated && yearIn(only, tz) !== thisYear, true);
  return startUtcMs != null ? `Since ${text}, until further notice` : `Until ${text}`;
}

function seekButton(onSeek: () => void): HTMLButtonElement {
  const btn = el('button', 'mv-pop__seek', 'Move clock here');
  btn.type = 'button';
  btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    onSeek();
  });
  return btn;
}

export function sampleTimezone(timeline: TripTimeline, sw: SampleWeather | null | undefined): string {
  return sw?.timezone || timeline.plan.origin.timezone || DEFAULT_TZ;
}

/** Popup for a route point: local ETA plus the forecast valid at that ETA. */
export function samplePopup(
  timeline: TripTimeline,
  sample: RouteSample,
  sw: SampleWeather | null,
  weatherState: 'ready' | 'pending',
  /** 'hint' = mouse hover (a click on the map seeks); a function = tapped open, show an explicit button. */
  seek: 'hint' | (() => void) | null,
): HTMLElement {
  const root = el('div', 'mv-pop');
  const level = sw?.hazard.level ?? 0;
  root.dataset.level = String(level);

  const head = el('div', 'mv-pop__head');
  head.append(el('span', 'mv-pop__kicker', 'ETA'), el('span', 'mv-pop__eta', fmtLocal(sample.etaUtcMs, sampleTimezone(timeline, sw))));
  root.append(head);

  const sub = el('div', 'mv-pop__sub');
  sub.append(el('span', undefined, `${fmtMiles(sample.distM)} in`));
  if (sw && level > 0) sub.append(el('span', 'mv-pop__chip', HAZARD_LABEL[level]));
  root.append(sub);

  const wx = sw?.wx;
  if (wx) {
    const grid = el('dl', 'mv-pop__grid');
    const row = (cls: string, label: string, value: string) => {
      const dt = el('dt', undefined, label);
      const dd = el('dd', cls, value);
      grid.append(dt, dd);
    };
    row('mv-pop__v--wind', 'Wind', wx.windKph == null ? '--' : `${fmtMph(wx.windKph)} ${compass(wx.windDirDeg)}`);
    row('mv-pop__v--gust', 'Gust', fmtMph(wx.gustKph));
    row('mv-pop__v--precip', 'Precip', fmtPrecip(wx.precipMm));
    row('mv-pop__v--temp', 'Temp', fmtTempF(wx.tempC));
    root.append(grid);
    if (sw.crosswindGustKph != null && sw.crosswindGustKph * KPH_TO_MPH >= 15) {
      root.append(el('div', 'mv-pop__note', `Crosswind gust ${fmtMph(sw.crosswindGustKph)}`));
    }
    if (sw.hazard.reasons.length) root.append(el('div', 'mv-pop__note', sw.hazard.reasons.slice(0, 2).join(' · ')));
  } else {
    root.append(
      el(
        'div',
        'mv-pop__none',
        weatherState === 'pending' ? 'Loading forecast…' : 'No forecast for this time.',
      ),
    );
  }
  if (seek === 'hint') root.append(el('div', 'mv-pop__hint', 'Click to move clock here'));
  else if (seek) root.append(seekButton(seek));
  return root;
}

export function alertPopup(alert: WxAlert, tz: string, extraCount: number, seek: (() => void) | null = null): HTMLElement {
  const root = el('div', 'mv-pop mv-pop--alert');
  root.dataset.level = alert.severity === 'Extreme' || alert.severity === 'Severe' ? '3' : alert.severity === 'Moderate' ? '2' : '1';
  const head = el('div', 'mv-pop__head');
  head.append(el('span', 'mv-pop__kicker', alert.severity === 'Unknown' ? 'Alert' : alert.severity), el('span', 'mv-pop__eta', alert.event));
  root.append(head);
  const window = fmtWindow(alert.onsetUtcMs, alert.endsUtcMs, tz) ?? 'Timing not given';
  root.append(el('div', 'mv-pop__sub', window));
  if (alert.headline) root.append(el('div', 'mv-pop__body', alert.headline));
  else if (alert.areaDesc) root.append(el('div', 'mv-pop__body', alert.areaDesc));
  root.append(
    el(
      'div',
      alert.overlapsTrip ? 'mv-pop__note mv-pop__note--hot' : 'mv-pop__note',
      alert.overlapsTrip ? 'Active when you pass.' : 'Not active when you pass.',
    ),
  );
  if (extraCount > 0) root.append(el('div', 'mv-pop__hint', `+${extraCount} more here`));
  if (seek) root.append(seekButton(seek));
  return root;
}

const ROAD_KIND_LABEL: Record<RoadEvent['kind'], string> = {
  closure: 'Road closed',
  chainControl: 'Chain control',
  laneClosure: 'Lane closure',
  incident: 'Incident',
  roadwork: 'Roadwork',
  sign: 'Message sign',
  roadWeather: 'Road weather',
  other: 'Road report',
};
const ROAD_SOURCE_LABEL: Record<RoadEvent['source'], string> = { caltrans: 'Caltrans', odot: 'ODOT TripCheck' };
const ROAD_LEVEL: Record<RoadEvent['severity'], string> = { info: '0', minor: '1', major: '2', closed: '3' };

/** Popup for a state DOT road event. The time line says plainly whether it is scheduled for your pass or just "now". */
export function roadPopup(ev: RoadEvent, tz: string, seek: 'hint' | (() => void) | null): HTMLElement {
  const root = el('div', 'mv-pop mv-pop--road');
  root.dataset.level = ROAD_LEVEL[ev.severity];
  const head = el('div', 'mv-pop__head');
  head.append(el('span', 'mv-pop__kicker', ROAD_KIND_LABEL[ev.kind]));
  root.append(head, el('div', 'mv-pop__title', ev.title));
  const where = [ev.road, ev.direction].filter(Boolean).join(' ');
  if (where) root.append(el('div', 'mv-pop__sub', where));

  const eta = fmtLocal(ev.etaUtcMs, tz);
  const span = fmtWindow(ev.startUtcMs, ev.endUtcMs, tz);
  const reported = ev.updatedUtcMs != null ? `Reported ${fmtAge(Date.now() - ev.updatedUtcMs)} ago.` : 'Reported now.';
  // Scheduled items show their window; current reports show how fresh they are. Either way, when you get there.
  const when = `${span ? `${span}.` : reported} You pass at ${eta}.`;
  root.append(el('div', ev.activeAtEta === true ? 'mv-pop__note mv-pop__note--hot' : 'mv-pop__note', when));

  const desc = ev.description.trim();
  if (desc && desc !== ev.title) root.append(el('div', 'mv-pop__body', desc.length > 180 ? `${desc.slice(0, 177).trimEnd()}…` : desc));
  root.append(el('div', 'mv-pop__hint', ROAD_SOURCE_LABEL[ev.source]));
  if (seek === 'hint') root.append(el('div', 'mv-pop__hint', 'Click to move clock here'));
  else if (seek) root.append(seekButton(seek));
  return root;
}

/** Small hover tooltip for a traffic camera. The image itself opens in the shell's viewer. */
export function cameraTooltip(cam: RoadCamera, canOpen: boolean): HTMLElement {
  const root = el('div', 'mv-pop mv-pop--cam');
  root.append(el('div', 'mv-pop__kicker', cam.inService ? 'Traffic camera' : 'Traffic camera · out of service'));
  root.append(el('div', 'mv-pop__title', cam.name));
  const where = [cam.road, cam.direction].filter(Boolean).join(' ');
  if (where && !cam.name.includes(where)) root.append(el('div', 'mv-pop__sub', where));
  if (canOpen) root.append(el('div', 'mv-pop__hint', 'Click to view'));
  return root;
}

/** First part of a geocoder label, trimmed for the map ("San Diego, California, US" -> "San Diego"). */
export const shortLabel = (label: string): string => {
  const first = label.split(',')[0].trim();
  return first.length > 22 ? `${first.slice(0, 21)}…` : first;
};

/** Map label for a stop: name plus dwell time when it is a real stop rather than a via point. */
export function stopLabel(stop: StopEvent): string {
  if (stop.overnight) {
    const n = `Night ${stop.overnight.night}`;
    return stop.label === n ? n : `${n} · ${shortLabel(stop.label)}`;
  }
  const dwell = Math.max(0, (stop.departUtcMs - stop.arriveUtcMs) / 1000);
  return dwell >= 60 ? `${shortLabel(stop.label)} · ${fmtDuration(dwell)}` : shortLabel(stop.label);
}

export function alertBadge(level: number, active: boolean, count: number, title: string): HTMLButtonElement {
  const root = el('button', 'mv-alert');
  root.type = 'button';
  root.dataset.level = String(level);
  root.dataset.active = String(active);
  root.setAttribute('aria-label', title);
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 22');
  svg.setAttribute('aria-hidden', 'true');
  const tri = document.createElementNS(ns, 'path');
  tri.setAttribute('d', 'M12 1.6 22.6 20.2H1.4Z');
  tri.setAttribute('class', 'mv-alert__tri');
  const bang = document.createElementNS(ns, 'path');
  bang.setAttribute('d', 'M12 8v6.2M12 16.6v1.2');
  bang.setAttribute('class', 'mv-alert__bang');
  svg.append(tri, bang);
  root.append(svg);
  if (count > 1) root.append(el('span', 'mv-alert__count', String(count)));
  return root;
}

export function vehicleElement(): { root: HTMLElement; rot: HTMLElement } {
  const root = el('div', 'mv-veh');
  root.dataset.phase = 'before';
  const rot = el('div', 'mv-veh__rot');
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '-14 -14 28 28');
  svg.setAttribute('class', 'mv-veh__glyph');
  svg.setAttribute('aria-hidden', 'true');
  const body = document.createElementNS(ns, 'path');
  body.setAttribute('d', 'M0-11 8 9 0 4.6-8 9Z');
  svg.append(body);
  rot.append(el('div', 'mv-veh__beam'), svg);
  // Shown only while the marker is the real GPS position.
  root.append(el('div', 'mv-veh__halo'), el('div', 'mv-veh__ring'), rot, el('div', 'mv-veh__live', 'GPS'));
  return { root, rot };
}
