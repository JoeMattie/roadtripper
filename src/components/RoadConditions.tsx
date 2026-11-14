import { useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import type { RoadCamera, RoadConditionsResult, RoadEvent, RoadEventKind, RoadSourceStatus, TripTimeline } from '../types';
import { DEFAULT_TZ, fmtLocal, miles } from '../lib/format';
import { fmtAge, fmtRange } from './ui';
import './panels.css';
import './roads.css';

const KIND: Record<RoadEventKind, { label: string; icon: string }> = {
  closure: { label: 'Closure', icon: 'M8 1.5a6.5 6.5 0 1 0 0 13a6.5 6.5 0 0 0 0-13zM4 8h8' },
  chainControl: { label: 'Chain control', icon: 'M2 8a3 3 0 0 1 3-3h1.5a3 3 0 0 1 0 6H5a3 3 0 0 1-3-3zM9.5 5H11a3 3 0 0 1 0 6H9.5a3 3 0 0 1 0-6z' },
  laneClosure: { label: 'Lane closure', icon: 'M3 2v12M8 2v4M8 10v4M13 2v5M11 9.5l4 4M15 9.5l-4 4' },
  incident: { label: 'Incident', icon: 'M8 1.5L14.5 8L8 14.5L1.5 8zM8 5v3.5M8 10.8v.4' },
  roadwork: { label: 'Roadwork', icon: 'M6.2 2.5h3.6l3 10H3.2zM1.5 12.5h13M5 6.5h6M4.2 9.5h7.6' },
  sign: { label: 'Road sign', icon: 'M2 3h12v7H2zM8 10v4.5M5 14.5h6M4.5 6.5h7' },
  roadWeather: { label: 'Road weather', icon: 'M8 1.5v13M2.4 4.8l11.2 6.4M13.6 4.8L2.4 11.2' },
  other: { label: 'Notice', icon: 'M8 1.5a6.5 6.5 0 1 0 0 13a6.5 6.5 0 0 0 0-13zM8 7v4M8 4.6v.4' },
};
const SEVERITY_WORD: Record<RoadEvent['severity'], string> = { closed: 'Closed', major: 'Major', minor: 'Minor', info: 'Info' };
const SEVERITY_VAR: Record<RoadEvent['severity'], string> = {
  closed: 'var(--hz-3)',
  major: 'var(--hz-2)',
  minor: 'var(--hz-1)',
  info: 'var(--hz-0)',
};
const SOURCE_STATUS: Record<RoadSourceStatus['status'], string> = {
  ok: 'Loaded',
  partial: 'Partial',
  unavailable: 'Unavailable',
  needsKey: 'Needs a key',
  notOnRoute: 'Not on this route',
};

function KindGlyph({ kind }: { kind: RoadEventKind }) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={KIND[kind].icon} />
    </svg>
  );
}

/** Whether this is something to plan around even though it has no schedule. */
const isBlocking = (e: RoadEvent) => e.kind === 'closure' || e.kind === 'chainControl' || e.severity === 'closed' || e.severity === 'major';

/** The time semantics, in plain words. This is the part people misread, so every row says it outright. */
function timing(e: RoadEvent, tz: string, now: number): { lead: string; rest: string; tone: 'active' | 'now' | 'inactive' } {
  const eta = fmtLocal(e.etaUtcMs, tz);
  const window = fmtRange(e.startUtcMs, e.endUtcMs, tz, now);
  if (e.activeAtEta === true) {
    return { lead: 'In effect when you pass', rest: `${window ? `: ${window}` : ''}. You pass at ${eta}.`, tone: 'active' };
  }
  if (e.activeAtEta === false) {
    const lead =
      e.endUtcMs != null && e.endUtcMs < e.etaUtcMs
        ? 'Ends before you arrive'
        : e.startUtcMs != null && e.startUtcMs > e.etaUtcMs
          ? 'Starts after you pass'
          : 'Not in effect when you pass';
    return { lead, rest: `${window ? `: ${window}` : ''}. You pass at ${eta}.`, tone: 'inactive' };
  }
  return { lead: e.updatedUtcMs != null ? `Reported ${fmtAge(e.updatedUtcMs, now)}` : 'Reported now', rest: `. You pass at ${eta}.`, tone: 'now' };
}

function Row(props: { e: RoadEvent; tz: string; now: number; sourceLabel: string; onSeek: (tMs: number) => void }) {
  const { e, tz, now, sourceLabel, onSeek } = props;
  const [open, setOpen] = useState(false);
  const t = timing(e, tz, now);
  const where = [[e.road, e.direction].filter(Boolean).join(' '), `mi ${Math.round(miles(e.distM)).toLocaleString('en-US')}`]
    .filter(Boolean)
    .join(', ');
  return (
    <li className="rt-road" data-sev={e.severity} data-tone={t.tone} style={{ '--hz': SEVERITY_VAR[e.severity] } as CSSProperties}>
      <button type="button" className="rt-road__main" onClick={() => onSeek(e.etaUtcMs)} title="Jump to when you pass this point">
        <span className="rt-road__glyph">
          <KindGlyph kind={e.kind} />
        </span>
        <span className="rt-road__kind">
          {KIND[e.kind].label}
          {(e.severity === 'closed' || e.severity === 'major') && <b className="rt-road__sev">{SEVERITY_WORD[e.severity]}</b>}
        </span>
        <span className="rt-road__title">{e.title}</span>
        <span className="rt-road__where rt-num">{where}</span>
        <span className="rt-road__when">
          <b>{t.lead}</b>
          {t.rest}
        </span>
      </button>
      <div className="rt-road__foot">
        {e.description && (
          <button type="button" className="rt-road__more" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {open ? 'Hide details' : 'Details'}
          </button>
        )}
        <span className="rt-road__src">{sourceLabel}</span>
        {e.url && (
          <a href={e.url} target="_blank" rel="noreferrer">
            Open source page
          </a>
        )}
      </div>
      {open && e.description && <p className="rt-road__desc">{e.description}</p>}
    </li>
  );
}

export default function RoadConditions(props: {
  result: RoadConditionsResult | null;
  loading: boolean;
  timeline: TripTimeline | null;
  onSeek: (tMs: number) => void;
  /** Traffic cameras on the route. With onOpenCamera, adds a one-line shortcut into the camera viewer. */
  cameras?: RoadCamera[];
  onOpenCamera?: (cameraId: string) => void;
  /** Trip clock; enables "nearest to clock". */
  simTimeMs?: number;
}) {
  const { result, loading, timeline, onSeek, cameras, onOpenCamera, simTimeMs } = props;
  const nearestCamera =
    cameras && cameras.length > 0 && simTimeMs != null
      ? cameras.reduce((best, c) => (Math.abs(c.etaUtcMs - simTimeMs) < Math.abs(best.etaUtcMs - simTimeMs) ? c : best))
      : null;
  const [showAll, setShowAll] = useState(false);
  const [now] = useState(() => Date.now());
  const tz = timeline?.plan.origin.timezone || DEFAULT_TZ;

  const groups = useMemo(() => {
    const events = [...(result?.events ?? [])].sort((a, b) => a.distM - b.distM);
    return {
      total: events.length,
      active: events.filter((e) => e.activeAtEta === true),
      nowKey: events.filter((e) => e.activeAtEta === null && isBlocking(e)),
      nowOther: events.filter((e) => e.activeAtEta === null && !isBlocking(e)),
      inactive: events.filter((e) => e.activeAtEta === false),
    };
  }, [result]);
  const hidden = groups.nowOther.length + groups.inactive.length;
  const labels = useMemo(() => new Map(result?.sources.map((s) => [s.id, s.label])), [result]);
  const fetched = result?.sources.reduce<number | null>((m, s) => (s.fetchedAtMs != null && (m == null || s.fetchedAtMs < m) ? s.fetchedAtMs : m), null);
  const attributions = [...new Set(result?.sources.map((s) => s.attribution).filter(Boolean))];
  const problems = result?.sources.filter((s) => s.status !== 'ok' && s.status !== 'notOnRoute') ?? [];

  const section = (title: string, hint: string, list: RoadEvent[]) =>
    list.length > 0 && (
      <>
        <div className="rt-sub rt-road__group">
          <h3 className="rt-label">{title}</h3>
          <span className="rt-label rt-num">{list.length}</span>
        </div>
        {hint && <p className="rt-road__hint">{hint}</p>}
        <ul className="rt-hzlist">
          {list.map((e) => (
            <Row key={e.id} e={e} tz={tz} now={now} sourceLabel={labels.get(e.source) ?? e.source} onSeek={onSeek} />
          ))}
        </ul>
      </>
    );

  return (
    <section className="rt-panel rt-roads" aria-label="Road conditions">
      <div className="rt-head">
        <h2 className="rt-title">Road conditions</h2>
        {loading ? (
          <span className="rt-roads__busy">
            <span className="rt-spinner" aria-hidden="true" />
            Checking
          </span>
        ) : (
          result && groups.total > 0 && <span className="rt-label rt-num">{groups.total} on route</span>
        )}
      </div>

      {!result ? (
        <p className="rt-empty">
          {loading
            ? 'Checking Caltrans and ODOT…'
            : timeline
              ? 'Road conditions are not loaded.'
              : 'Plot a route to check road conditions.'}
        </p>
      ) : (
        <>
          {groups.total === 0 ? (
            <p className="rt-empty">
              Nothing reported along the route{problems.length > 0 ? ' by the sources that loaded.' : '.'}
            </p>
          ) : (
            <>
              {groups.active.length + groups.nowKey.length === 0 && (
                <p className="rt-empty">
                  No closures or controls affecting your drive.
                </p>
              )}
              {section('In effect when you pass', '', groups.active)}
              {section(
                'Closures and controls reported now',
                '',
                groups.nowKey,
              )}
              {showAll && section('Other conditions reported now', '', groups.nowOther)}
              {showAll && section('Scheduled, but not when you pass', '', groups.inactive)}
              {hidden > 0 && (
                <button type="button" className="rt-btn rt-roads__all" aria-expanded={showAll} onClick={() => setShowAll((s) => !s)}>
                  {showAll ? 'Show only what affects you' : `Show all ${groups.total}`}
                </button>
              )}
            </>
          )}

          {cameras && cameras.length > 0 && onOpenCamera && (
            <p className="rt-roads__cams">
              <span>
                <b className="rt-num">{cameras.length}</b> traffic cameras on this route
              </span>
              <span className="rt-roads__camlinks">
                <button type="button" className="rt-road__more" onClick={() => onOpenCamera(cameras[0].id)}>
                  View first
                </button>
                {nearestCamera && (
                  <button type="button" className="rt-road__more" onClick={() => onOpenCamera(nearestCamera.id)}>
                    Nearest to clock
                  </button>
                )}
              </span>
            </p>
          )}

          <ul className="rt-roads__sources">
            {result.sources.map((s) => (
              <li key={s.id} data-status={s.status}>
                <span className="rt-roads__srcname">{s.label}</span>
                <span className="rt-roads__srcstatus">{SOURCE_STATUS[s.status]}</span>
                {(s.note || s.fetchedAtMs != null) && (
                  <span className="rt-roads__srcnote">
                    {s.note}
                    {s.fetchedAtMs != null && <span className="rt-num"> Fetched {fmtAge(s.fetchedAtMs, now)}.</span>}
                  </span>
                )}
              </li>
            ))}
          </ul>
          {fetched != null && <p className="rt-exp__note rt-num">Updated {fmtLocal(fetched, tz)}.</p>}
          {attributions.length > 0 && <p className="rt-exp__note rt-faint">{attributions.join(' ')}</p>}
        </>
      )}
    </section>
  );
}
