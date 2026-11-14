import type { CSSProperties } from 'react';
import type { LiveState, TripTimeline, VehicleState, VehicleWeather } from '../types';
import { HAZARD_LABEL, compass, degF, fmtLocal, fmtPrecip, mph, wmoLabel } from '../lib/format';
import { angleDiff, loadingText } from './ui';
import Busy from './Busy';
import './panels.css';

const R = 58;
const polar = (deg: number, r: number): [number, number] => {
  const a = (deg * Math.PI) / 180;
  return [Math.sin(a) * r, -Math.cos(a) * r];
};
const arc = (from: number, to: number, r: number) => {
  const [x0, y0] = polar(from, r);
  const [x1, y1] = polar(to, r);
  return `M${x0.toFixed(2)},${y0.toFixed(2)}A${r},${r} 0 0 1 ${x1.toFixed(2)},${y1.toFixed(2)}`;
};

/** Where the wind hits the vehicle, in plain words. `rel` = wind-from direction minus heading, -180..180. */
function describeRelative(rel: number): { kind: string; side: 'left' | 'right' | null } {
  const a = Math.abs(rel);
  const side = rel > 0 ? 'right' : 'left';
  if (a <= 25) return { kind: 'Headwind', side: null };
  if (a >= 155) return { kind: 'Tailwind', side: null };
  if (a >= 60 && a <= 120) return { kind: `Crosswind from the ${side}`, side };
  return { kind: `${a < 90 ? 'Quartering headwind' : 'Quartering tailwind'}, ${side} side`, side };
}

function Dial({ bearing, windFrom, muted }: { bearing: number; windFrom: number | null; muted: boolean }) {
  const rel = windFrom == null ? null : angleDiff(windFrom, bearing);
  const side = rel == null ? null : describeRelative(rel).side;
  const cross = rel != null && Math.abs(rel) >= 45 && Math.abs(rel) <= 135;
  return (
    <svg className="rt-veh__dial" viewBox="-68 -68 136 136" aria-hidden="true" opacity={muted ? 0.4 : 1}>
      <circle r={R} fill="var(--surface)" stroke="var(--line)" />
      {/* beam sectors: wind arriving through these is a crosswind */}
      <path
        d={arc(45, 135, R)}
        fill="none"
        strokeWidth="5"
        stroke={cross && side === 'right' ? 'var(--gust)' : 'var(--surface-3)'}
      />
      <path
        d={arc(225, 315, R)}
        fill="none"
        strokeWidth="5"
        stroke={cross && side === 'left' ? 'var(--gust)' : 'var(--surface-3)'}
      />
      {/* compass rose, turned so the vehicle's heading is up */}
      {Array.from({ length: 24 }, (_, i) => {
        const deg = i * 15 - bearing;
        const major = i % 6 === 0;
        const [x0, y0] = polar(deg, R - (major ? 9 : i % 2 === 0 ? 6 : 3));
        const [x1, y1] = polar(deg, R - 1);
        return <line key={i} x1={x0} y1={y0} x2={x1} y2={y1} stroke={major ? 'var(--text-dim)' : 'var(--text-faint)'} strokeWidth="1" />;
      })}
      {(['N', 'E', 'S', 'W'] as const).map((c, i) => {
        const [x, y] = polar(i * 90 - bearing, R - 16);
        return (
          <text key={c} x={x} y={y + 3} textAnchor="middle" className={c === 'N' ? 'is-north' : undefined}>
            {c}
          </text>
        );
      })}
      {/* heading index */}
      <path d={`M0,${-R - 7}l4,6h-8z`} fill="var(--accent)" />
      {/* vehicle, nose up */}
      <rect x="-6.5" y="-15" width="13" height="30" rx="2.5" fill="var(--surface-3)" stroke="var(--text-dim)" />
      <path d="M-4,-10.5h8" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" />
      {/* wind: arrives from the rim, points at the vehicle */}
      {rel != null && (
        <g transform={`rotate(${rel.toFixed(1)})`}>
          <line x1="0" y1={-R + 8} x2="0" y2="-27" stroke="var(--wind)" strokeWidth="3" strokeLinecap="round" />
          <path d="M0,-19l-6,-10h12z" fill="var(--wind)" />
        </g>
      )}
    </svg>
  );
}

export default function VehiclePanel(props: {
  vehicle: VehicleState | null;
  weather: VehicleWeather | null;
  timeline: TripTimeline | null;
  /** True while the route forecast is on its way. Shows a skeleton instead of "no forecast". */
  loading?: boolean;
  /** Name of the source being loaded, e.g. "NWS forecast". */
  sourceLabel?: string;
  /** Live GPS tracking; adds a "Live" tag to the heading while tracking. */
  live?: LiveState;
}) {
  const { vehicle, weather, timeline, loading = false, sourceLabel, live } = props;
  const wx = weather?.wx ?? null;
  const level = weather?.hazard.level ?? 0;

  let body;
  if (!timeline || !vehicle) {
    body = <p className="rt-empty">Plot a route to see the forecast where the vehicle is.</p>;
  } else if (loading && !wx) {
    // Same shape as the real readout so nothing jumps when the forecast lands.
    body = (
      <>
        <div className="rt-veh__body">
          <Dial bearing={vehicle.bearingDeg} windFrom={null} muted />
          <dl className="rt-veh__winds rt-skel" aria-hidden="true">
            {['Steady wind', 'Gusts', 'Crosswind gust'].map((label) => (
              <div key={label}>
                <dt className="rt-label">{label}</dt>
                <dd className="rt-num">
                  --<small>mph</small>
                </dd>
              </div>
            ))}
          </dl>
        </div>
        <p className="rt-veh__rel">
          <Busy>{loadingText(sourceLabel)}</Busy>
        </p>
      </>
    );
  } else if (!weather) {
    body = <p className="rt-empty">Waiting for the route forecast.</p>;
  } else if (!wx) {
    body = (
      <div className="rt-veh__none rt-hatch">
        <div>
          <strong>No forecast for this time</strong>
        </div>
      </div>
    );
  } else {
    const rel = wx.windDirDeg == null ? null : angleDiff(wx.windDirDeg, vehicle.bearingDeg);
    const sustained = mph(wx.windKph);
    const gust = mph(wx.gustKph);
    const cross = weather.crosswindGustKph == null ? null : mph(Math.abs(weather.crosswindGustKph));
    const temp = degF(wx.tempC);
    const calm = sustained != null && sustained < 1;
    body = (
      <>
        <div className="rt-veh__body">
          <Dial bearing={vehicle.bearingDeg} windFrom={calm ? null : wx.windDirDeg} muted={false} />
          <dl className="rt-veh__winds">
            <div style={{ '--key': 'var(--wind)' } as CSSProperties}>
              <dt className="rt-label">Steady wind</dt>
              <dd className="rt-num">
                {sustained == null ? '--' : Math.round(sustained)}
                <small>mph</small>
              </dd>
            </div>
            <div style={{ '--key': 'var(--gust)' } as CSSProperties}>
              <dt className="rt-label">Gusts</dt>
              <dd className="rt-num">
                {gust == null ? '--' : Math.round(gust)}
                <small>mph</small>
              </dd>
            </div>
            <div>
              <dt className="rt-label">Crosswind gust</dt>
              <dd className="rt-num">
                {cross == null ? '--' : Math.round(cross)}
                <small>mph</small>
              </dd>
            </div>
          </dl>
        </div>

        <p className="rt-veh__rel">
          {rel == null || calm ? (
            <b>{calm ? 'Calm' : 'Wind direction unknown'}</b>
          ) : (
            <>
              <b>{describeRelative(rel).kind}</b>
              <span className="rt-num">
                from {compass(wx.windDirDeg)}, heading {compass(vehicle.bearingDeg)}
              </span>
            </>
          )}
        </p>

        <dl className="rt-veh__row">
          <div>
            <dt className="rt-label">Precip</dt>
            <dd className="rt-num">
              {fmtPrecip(wx.precipMm)}
              {wx.precipProbPct != null && <span className="rt-dim"> {Math.round(wx.precipProbPct)}%</span>}
            </dd>
          </div>
          <div>
            <dt className="rt-label">Temp</dt>
            <dd className="rt-num">{temp == null ? '--' : `${Math.round(temp)}°F`}</dd>
          </div>
          <div>
            <dt className="rt-label">Sky</dt>
            <dd className="is-text" title={wmoLabel(wx.weatherCode)}>
              {wmoLabel(wx.weatherCode)}
            </dd>
          </div>
        </dl>

        {weather.hazard.reasons.length > 0 && (
          <ul className="rt-reasons" style={{ '--hz': `var(--hz-${level})` } as CSSProperties}>
            {weather.hazard.reasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        )}
        <p className="rt-exp__note rt-num" style={{ fontSize: 10.5 }}>
          Forecast valid {fmtLocal(wx.validUtcMs, weather.timezone)}
        </p>
      </>
    );
  }

  return (
    <section className="rt-panel rt-veh" aria-label="Forecast at vehicle" aria-busy={loading}>
      <div className="rt-head">
        <h2 className="rt-title">
          Forecast at vehicle
          {live?.status === 'tracking' && <span className="rt-livetag">Live</span>}
        </h2>
        {loading && wx && <Busy compact>Updating</Busy>}
        {weather && wx && !loading && (
          <span className="rt-badge" data-level={level} style={{ '--hz': `var(--hz-${level})` } as CSSProperties}>
            {HAZARD_LABEL[level]}
          </span>
        )}
      </div>
      {body}
    </section>
  );
}
