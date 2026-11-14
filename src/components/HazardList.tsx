import { useMemo } from 'react';
import type { CSSProperties } from 'react';
import type { HazardLevel, HazardSegment, RouteWeather, TripTimeline, WxAlert } from '../types';
import { HAZARD_LABEL, fmtDuration, fmtLocal, fmtMph, fmtPrecip, miles } from '../lib/format';
import { fmtRange, fmtWindow, tzAtSample } from './ui';
import Busy from './Busy';
import './panels.css';

const SEVERITY_RANK: Record<WxAlert['severity'], number> = { Extreme: 0, Severe: 1, Moderate: 2, Minor: 3, Unknown: 4 };
const severityHz = (s: WxAlert['severity']): string =>
  s === 'Extreme' || s === 'Severe' ? 'var(--hz-3)' : s === 'Moderate' ? 'var(--hz-2)' : s === 'Minor' ? 'var(--hz-1)' : 'var(--text-dim)';

const mi = (m: number) => Math.round(miles(m)).toLocaleString('en-US');

export default function HazardList(props: {
  segments: HazardSegment[];
  alerts: WxAlert[];
  alertsNote: string | null;
  timeline: TripTimeline | null;
  routeWeather: RouteWeather | null;
  onSeek: (tMs: number) => void;
  /** True while the route forecast is on its way. The all-clear state is never shown while this is set. */
  loading?: boolean;
}) {
  const { segments, alerts, alertsNote, timeline, routeWeather, onSeek, loading = false } = props;

  const ordered = useMemo(() => [...segments].sort((a, b) => a.startUtcMs - b.startUtcMs), [segments]);
  const sortedAlerts = useMemo(
    () =>
      [...alerts].sort(
        (a, b) =>
          Number(b.overlapsTrip) - Number(a.overlapsTrip) ||
          SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
          (a.onsetUtcMs ?? 0) - (b.onsetUtcMs ?? 0),
      ),
    [alerts],
  );

  const exposure = useMemo(() => {
    const by: Record<1 | 2 | 3, { distM: number; ms: number }> = {
      1: { distM: 0, ms: 0 },
      2: { distM: 0, ms: 0 },
      3: { distM: 0, ms: 0 },
    };
    for (const s of segments) {
      if (s.level === 0) continue;
      by[s.level].distM += Math.max(0, s.endDistM - s.startDistM);
      by[s.level].ms += Math.max(0, s.endUtcMs - s.startUtcMs);
    }
    let peak: { index: number; gustKph: number } | null = null;
    for (const sw of routeWeather?.samples ?? []) {
      const g = sw.wx?.gustKph;
      if (g != null && (!peak || g > peak.gustKph)) peak = { index: sw.sample.index, gustKph: g };
    }
    return { by, peak };
  }, [segments, routeWeather]);

  const tripMs = timeline ? Math.max(1, timeline.arriveUtcMs - timeline.departUtcMs) : 1;
  const ready = !!timeline && !!routeWeather;
  const peakSample = exposure.peak && timeline ? timeline.samples[exposure.peak.index] : null;
  const overlapCount = alerts.filter((a) => a.overlapsTrip).length;

  return (
    <section className="rt-panel rt-hazards" aria-label="Hazards on this departure" aria-busy={loading}>
      <div className="rt-head">
        <h2 className="rt-title">Exposure</h2>
        {ready && loading && <Busy compact>Updating</Busy>}
        {ready && !loading && <span className="rt-label rt-num">leaving {fmtLocal(timeline.departUtcMs, timeline.plan.origin.timezone)}</span>}
      </div>

      {!ready && loading && timeline ? (
        <p className="rt-loading">
          <Busy>Checking the route forecast…</Busy>
        </p>
      ) : !ready ? (
        <p className="rt-empty">
          {timeline ? 'Waiting for the route forecast.' : 'Plot a route to see where the weather gets rough.'}
        </p>
      ) : (
        <>
          <div
            className="rt-exp__bar"
            role="img"
            aria-label={([3, 2, 1] as const)
              .map((l) => `${HAZARD_LABEL[l]} ${fmtDuration(exposure.by[l].ms / 1000)}`)
              .join(', ')}
          >
            {([3, 2, 1] as const).map((l) => (
              <i key={l} style={{ width: `${(exposure.by[l].ms / tripMs) * 100}%`, background: `var(--hz-${l})` }} />
            ))}
          </div>
          <dl className="rt-exp__cells">
            {([3, 2, 1] as const).map((l) => (
              <div key={l} style={{ '--hz': `var(--hz-${l})` } as CSSProperties}>
                <dt className="rt-label">{HAZARD_LABEL[l]}</dt>
                <dd className="rt-num">
                  {exposure.by[l].ms > 0 ? fmtDuration(exposure.by[l].ms / 1000) : 'none'}
                  <span>{exposure.by[l].ms > 0 ? `${mi(exposure.by[l].distM)} mi` : ' '}</span>
                </dd>
              </div>
            ))}
          </dl>

          {exposure.peak && peakSample && (
            <button type="button" className="rt-exp__peak" onClick={() => onSeek(peakSample.etaUtcMs)}>
              <span>
                <span className="rt-label">Peak gust</span>
                <span className="rt-num rt-dim">
                  mi {mi(peakSample.distM)}, {fmtLocal(peakSample.etaUtcMs, tzAtSample(peakSample.index, routeWeather, timeline))}
                </span>
              </span>
              <b className="rt-num">{fmtMph(exposure.peak.gustKph)}</b>
            </button>
          )}
          {routeWeather.missingCount > 0 && (
            <p className="rt-exp__note">
              No forecast for {routeWeather.missingCount} of {routeWeather.samples.length} route points.
            </p>
          )}

          <div className="rt-sub">
            <h3 className="rt-title">Rough segments</h3>
            <span className="rt-label rt-num">{ordered.length}</span>
          </div>
          {ordered.length === 0 && loading ? (
            <p className="rt-loading">
              <Busy>Rechecking the route forecast…</Busy>
            </p>
          ) : ordered.length === 0 ? (
            <p className="rt-empty">
              No rough segments on this departure.
            </p>
          ) : (
            <ul className="rt-hzlist">
              {ordered.map((s) => {
                const tz = tzAtSample(s.startIndex, routeWeather, timeline);
                const target = timeline.samples[s.peakIndex]?.etaUtcMs ?? s.startUtcMs;
                return (
                  <li key={s.id}>
                    <button
                      type="button"
                      className="rt-hz"
                      style={{ '--hz': `var(--hz-${s.level})` } as CSSProperties}
                      onClick={() => onSeek(target)}
                      title="Jump to the worst point of this segment"
                    >
                      <span className="rt-hz__label">{s.label}</span>
                      <span className="rt-hz__level">{HAZARD_LABEL[s.level as HazardLevel]}</span>
                      <span className="rt-hz__meta rt-num">
                        {fmtWindow(s.startUtcMs, s.endUtcMs, tz)}
                        <br />
                        mi {mi(s.startDistM)} to {mi(s.endDistM)}
                      </span>
                      <span className="rt-hz__peaks rt-num">
                        {s.peakGustKph != null && (
                          <span>
                            gust <b style={{ color: 'var(--gust)', fontWeight: 500 }}>{fmtMph(s.peakGustKph)}</b>
                          </span>
                        )}
                        {s.peakWindKph != null && (
                          <span>
                            steady <b style={{ color: 'var(--wind)', fontWeight: 500 }}>{fmtMph(s.peakWindKph)}</b>
                          </span>
                        )}
                        {s.peakPrecipMm != null && s.peakPrecipMm > 0 && (
                          <span>
                            precip <b style={{ color: 'var(--precip)', fontWeight: 500 }}>{fmtPrecip(s.peakPrecipMm)}</b>
                          </span>
                        )}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}

      <div className="rt-sub">
        <h3 className="rt-title">Weather alerts</h3>
        {alerts.length > 0 && (
          <span className="rt-label rt-num">
            {overlapCount} of {alerts.length} during your drive
          </span>
        )}
      </div>
      {sortedAlerts.length === 0 ? (
        <p className="rt-empty">{alertsNote ?? 'No active alerts found along the route.'}</p>
      ) : (
        <>
          <ul className="rt-hzlist">
            {sortedAlerts.map((a) => {
              const first = a.sampleIndices.length ? Math.min(...a.sampleIndices) : -1;
              const sample = first >= 0 ? timeline?.samples[first] : undefined;
              const tz = tzAtSample(Math.max(0, first), routeWeather, timeline);
              const when = fmtRange(a.onsetUtcMs, a.endsUtcMs, tz) || 'no end time given';
              return (
                <li key={a.id} className="rt-alert" data-overlap={a.overlapsTrip}>
                  <div className="rt-alert__top">
                    <span className="rt-alert__event">{a.event}</span>
                    <span className="rt-alert__sev" style={{ '--hz': severityHz(a.severity) } as CSSProperties}>
                      {a.severity}
                    </span>
                  </div>
                  <p className="rt-alert__meta">
                    <span className="rt-alert__when rt-num">
                      {a.overlapsTrip ? 'In effect when you pass: ' : 'Not in effect when you pass: '}
                      {when}
                    </span>
                  </p>
                  <p className="rt-alert__meta" title={a.headline || a.areaDesc}>
                    {a.areaDesc}
                  </p>
                  <div className="rt-alert__actions">
                    {sample && (
                      <button type="button" className="rt-btn" onClick={() => onSeek(sample.etaUtcMs)}>
                        Jump to mi {mi(sample.distM)}
                      </button>
                    )}
                    {a.url && (
                      <a href={a.url} target="_blank" rel="noreferrer">
                        Full alert text
                      </a>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          {alertsNote && <p className="rt-exp__note">{alertsNote}</p>}
        </>
      )}
    </section>
  );
}
