import type { ReactNode } from 'react';
import type {
  AlertsResult,
  ForecastMeta,
  ForecastSourceId,
  ForecastSourceStatus,
  RoadSourceStatus,
  RouteResult,
  RouteWeather,
  WeatherGrid,
} from '../types';
import { fmtDuration, fmtMiles, fmtUtc } from '../lib/format';
import { fmtAge } from './ui';
import Busy from './Busy';
import './panels.css';

type Tone = 'good' | 'warn' | 'bad' | undefined;

function Section(props: { title: string; summary: string; tone?: Tone; open?: boolean; children: ReactNode }) {
  return (
    <details open={props.open}>
      <summary>
        <span className="rt-label" style={{ color: 'var(--text)' }}>{props.title}</span>
        <span className="rt-status__sum" data-tone={props.tone}>
          {props.summary}
        </span>
      </summary>
      {props.children}
    </details>
  );
}

/** "frames, 2 h apart" from the grid's own timestamps (never assume hourly). */
function frameSpacing(times: number[]): string {
  if (times.length < 2) return times.length === 1 ? 'frame' : 'frames';
  const gaps = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b);
  const mid = gaps[Math.floor(gaps.length / 2)];
  const even = gaps[gaps.length - 1] - gaps[0] < 60_000;
  const h = mid / 3600_000;
  const amount = h >= 1 ? `${Number.isInteger(h) ? h : h.toFixed(1)} h` : `${Math.round(mid / 60_000)} min`;
  return `frames, ${even ? '' : 'about '}${amount} apart`;
}

const ROAD_STATUS: Record<RoadSourceStatus['status'], string> = {
  ok: 'Loaded',
  partial: 'Partly loaded',
  unavailable: 'Unavailable',
  needsKey: 'Needs an API key',
  notOnRoute: 'Does not cover this route',
};

const PROVIDER_NAME: Record<RouteResult['provider'], string> = { tomtom: 'TomTom Routing', osrm: 'OSRM' };

function IssueRows({ meta }: { meta: ForecastMeta }) {
  return (
    <>
      <dt>Model run</dt>
      <dd className="rt-num">
        {meta.modelRunUtcMs != null ? (
          `${fmtUtc(meta.modelRunUtcMs)} (${fmtAge(meta.modelRunUtcMs)})`
        ) : (
          <span className="rt-dim" style={{ fontFamily: 'var(--font-ui)' }}>
            Not reported
          </span>
        )}
      </dd>
      <dt>Fetched</dt>
      <dd className="rt-num">
        {fmtUtc(meta.fetchedAtMs)} ({fmtAge(meta.fetchedAtMs)})
      </dd>
    </>
  );
}

export default function DataStatus(props: {
  route: RouteResult | null;
  routeWeather: RouteWeather | null;
  grid: WeatherGrid | null;
  gridStatus: 'idle' | 'loading' | 'ready' | 'error';
  alertsResult: AlertsResult | null;
  errors: string[];
  /** Both route-forecast sources and which one is active. When given, the panel says what feeds what. */
  sources?: ForecastSourceStatus[];
  source?: ForecastSourceId;
  /** True while the live radar layer is switched on. */
  radarOn?: boolean;
  /** Exact radar source / attribution text; a generic NOAA line is used until this is passed. */
  radarNote?: string;
  /** State DOT road-condition sources. When given, a "Road conditions" section lists each one. */
  roadSources?: RoadSourceStatus[];
  /** True while the route forecast is on its way, so "not loaded" reads as loading. */
  forecastLoading?: boolean;
}) {
  const forecastLoading = props.forecastLoading ?? false;
  const { route, routeWeather, grid, gridStatus, alertsResult, errors, sources, source, radarOn, radarNote, roadSources } = props;
  const roadsOk = roadSources?.filter((r) => r.status === 'ok').length ?? 0;
  const roadsOnRoute = roadSources?.filter((r) => r.status !== 'notOnRoute').length ?? 0;
  const active = sources?.find((x) => x.id === source);
  const other = sources?.find((x) => x.id !== source);
  // The source actually supplying the route forecast: the other one when it is standing in.
  const feeding = sources?.find((x) => x.inUse) ?? active;
  const standingIn = !!active && !!feeding && feeding.id !== active.id;
  // Which source actually supplied the map grid, read from its own description.
  const gridFrom: ForecastSourceId | null =
    gridStatus === 'ready' && grid
      ? /^open-meteo/i.test(grid.meta.source)
        ? 'openmeteo'
        : /^(noaa|nws|ncep)/i.test(grid.meta.source)
          ? 'nws'
          : null
      : null;
  // HRRR is used for the map whenever it is available, whichever source is selected, so it never
  // counts as a fallback.
  const gridIsHrrr = /^noaa hrrr/i.test(grid?.meta.source ?? '');
  const gridFellBack = !gridIsHrrr && !!active && !!gridFrom && gridFrom !== active.id;

  // Split missing samples into "beyond the forecast window" and "other" (failed or empty responses).
  let beyond = 0;
  let total = 0;
  let missing = 0;
  if (routeWeather) {
    const { coverageStartUtcMs: c0, coverageEndUtcMs: c1 } = routeWeather.meta;
    total = routeWeather.samples.length;
    for (const s of routeWeather.samples) {
      if (s.wx) continue;
      missing++;
      const t = s.sample.etaUtcMs;
      if ((c1 != null && t > c1) || (c0 != null && t < c0)) beyond++;
    }
    missing = Math.max(missing, routeWeather.missingCount);
  }
  const failed = Math.max(0, missing - beyond);

  const gridSummary =
    gridStatus === 'ready' && grid
      ? `${grid.cellCount} cells`
      : gridStatus === 'loading'
        ? 'Loading'
        : gridStatus === 'error'
          ? 'Failed'
          : 'Not loaded';

  return (
    <section className="rt-panel rt-status" aria-label="Data sources and limits">
      <div className="rt-head">
        <h2 className="rt-title">Data and limits</h2>
      </div>

      {errors.length > 0 && (
        <ul className="rt-status__errors" role="alert">
          {errors.map((e, i) => (
            <li key={i}>{e}</li>
          ))}
        </ul>
      )}

      <Section
        title="Route"
        open
        summary={route ? (route.trafficAware ? 'Traffic-aware estimate' : 'Baseline, no traffic') : 'No route yet'}
        tone={route ? (route.trafficAware ? 'good' : 'warn') : undefined}
      >
        {route ? (
          <>
            <dl className="rt-kv">
              <dt>Provider</dt>
              <dd>{PROVIDER_NAME[route.provider] ?? route.provider}</dd>
              <dt>Drive time</dt>
              <dd>
                <span className="rt-num">{fmtDuration(route.durationS)}</span>,{' '}
                <span className="rt-num">{fmtMiles(route.distanceM)}</span>{' '}
                <span className="rt-dim">before pace and stops</span>
              </dd>
              <dt>Traffic</dt>
              <dd>
                {route.trafficAware ? (
                  <>
                    Predicted for this departure
                    {route.trafficDelayS != null && (
                      <>
                        : <span className="rt-num">+{fmtDuration(route.trafficDelayS)}</span> over free flow
                      </>
                    )}
                  </>
                ) : (
                  'Free-flow times, no traffic prediction'
                )}
              </dd>
              <dt>Time detail</dt>
              <dd>
                {route.timePrecision === 'segment'
                  ? 'Per segment'
                  : 'Leg totals only'}
              </dd>
              <dt>Fetched</dt>
              <dd className="rt-num">
                {fmtUtc(route.fetchedAtMs)} ({fmtAge(route.fetchedAtMs)})
              </dd>
            </dl>
            <p className="rt-status__note">{route.note}</p>
          </>
        ) : null}
      </Section>

      <Section
        title="Route forecast"
        open
        summary={
          routeWeather
            ? missing > 0
              ? `${missing} of ${total} points missing`
              : `All ${total} points covered${forecastLoading ? ', updating' : ''}`
            : forecastLoading
              ? 'Loading'
              : 'Not loaded'
        }
        tone={routeWeather ? (missing > 0 ? 'warn' : 'good') : undefined}
      >
        {routeWeather ? (
          <>
            <dl className="rt-kv">
              <dt>Source</dt>
              <dd>
                {routeWeather.meta.source}
                {active && standingIn && <span className="rt-dim"> (standing in for {active.label})</span>}
              </dd>
              <IssueRows meta={routeWeather.meta} />
              <dt>Covers</dt>
              <dd className="rt-num">
                {routeWeather.meta.coverageStartUtcMs != null && routeWeather.meta.coverageEndUtcMs != null
                  ? `${fmtUtc(routeWeather.meta.coverageStartUtcMs)} to ${fmtUtc(routeWeather.meta.coverageEndUtcMs)}`
                  : 'Window unknown'}
              </dd>
              <dt>Route points</dt>
              <dd>
                <span className="rt-num">{total - missing}</span> of <span className="rt-num">{total}</span> have a
                forecast
                {missing > 0 && (
                  <>
                    . <span className="rt-num">{beyond}</span> outside the forecast window,{' '}
                    <span className="rt-num">{failed}</span> failed.
                  </>
                )}
              </dd>
            </dl>
            <p className="rt-status__note">
              {feeding?.id === 'nws'
                ? 'NWS gridpoint forecast. Wind in 3 to 12 h blocks after day one; rain as 6 h totals; fog to 36 h.'
                : 'Hourly model forecast.'}
            </p>
            {active && standingIn && feeding && (
              <p className="rt-status__note rt-status__note--warn">
                Using {feeding.label}.{active.note && ` ${active.note}`}
              </p>
            )}
          </>
        ) : forecastLoading ? (
          <p className="rt-status__note">
            <Busy>{`Loading ${active?.label ?? 'forecast'}…`}</Busy>
          </p>
        ) : null}
      </Section>

      <Section
        title="Map weather layer"
        summary={gridFellBack ? `Fell back to ${other?.label ?? 'the other source'}` : gridSummary}
        tone={gridStatus === 'error' ? 'bad' : gridFellBack ? 'warn' : gridStatus === 'ready' ? 'good' : undefined}
      >
        {gridStatus === 'ready' && grid ? (
          <dl className="rt-kv">
            <dt>Source</dt>
            <dd>{grid.meta.source}</dd>
            <dt>Grid</dt>
            <dd>
              <span className="rt-num">{grid.cellCount}</span> cells at <span className="rt-num">{grid.stepDeg}°</span>,{' '}
              <span className="rt-num">{grid.timesUtcMs.length}</span> {frameSpacing(grid.timesUtcMs)}
            </dd>
            <IssueRows meta={grid.meta} />
            <dt>Covers</dt>
            <dd className="rt-num">
              {grid.timesUtcMs.length > 0
                ? `${fmtUtc(grid.timesUtcMs[0])} to ${fmtUtc(grid.timesUtcMs[grid.timesUtcMs.length - 1])}`
                : 'No frames'}
            </dd>
          </dl>
        ) : gridStatus === 'loading' ? (
          <p className="rt-status__note">
            <Busy>Loading map layer…</Busy>
          </p>
        ) : gridStatus === 'error' ? (
          <p className="rt-status__note">The map weather layer failed to load.</p>
        ) : null}
        {gridFellBack && active && (
          <p className="rt-status__note rt-status__note--warn">
            Map layer from {other?.label ?? 'the other source'}: {active.label} failed.
          </p>
        )}
      </Section>

      {radarOn && (
        <Section title="Radar" summary="Live observation" open>
          <p className="rt-status__note">
            Live radar. Shown when the clock is within an hour of now.
          </p>
          <p className="rt-status__note">{radarNote ?? 'Radar imagery: NOAA / National Weather Service.'}</p>
        </Section>
      )}

      <Section
        title="Alerts"
        summary={
          alertsResult
            ? alertsResult.status === 'ok'
              ? `${alertsResult.alerts.length} active`
              : alertsResult.status === 'partial'
                ? `Partial, ${alertsResult.alerts.length} found`
                : 'Unavailable'
            : 'Not loaded'
        }
        tone={alertsResult ? (alertsResult.status === 'ok' ? 'good' : alertsResult.status === 'partial' ? 'warn' : 'bad') : undefined}
      >
        {alertsResult ? (
          <>
            <dl className="rt-kv">
              <dt>Fetched</dt>
              <dd className="rt-num">
                {fmtUtc(alertsResult.fetchedAtMs)} ({fmtAge(alertsResult.fetchedAtMs)})
              </dd>
            </dl>
            <p className="rt-status__note">{alertsResult.note}</p>
          </>
        ) : null}
      </Section>

      {roadSources && roadSources.length > 0 && (
        <Section
          title="Road conditions"
          summary={roadsOnRoute === 0 ? 'No source covers this route' : `${roadsOk} of ${roadsOnRoute} sources loaded`}
          tone={roadsOnRoute === 0 ? undefined : roadsOk === roadsOnRoute ? 'good' : roadsOk === 0 ? 'bad' : 'warn'}
        >
          {roadSources.map((r) => (
            <dl className="rt-kv" key={r.id}>
              <dt>{r.label}</dt>
              <dd>
                {ROAD_STATUS[r.status]}
                {r.note && <span className="rt-dim">. {r.note}</span>}
              </dd>
              <dt>Fetched</dt>
              <dd className="rt-num">{r.fetchedAtMs != null ? `${fmtUtc(r.fetchedAtMs)} (${fmtAge(r.fetchedAtMs)})` : 'Not fetched'}</dd>
              {r.attribution && (
                <>
                  <dt>Credit</dt>
                  <dd>{r.attribution}</dd>
                </>
              )}
            </dl>
          ))}
        </Section>
      )}

      <Section title="Credits" summary="">
        <p className="rt-status__note">
          {[route?.attribution, routeWeather?.meta.attribution, grid?.meta.attribution]
            .filter((a, i, all): a is string => !!a && all.indexOf(a) === i)
            .join(' ') || 'Attributions appear once data is loaded.'}{' '}
          Towns for overnight stops: GeoNames, CC BY 4.0.
        </p>
      </Section>

      <p className="rt-status__disclaimer">Check Caltrans QuickMap and ODOT TripCheck before you drive.</p>
    </section>
  );
}
