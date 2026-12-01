import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent, ReactNode } from 'react';
import type { ElevationProfile, GradeSegment, HazardSegment, RoadEvent, RouteDirection, RouteWeather, SampleWeather, TripTimeline, WxAlert } from '../types';
import { timeAtDist } from '../lib/timeline';
import {
  DEFAULT_TZ,
  HAZARD_LABEL,
  compass,
  degF,
  feet,
  fmtClock,
  fmtFeet,
  fmtLocal,
  fmtMph,
  fmtPrecip,
  fmtTempF,
  inches,
  localHour,
  miles,
  mph,
  wmoLabel,
} from '../lib/format';
import { fmtWindow, loadingText, stopPhrase, sunAltitudeDeg, tripScale, tzAtSample, zoneAbbr } from './ui';
import Busy from './Busy';
import './panels.css';
import './dock.css';

/** Plot gutters. PlaybackBar's scrubber uses the same numbers (see dock.css) so thumb and playhead line up. */
const TOOLTIP_W = 292;
/** Below this chart width (phones) the gutter shrinks and the tooltip becomes a fixed readout above the chart. */
const COMPACT_W = 480;
const gutters = (w: number) => (w < COMPACT_W ? { GL: 46, GR: 6 } : { GL: 64, GR: 12 });

type Num = number | null;

interface Run {
  a: number;
  b: number;
}

function runs(n: number, pred: (i: number) => boolean): Run[] {
  const out: Run[] = [];
  let a = -1;
  for (let i = 0; i < n; i++) {
    if (pred(i)) {
      if (a < 0) a = i;
    } else if (a >= 0) {
      out.push({ a, b: i - 1 });
      a = -1;
    }
  }
  if (a >= 0) out.push({ a, b: n - 1 });
  return out;
}

/** Polyline path that breaks at nulls (never bridges missing data) and before samples in `breaks` (after a night). */
function linePath(xs: number[], vs: Num[], y: (v: number) => number, breaks?: Set<number>): string {
  let d = '';
  let pen = false;
  for (let i = 0; i < vs.length; i++) {
    const v = vs[i];
    if (breaks?.has(i)) pen = false;
    if (v == null) {
      pen = false;
      continue;
    }
    d += `${pen ? 'L' : 'M'}${xs[i].toFixed(1)},${y(v).toFixed(1)}`;
    pen = true;
  }
  return d;
}

function areaPath(xs: number[], vs: Num[], y: (v: number) => number, y0: number, breaks?: Set<number>): string {
  let d = '';
  const pieces: Run[] = [];
  for (const r of runs(vs.length, (i) => vs[i] != null)) {
    let a = r.a;
    for (let i = r.a + 1; i <= r.b; i++) {
      if (!breaks?.has(i)) continue;
      pieces.push({ a, b: i - 1 });
      a = i;
    }
    pieces.push({ a, b: r.b });
  }
  for (const r of pieces) {
    d += `M${xs[r.a].toFixed(1)},${y0}`;
    for (let i = r.a; i <= r.b; i++) d += `L${xs[i].toFixed(1)},${y(vs[i] as number).toFixed(1)}`;
    d += `L${xs[r.b].toFixed(1)},${y0}Z`;
  }
  return d;
}

function nearestIndex(ts: number[], t: number): number {
  let lo = 0;
  let hi = ts.length - 1;
  if (hi < 0) return -1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (ts[mid] <= t) lo = mid;
    else hi = mid;
  }
  return Math.abs(ts[lo] - t) <= Math.abs(ts[hi] - t) ? lo : hi;
}

const alertColor = (a: WxAlert) =>
  a.severity === 'Extreme' || a.severity === 'Severe'
    ? 'var(--hz-3)'
    : a.severity === 'Moderate'
      ? 'var(--hz-2)'
      : 'var(--hz-1)';

function useSize<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setSize((s) => (s.w === Math.round(width) && s.h === Math.round(height) ? s : { w: Math.round(width), h: Math.round(height) }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size] as const;
}

export default function RouteTimeline(props: {
  timeline: TripTimeline | null;
  routeWeather: RouteWeather | null;
  hazardSegments: HazardSegment[];
  alerts: WxAlert[];
  simTimeMs: number;
  onSeek: (tMs: number) => void;
  /** State DOT events. Closures, chain controls, and anything in effect at your ETA get a mark on the hazard strip. */
  roadEvents?: RoadEvent[];
  /** True while the route forecast is on its way: lanes show a skeleton instead of the "no forecast" hatch. */
  loading?: boolean;
  sourceLabel?: string;
  /** Coarse directions. Where the highway changes gets a tick and the road name, when the chart is tall enough. */
  directions?: RouteDirection[];
  /** Ground elevation along the route, drawn in the bottom lane with its steep grades marked. */
  elevation?: ElevationProfile | null;
}) {
  const { timeline, routeWeather, hazardSegments, alerts, simTimeMs, onSeek, roadEvents, loading = false, sourceLabel, directions, elevation } = props;
  /** Nothing to draw yet, and it is coming. */
  const pending = loading && !routeWeather;
  const [ref, { w: W, h: H }] = useSize<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const dragging = useRef(false);
  const touch = useRef<{ x: number; active: boolean } | null>(null);
  const [coarse] = useState(() => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches);

  const model = useMemo(() => {
    if (!timeline || timeline.samples.length < 2 || W < 160 || H < 90) return null;
    const { GL, GR } = gutters(W);
    const compact = W < COMPACT_W;
    const { samples, departUtcMs: depart, arriveUtcMs: arrive } = timeline;
    const n = samples.length;
    const scale = tripScale(timeline);
    const span = scale.shownMs;
    const PW = W - GL - GR;
    const x = (t: number) => GL + scale.frac(t) * PW;
    const ts = samples.map((s) => s.etaUtcMs);
    const xs = ts.map(x);
    const sw: (SampleWeather | null)[] = samples.map((_, i) => routeWeather?.samples[i] ?? null);
    const tzs = samples.map((_, i) => tzAtSample(i, routeWeather, timeline));
    // The night (if any) between sample i - 1 and sample i: lines break there and neither sample's span crosses it.
    const nightBefore = samples.map((_, i) =>
      i === 0 ? undefined : scale.nights.find((nt) => nt.arriveUtcMs >= ts[i - 1] && nt.departUtcMs <= ts[i]),
    );
    const breaks = new Set(nightBefore.flatMap((nt, i) => (nt ? [i] : [])));
    // Each sample owns the time from the midpoint before it to the midpoint after it, stopping at a night.
    const edge = (i: number) => {
      if (i <= 0) return x(depart);
      if (i >= n) return x(arrive);
      const nt = nightBefore[i];
      return nt ? x(nt.departUtcMs) : (xs[i - 1] + xs[i]) / 2;
    };
    const end = (i: number) => {
      if (i >= n - 1) return x(arrive);
      const nt = nightBefore[i + 1];
      return nt ? x(nt.arriveUtcMs) : (xs[i] + xs[i + 1]) / 2;
    };

    // Vertical layout
    const axisY = 11;
    const sunY = 16;
    const hzY = 21;
    const hzH = 9;
    const alY = hzY + hzH + 2;
    // Highway changes: one extra 12px row of road names, only where there is room for it.
    const roadLabels: { x: number; road: string }[] = [];
    if (directions && H >= 150) {
      let lastRoad = '';
      for (const d of directions) {
        if (!d.road || d.road === lastRoad || d.kind === 'arrive') continue;
        const dx = x(timeAtDist(timeline, d.distM));
        const prev = roadLabels[roadLabels.length - 1];
        if (prev && dx - prev.x < 46) continue; // would collide with the previous label
        if (dx > W - GR - 30) continue;
        roadLabels.push({ x: dx, road: d.road });
        lastRoad = d.road;
      }
    }
    const roadRowH = roadLabels.length > 0 ? 12 : 0;
    const roadY = alY + 5;
    const top = alY + 5 + roadRowH;
    const bottom = H - 1;
    const gap = 5;
    const avail = bottom - top - gap * 3;
    const windH = Math.round(avail * 0.38);
    const precipH = Math.round(avail * 0.22);
    const tempH = Math.round(avail * 0.18);
    const elevH = avail - windH - precipH - tempH;
    const arrowH = 11;
    const lanes = {
      wind: { y: top, h: windH },
      precip: { y: top + windH + gap, h: precipH },
      temp: { y: top + windH + gap + precipH + gap, h: tempH },
      elev: { y: top + windH + gap + precipH + gap + tempH + gap, h: elevH },
    };

    // Series in display units
    const gust = sw.map((s) => mph(s?.wx?.gustKph));
    const wind = sw.map((s) => mph(s?.wx?.windKph));
    const precip = sw.map((s) => inches(s?.wx?.precipMm));
    const prob = sw.map((s) => s?.wx?.precipProbPct ?? null);
    const temp = sw.map((s) => degF(s?.wx?.tempC));
    const maxOf = (vs: Num[]) => vs.reduce<number>((m, v) => (v != null && v > m ? v : m), -Infinity);
    const minOf = (vs: Num[]) => vs.reduce<number>((m, v) => (v != null && v < m ? v : m), Infinity);

    const windMax = Math.max(30, Math.ceil(Math.max(maxOf(gust), maxOf(wind)) / 10) * 10);
    const windPlotH = windH - arrowH;
    const yWind = (v: number) => lanes.wind.y + windPlotH - (Math.min(v, windMax) / windMax) * (windPlotH - 3);

    const precipMax = Math.max(0.1, Math.ceil(maxOf(precip) / 0.05) * 0.05);
    const yPrecip = (v: number) => lanes.precip.y + precipH - (Math.min(v, precipMax) / precipMax) * (precipH - 3);
    const yProb = (v: number) => lanes.precip.y + precipH - (v / 100) * (precipH - 3);

    let tMin = minOf(temp);
    let tMax = maxOf(temp);
    const hasTemp = Number.isFinite(tMin);
    if (!hasTemp) {
      tMin = 30;
      tMax = 70;
    }
    tMin = Math.floor(tMin - 2);
    tMax = Math.ceil(tMax + 2);
    if (tMax - tMin < 10) {
      const mid = (tMax + tMin) / 2;
      tMin = Math.floor(mid - 5);
      tMax = Math.ceil(mid + 5);
    }
    const yTemp = (v: number) => lanes.temp.y + tempH - 2 - ((v - tMin) / (tMax - tMin)) * (tempH - 5);

    // Time axis: whole local hours, in the zone the vehicle is in at that moment.
    const pxPerHour = PW / (span / 3600_000);
    const stepH = [1, 2, 3, 6, 12].find((s) => s * pxPerHour >= 58) ?? 24;
    const ticks: { x: number; label: string; midnight: boolean }[] = [];
    let prevAbbr = '';
    const HALF = 1800_000;
    for (let t = Math.ceil(depart / HALF) * HALF; t <= arrive; t += HALF) {
      const inNight = scale.nights.find((nt) => t > nt.arriveUtcMs && t < nt.departUtcMs);
      if (inNight) {
        // The night is squeezed to a sliver: no hour ticks in it, and the morning gets the day's name.
        const morning = inNight.departUtcMs;
        const mtz = tzs[nearestIndex(ts, morning)] || DEFAULT_TZ;
        const last = ticks[ticks.length - 1];
        if (!last || last.x < x(morning) - 1) {
          if (last && x(morning) - last.x < 46) ticks.pop();
          ticks.push({ x: x(morning), label: fmtLocal(morning, mtz, false).split(' ')[0], midnight: true });
          prevAbbr = zoneAbbr(morning, mtz);
        }
        t = Math.floor(inNight.departUtcMs / HALF) * HALF;
        continue;
      }
      const tz = tzs[nearestIndex(ts, t)] || DEFAULT_TZ;
      const lh = localHour(t, tz);
      if (Math.abs(lh - Math.round(lh)) > 0.01) continue;
      const hour = Math.round(lh) % 24;
      const midnight = hour === 0;
      if (!midnight && hour % stepH !== 0) continue;
      const abbr = zoneAbbr(t, tz);
      let label = midnight ? fmtLocal(t, tz, false).split(' ')[0] : fmtClock(t, tz).replace(':00', '');
      if (abbr !== prevAbbr) label += ` ${abbr}`;
      prevAbbr = abbr;
      const tx = x(t);
      const last = ticks[ticks.length - 1];
      if (last && tx - last.x < 46) {
        if (!midnight) continue;
        if (!last.midnight) ticks.pop();
      }
      ticks.push({ x: tx, label, midnight });
    }

    // Elevation: the 500 m profile placed at the time each point is passed, broken at nights like the rest.
    let elevLine = '';
    let elevArea = '';
    let elevSteep: { d: string; seg: GradeSegment }[] = [];
    let eMin = 0;
    let eMax = 0;
    let yElev = (_v: number) => lanes.elev.y + elevH;
    if (elevation && elevation.distM.length > 1) {
      const fts = elevation.elevM.map(feet);
      eMin = Math.floor(Math.min(...fts) / 100) * 100;
      eMax = Math.max(eMin + 500, Math.ceil(Math.max(...fts) / 100) * 100);
      const base = lanes.elev.y + elevH;
      yElev = (v: number) => base - ((v - eMin) / (eMax - eMin)) * (elevH - 3);
      const ex = elevation.distM.map((d) => x(timeAtDist(timeline, d)));
      const et = elevation.distM.map((d) => timeAtDist(timeline, d));
      const cut = new Set<number>();
      for (let k = 1; k < et.length; k++) {
        if (scale.nights.some((nt) => nt.arriveUtcMs >= et[k - 1] && nt.departUtcMs <= et[k] && et[k] > et[k - 1])) cut.add(k);
      }
      elevLine = linePath(ex, fts, yElev, cut);
      elevArea = areaPath(ex, fts, yElev, base, cut);
      elevSteep = elevation.segments.map((seg) => {
        let d = '';
        let pen = false;
        for (let k = 0; k < ex.length; k++) {
          const dm = elevation.distM[k];
          if (dm < seg.startDistM || dm > seg.endDistM) {
            pen = false;
            continue;
          }
          if (cut.has(k)) pen = false;
          d += `${pen ? 'L' : 'M'}${ex[k].toFixed(1)},${yElev(fts[k]).toFixed(1)}`;
          pen = true;
        }
        return { d, seg };
      });
    }

    /** Elevation (m) and the steep grade, if any, at a distance along the route. */
    const elevAt = (d: number): { m: number; seg: GradeSegment | null } | null => {
      if (!elevation || elevation.distM.length < 2) return null;
      const { distM: ed, elevM: ev } = elevation;
      const k = Math.min(ed.length - 2, Math.max(0, Math.floor(d / elevation.spacingM)));
      const f = Math.min(1, Math.max(0, (d - ed[k]) / Math.max(1, ed[k + 1] - ed[k])));
      const seg = elevation.segments.find((g) => d >= g.startDistM && d <= g.endDistM) ?? null;
      return { m: ev[k] + (ev[k + 1] - ev[k]) * f, seg };
    };

    const night = runs(n, (i) => sunAltitudeDeg(ts[i], samples[i].lat, samples[i].lng) < -0.83);
    const gaps = routeWeather ? runs(n, (i) => !sw[i]?.wx) : [{ a: 0, b: n - 1 }];

    const arrows: { x: number; dir: number }[] = [];
    for (let px = GL + 13; px < W - GR - 6; px += 26) {
      const i = nearestIndex(ts, scale.time((px - GL) / PW));
      const dir = sw[i]?.wx?.windDirDeg;
      if (dir != null && Math.abs(xs[i] - px) < 26) arrows.push({ x: px, dir });
    }

    const alertSpans: { alert: WxAlert; x0: number; x1: number }[] = [];
    for (const al of alerts) {
      if (!al.overlapsTrip) continue;
      const inWindow = new Set(
        al.sampleIndices.filter(
          (i) =>
            i >= 0 &&
            i < n &&
            (al.onsetUtcMs == null || ts[i] >= al.onsetUtcMs) &&
            (al.endsUtcMs == null || ts[i] <= al.endsUtcMs),
        ),
      );
      for (const r of runs(n, (i) => inWindow.has(i))) alertSpans.push({ alert: al, x0: edge(r.a), x1: end(r.b) });
    }

    return {
      GL, GR, compact, n, depart, arrive, span, PW, x, ts, xs, sw, tzs, edge, end, breaks, scale,
      axisY, sunY, hzY, hzH, alY, top, bottom, lanes, windPlotH, arrowH,
      gust, wind, precip, prob, temp, hasTemp,
      windMax, precipMax, tMin, tMax, yWind, yPrecip, yProb, yTemp,
      ticks, night, gaps, arrows, alertSpans, roadLabels, roadY,
      elevLine, elevArea, elevSteep, eMin, eMax, yElev, elevAt,
    };
  }, [timeline, routeWeather, alerts, W, H, directions, elevation]);

  const jumpTo = (seg: HazardSegment) => {
    const s = timeline?.samples[seg.peakIndex];
    onSeek(s ? s.etaUtcMs : seg.startUtcMs);
  };

  const staticLayer = useMemo<ReactNode>(() => {
    if (!model || !timeline) return null;
    const m = model;
    const { GL } = m;
    const plotH = m.bottom - m.top;
    const laneList = [m.lanes.wind, m.lanes.precip, m.lanes.temp, m.lanes.elev];
    return (
      <>
        <defs>
          <pattern id="rt-tl-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)">
            <rect width="6" height="6" fill="var(--surface)" />
            <rect width="1.2" height="6" fill="var(--text-faint)" opacity="0.7" />
          </pattern>
          <pattern id="rt-tl-stop" width="4" height="4" patternUnits="userSpaceOnUse">
            <rect width="4" height="4" fill="var(--surface-3)" />
            <circle cx="1" cy="1" r="0.7" fill="var(--text-faint)" />
          </pattern>
        </defs>

        {/* lanes */}
        {laneList.map((l, i) => (
          <rect key={i} x={GL} y={l.y} width={m.PW} height={l.h} fill="var(--surface-2)" />
        ))}

        {/* night shading + sun strip */}
        <rect x={GL} y={m.sunY} width={m.PW} height={2} fill="var(--accent)" opacity="0.75" />
        {m.night.map((r) => {
          const x0 = m.edge(r.a);
          const w = m.end(r.b) - x0;
          return (
            <g key={`n${r.a}`}>
              <rect x={x0} y={m.sunY} width={w} height={2} fill="var(--line)" />
              <rect x={x0} y={m.top} width={w} height={plotH} fill="var(--bg)" opacity="0.62" />
            </g>
          );
        })}

        {/* time axis */}
        {m.ticks.map((t, i) => (
          <g key={i}>
            <line
              x1={t.x}
              x2={t.x}
              y1={t.midnight ? 0 : m.top}
              y2={m.bottom}
              stroke={t.midnight ? 'var(--text-faint)' : 'var(--line)'}
              strokeWidth="1"
              strokeDasharray={t.midnight ? undefined : '1 3'}
              shapeRendering="crispEdges"
            />
            <text
              x={t.midnight ? t.x + 4 : t.x}
              y={m.axisY}
              textAnchor={t.midnight ? 'start' : 'middle'}
              className={t.midnight ? 'rt-tl__tick is-day' : 'rt-tl__tick'}
            >
              {t.label}
            </text>
          </g>
        ))}

        {/* hazard bands: faint through the lanes, solid in the strip */}
        {hazardSegments.map((s) => {
          const x0 = m.edge(s.startIndex);
          const w = Math.max(3, m.end(s.endIndex) - x0);
          return <rect key={s.id} x={x0} y={m.top} width={w} height={plotH} fill={`var(--hz-${s.level})`} opacity="0.09" />;
        })}

        {/* wind */}
        <path d={areaPath(m.xs, m.wind, m.yWind, m.lanes.wind.y + m.windPlotH, m.breaks)} fill="var(--wind)" opacity="0.14" />
        <path d={linePath(m.xs, m.wind, m.yWind, m.breaks)} fill="none" stroke="var(--wind)" strokeWidth="1.5" strokeLinejoin="round" />
        <path d={linePath(m.xs, m.gust, m.yWind, m.breaks)} fill="none" stroke="var(--gust)" strokeWidth="1.5" strokeLinejoin="round" />
        {m.arrows.map((a, i) => (
          <path
            key={i}
            d="M0,-4.2L2.8,3.2L0,1.6L-2.8,3.2Z"
            fill="var(--wind)"
            transform={`translate(${a.x},${m.lanes.wind.y + m.lanes.wind.h - m.arrowH / 2}) rotate(${a.dir + 180})`}
          />
        ))}

        {/* precipitation: bars = amount, dashed line = probability */}
        {m.precip.map((v, i) => {
          if (v == null || v <= 0) return null;
          const x0 = m.edge(i);
          const w = Math.max(1, m.end(i) - x0 - (m.end(i) - x0 > 4 ? 1 : 0));
          const y = m.yPrecip(v);
          return <rect key={i} x={x0} y={y} width={w} height={m.lanes.precip.y + m.lanes.precip.h - y} fill="var(--precip)" />;
        })}
        <path d={linePath(m.xs, m.prob, m.yProb, m.breaks)} fill="none" stroke="var(--precip)" strokeWidth="1" strokeDasharray="2 3" opacity="0.6" />

        {/* elevation, steep grades in the caution colour */}
        <path d={m.elevArea} fill="var(--elev)" opacity="0.16" />
        <path d={m.elevLine} fill="none" stroke="var(--elev)" strokeWidth="1.25" strokeLinejoin="round" />
        {m.elevSteep.map(({ d, seg }, i) => (
          <path key={`st${i}`} d={d} fill="none" stroke="var(--hz-2)" strokeWidth="2.25" strokeLinecap="round">
            <title>{`${Math.abs(seg.avgGradePct).toFixed(1)}% ${seg.kind}, ${fmtFeet(Math.abs(seg.elevChangeM))} over ${miles(seg.endDistM - seg.startDistM).toFixed(1)} mi`}</title>
          </path>
        ))}

        {/* temperature */}
        <path d={linePath(m.xs, m.temp, m.yTemp, m.breaks)} fill="none" stroke="var(--temp)" strokeWidth="1.5" strokeLinejoin="round" />

        {/* stops */}
        {timeline.stops.map((s) => {
          if (s.departUtcMs <= s.arriveUtcMs) return null;
          const x0 = m.x(s.arriveUtcMs);
          const w = Math.max(2, m.x(s.departUtcMs) - x0);
          return (
            <g key={s.waypointId}>
              <title>{`${stopPhrase(s)}, ${fmtWindow(s.arriveUtcMs, s.departUtcMs, m.tzs[nearestIndex(m.ts, s.arriveUtcMs)])}`}</title>
              <rect x={x0} y={m.top} width={w} height={plotH} fill="url(#rt-tl-stop)" opacity="0.85" />
              <line x1={x0} x2={x0} y1={m.top} y2={m.bottom} stroke="var(--text-dim)" strokeWidth="1" shapeRendering="crispEdges" />
              <line x1={x0 + w} x2={x0 + w} y1={m.top} y2={m.bottom} stroke="var(--text-dim)" strokeWidth="1" shapeRendering="crispEdges" />
              {w > (s.overnight ? 54 : 34) && (
                <text x={x0 + w / 2} y={m.top + 10} textAnchor="middle" className="rt-tl__note">
                  {s.overnight ? `NIGHT ${s.overnight.night}` : 'STOP'}
                </text>
              )}
            </g>
          );
        })}

        {/* forecast on its way: pulsing lanes, not the "no forecast" hatch */}
        {pending &&
          laneList.map((l, i) => (
            <rect key={`sk${i}`} className="rt-tl__skel" x={GL} y={l.y} width={m.PW} height={l.h} fill="var(--surface-3)" style={{ animationDelay: `${i * 0.18}s` }} />
          ))}

        {/* no-forecast gaps: hatched, never zero */}
        {!pending && m.gaps.map((r) => {
          const x0 = m.edge(r.a);
          const w = m.end(r.b) - x0;
          const label = routeWeather ? 'No forecast' : 'Forecast not loaded';
          return (
            <g key={`g${r.a}`}>
              <title>{label}</title>
              <rect x={x0} y={m.top} width={w} height={plotH} fill="url(#rt-tl-hatch)" />
              {w > 78 && (
                <>
                  <rect x={x0 + w / 2 - 38} y={m.lanes.wind.y + m.lanes.wind.h / 2 - 7} width={76} height={14} fill="var(--surface)" />
                  <text x={x0 + w / 2} y={m.lanes.wind.y + m.lanes.wind.h / 2 + 3.5} textAnchor="middle" className="rt-tl__note">
                    {routeWeather ? 'No forecast' : 'Not loaded'}
                  </text>
                </>
              )}
            </g>
          );
        })}

        {/* highway changes */}
        {m.roadLabels.map((r, i) => (
          <g key={i}>
            <line x1={r.x} x2={r.x} y1={m.roadY} y2={m.roadY + 10} stroke="var(--text-faint)" strokeWidth="1" shapeRendering="crispEdges" />
            <text x={r.x + 3} y={m.roadY + 8.5} className="rt-tl__road">
              {r.road}
            </text>
          </g>
        ))}

        {/* gutter: lane names and scales */}
        <g className="rt-tl__gutter">
          <text x={0} y={m.lanes.wind.y + 9} className="rt-tl__lane">Wind</text>
          <text x={0} y={m.lanes.wind.y + 20} className="rt-tl__unit">
            {m.compact ? `${m.windMax} mph` : `top ${m.windMax} mph`}
          </text>
          {m.lanes.wind.h > 46 && (
            <>
              <text x={0} y={m.lanes.wind.y + 33} className="rt-tl__unit" style={{ fill: 'var(--gust)' }}>gust</text>
              <text
                x={m.compact ? 0 : 26}
                y={m.lanes.wind.y + (m.compact ? 44 : 33)}
                className="rt-tl__unit"
                style={{ fill: 'var(--wind)' }}
              >
                steady
              </text>
            </>
          )}
          <text x={0} y={m.lanes.precip.y + 9} className="rt-tl__lane">Precip</text>
          <text x={0} y={m.lanes.precip.y + 20} className="rt-tl__unit">
            {m.compact ? `${m.precipMax.toFixed(2)}″/h` : `top ${m.precipMax.toFixed(2)}″/h`}
          </text>
          {m.lanes.precip.h > 33 && (
            <text x={0} y={m.lanes.precip.y + 31} className="rt-tl__unit">{m.compact ? '┄ %' : '┄ chance'}</text>
          )}
          <text x={0} y={m.lanes.temp.y + 9} className="rt-tl__lane">Temp</text>
          {m.hasTemp && (
            <text x={0} y={m.lanes.temp.y + 20} className="rt-tl__unit">
              {m.compact ? `${m.tMin}–${m.tMax}°F` : `${m.tMin}° to ${m.tMax}°F`}
            </text>
          )}
          <text x={0} y={m.lanes.elev.y + 9} className="rt-tl__lane">Elev</text>
          {m.elevLine && m.lanes.elev.h > 18 && (
            <text x={0} y={m.lanes.elev.y + 20} className="rt-tl__unit">
              {m.compact ? `${(m.eMax / 1000).toFixed(1)}k ft` : `top ${m.eMax.toLocaleString('en-US')} ft`}
            </text>
          )}
          <text x={0} y={m.hzY + 8} className="rt-tl__lane">Hazard</text>
          {m.roadLabels.length > 0 && (
            <text x={0} y={m.roadY + 8.5} className="rt-tl__lane">
              Road
            </text>
          )}
        </g>
        <rect x={GL} y={m.hzY} width={m.PW} height={m.hzH} fill="var(--surface-2)" />
      </>
    );
  }, [model, timeline, routeWeather, hazardSegments, pending]);

  if (!timeline || !model) {
    return (
      <section className="rt-panel rt-tl" aria-label="Route timeline">
        <div key="chart" className="rt-tl__chart rt-tl__chart--empty" ref={ref}>
          <p>
            {timeline
              ? 'Timeline needs a little more room.'
              : 'Plot a route to see wind, precipitation, and temperature along the drive.'}
          </p>
        </div>
      </section>
    );
  }

  const m = model;
  const { GL } = m;
  const tAt = (clientX: number, target: Element) => {
    const rect = target.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (clientX - rect.left - GL) / m.PW));
    return m.scale.time(f);
  };
  // Mouse / pen: press seeks at once and drag scrubs. Touch: a tap seeks, a horizontal drag scrubs, and a
  // vertical drag is left to the browser (touch-action: pan-y) so the chart never traps the pane's scroll.
  const onDown = (e: PointerEvent<SVGRectElement>) => {
    const svg = e.currentTarget.ownerSVGElement;
    if (!svg) return;
    if (e.pointerType === 'touch') {
      touch.current = { x: e.clientX, active: false };
      return;
    }
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragging.current = true;
    onSeek(tAt(e.clientX, svg));
  };
  const onMove = (e: PointerEvent<SVGRectElement>) => {
    const svg = e.currentTarget.ownerSVGElement;
    if (!svg) return;
    const t = tAt(e.clientX, svg);
    if (e.pointerType === 'touch') {
      const g = touch.current;
      if (!g) return;
      if (!g.active && Math.abs(e.clientX - g.x) < 6) return;
      g.active = true;
      setHover(nearestIndex(m.ts, t));
      onSeek(t);
      return;
    }
    setHover(nearestIndex(m.ts, t));
    if (dragging.current) onSeek(t);
  };
  const onUp = (e: PointerEvent<SVGRectElement>) => {
    if (e.pointerType === 'touch') {
      const g = touch.current;
      touch.current = null;
      const svg = e.currentTarget.ownerSVGElement;
      if (g && !g.active && e.type === 'pointerup' && svg) onSeek(tAt(e.clientX, svg));
      setHover(null); // the readout goes back to following the playhead
      return;
    }
    dragging.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };

  const playX = m.x(Math.min(m.arrive, Math.max(m.depart, simTimeMs)));
  const hovered = hover != null && hover < m.n ? hover : null;
  // Phones have no hover: the readout is always visible and shows the playhead's sample between touches.
  const hi = hovered ?? (m.compact ? nearestIndex(m.ts, simTimeMs) : null);
  const hx = hi != null ? m.xs[hi] : 0;
  const hs = hi != null ? m.sw[hi] : null;
  // Road events worth a mark (same set RoadConditions shows by default): closures, chain controls, major
  // items, and scheduled items in effect when you pass.
  const roadMarks = (roadEvents ?? []).filter(
    (e) =>
      e.etaUtcMs >= m.depart &&
      e.etaUtcMs <= m.arrive &&
      (e.activeAtEta === true || (e.activeAtEta === null && (e.kind === 'closure' || e.kind === 'chainControl' || e.severity === 'closed' || e.severity === 'major'))),
  );
  const hRoads = hi != null ? roadMarks.filter((e) => Math.abs(m.x(e.etaUtcMs) - hx) <= Math.max(4, (m.end(hi) - m.edge(hi)) / 2)).map((e) => e.title) : [];
  const hElev = hi != null ? m.elevAt(timeline.samples[hi].distM) : null;
  const hAlerts = hi != null ? m.alertSpans.filter((s) => hx >= s.x0 && hx <= s.x1).map((s) => s.alert.event) : [];

  const tipBody = hi != null && (
          <>
            <div className="rt-tl__tiphead">
              <span className="rt-num">{fmtLocal(m.ts[hi], m.tzs[hi])}</span>
              <span className="rt-num rt-dim">mi {Math.round(miles(timeline.samples[hi].distM)).toLocaleString('en-US')}</span>
            </div>
            {hs?.wx ? (
              <dl>
                <dt style={{ color: 'var(--wind)' }}>Wind</dt>
                <dd className="rt-num">
                  {fmtMph(hs.wx.windKph)} from {compass(hs.wx.windDirDeg)}
                </dd>
                <dt style={{ color: 'var(--gust)' }}>Gust</dt>
                <dd className="rt-num">{fmtMph(hs.wx.gustKph)}</dd>
                <dt>Cross</dt>
                <dd className="rt-num">
                  {hs.crosswindGustKph == null ? '--' : `${fmtMph(Math.abs(hs.crosswindGustKph))} gust`}
                </dd>
                <dt style={{ color: 'var(--precip)' }}>Precip</dt>
                <dd className="rt-num">
                  {fmtPrecip(hs.wx.precipMm)}
                  {hs.wx.precipProbPct != null && `, ${Math.round(hs.wx.precipProbPct)}%`}
                </dd>
                <dt style={{ color: 'var(--temp)' }}>Temp</dt>
                <dd className="rt-num">
{fmtTempF(hs.wx.tempC)}</dd>
                <dt>Sky</dt>
                <dd>{wmoLabel(hs.wx.weatherCode)}</dd>
              </dl>
            ) : (
              <p className="rt-tl__tipnone">
                {routeWeather ? 'No forecast for this time.' : pending ? loadingText(sourceLabel) : 'Forecast not loaded.'}
              </p>
            )}
            {hElev && (
              <dl>
                <dt style={{ color: 'var(--elev)' }}>Elev</dt>
                <dd className="rt-num">
                  {fmtFeet(hElev.m)}
                  {hElev.seg && (
                    <span style={{ color: 'var(--hz-2)' }}>
                      , {Math.abs(hElev.seg.avgGradePct).toFixed(0)}% {hElev.seg.kind}
                    </span>
                  )}
                </dd>
              </dl>
            )}
            {hs && hs.hazard.level > 0 && (
              <p className="rt-tl__tiphz" style={{ color: `var(--hz-${hs.hazard.level})` }}>
                {HAZARD_LABEL[hs.hazard.level]}: {hs.hazard.reasons.join(', ')}
              </p>
            )}
            {hAlerts.length + hRoads.length > 0 && (
              <p className="rt-tl__tiphz">
                {[...new Set(hAlerts), ...hRoads.slice(0, 2), ...(hRoads.length > 2 ? [`+${hRoads.length - 2} more road items`] : [])].join(', ')}
              </p>
            )}
          </>
  );

  return (
    <section className="rt-panel rt-tl" aria-label="Route timeline">
      {m.compact && (
        <div key="readout" className="rt-tl__tip rt-tl__tip--inline" data-live={hovered != null}>
          {tipBody}
        </div>
      )}
      <div key="chart" className="rt-tl__chart" ref={ref} aria-busy={loading}>
        {pending && !m.compact && (
          <div className="rt-tl__loading">
            <Busy>{loadingText(sourceLabel)}</Busy>
          </div>
        )}
        {loading && !pending && (
          <div className="rt-tl__updating">
            <Busy compact>Updating forecast</Busy>
          </div>
        )}
        <svg
          width={W}
          height={H}
          viewBox={`0 0 ${W} ${H}`}
          role="group"
          aria-label={`Forecast along the route from ${fmtLocal(m.depart, m.tzs[0])} to ${fmtLocal(m.arrive, m.tzs[m.n - 1])}. Use the trip time slider above to move through it.`}
        >
          {staticLayer}

          {/* seek + hover surface */}
          <rect
            className="rt-tl__hit"
            x={GL}
            y={0}
            width={m.PW}
            height={H}
            fill="transparent"
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerCancel={onUp}
            onPointerLeave={() => {
              if (!dragging.current) setHover(null);
            }}
          />

          {/* alerts that overlap the trip in both place and time */}
          {m.alertSpans.map((s, i) => (
            <rect key={i} x={s.x0} y={m.alY} width={Math.max(3, s.x1 - s.x0)} height={2} fill={alertColor(s.alert)} pointerEvents="none" />
          ))}

          {/* hazard strip: click or Enter jumps to the worst point */}
          {hazardSegments.map((s) => {
            const x0 = m.edge(s.startIndex);
            const w = Math.max(5, m.end(s.endIndex) - x0);
            const tz = m.tzs[Math.min(m.n - 1, s.startIndex)];
            const hitW = coarse ? 30 : 5;
            return (
              <g
                key={s.id}
                className="rt-tl__hz"
                role="button"
                tabIndex={0}
                aria-label={`${HAZARD_LABEL[s.level]}: ${s.label}, ${fmtWindow(s.startUtcMs, s.endUtcMs, tz)}. Jump to worst point.`}
                onClick={() => jumpTo(s)}
                onKeyDown={(e: KeyboardEvent<SVGGElement>) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    jumpTo(s);
                  }
                }}
              >
                <title>{`${HAZARD_LABEL[s.level]}: ${s.label}\n${fmtWindow(s.startUtcMs, s.endUtcMs, tz)}\nClick to jump to the worst point`}</title>
                <rect
                  x={x0 - Math.max(0, (hitW - w) / 2)}
                  y={m.hzY - (coarse ? 14 : 5)}
                  width={Math.max(w, hitW)}
                  height={m.hzH + (coarse ? 26 : 8)}
                  fill="transparent"
                />
                <rect className="rt-tl__hzbar" x={x0} y={m.hzY} width={w} height={m.hzH} fill={`var(--hz-${s.level})`} />
              </g>
            );
          })}

          {/* road conditions: a diamond on the hazard strip where you pass each one */}
          {roadMarks.map((e) => {
            const rx = m.x(e.etaUtcMs);
            const cy = m.hzY + m.hzH / 2;
            return (
              <path
                key={e.id}
                d={`M${rx},${cy - 4.5}l4.5,4.5l-4.5,4.5l-4.5,-4.5z`}
                fill={e.severity === 'closed' ? 'var(--hz-3)' : 'var(--text)'}
                stroke="var(--bg)"
                strokeWidth="1"
                pointerEvents="none"
              />
            );
          })}

          {/* hover crosshair */}
          {hovered != null && hi != null && (
            <g pointerEvents="none">
              <line x1={hx} x2={hx} y1={m.sunY} y2={m.bottom} stroke="var(--text)" strokeWidth="1" opacity="0.55" shapeRendering="crispEdges" />
              {m.gust[hi] != null && <circle cx={hx} cy={m.yWind(m.gust[hi] as number)} r="3" fill="var(--gust)" stroke="var(--bg)" />}
              {m.wind[hi] != null && <circle cx={hx} cy={m.yWind(m.wind[hi] as number)} r="3" fill="var(--wind)" stroke="var(--bg)" />}
              {m.temp[hi] != null && <circle cx={hx} cy={m.yTemp(m.temp[hi] as number)} r="3" fill="var(--temp)" stroke="var(--bg)" />}
              {hElev && m.elevLine && <circle cx={hx} cy={m.yElev(feet(hElev.m))} r="3" fill="var(--elev)" stroke="var(--bg)" />}
            </g>
          )}

          {/* playhead */}
          <g pointerEvents="none" transform={`translate(${playX.toFixed(1)},0)`}>
            <line y1={m.sunY - 3} y2={m.bottom} stroke="var(--accent)" strokeWidth="1.5" />
            <path d={`M-5,${m.sunY - 6}h10v3l-5,5l-5,-5z`} fill="var(--accent)" />
          </g>
        </svg>

        {!m.compact && hi != null && (
          <div
            className="rt-tl__tip"
            role="status"
            style={{
              left: Math.max(0, Math.min(W - TOOLTIP_W, hx + 14 + TOOLTIP_W > W ? hx - 14 - TOOLTIP_W : hx + 14)),
              width: TOOLTIP_W,
            }}
          >
            {tipBody}
          </div>
        )}
      </div>
    </section>
  );
}
