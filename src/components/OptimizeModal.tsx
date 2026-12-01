import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent, ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { AvoidKind, CandidateScore, OptimizeRequest, OptimizeState, TripPlan, TripTimeline } from '../types';
import { DEFAULT_TZ, fmtClock, fmtLocal, localHour, utcMsToWallTime, wallTimeToUtcMs } from '../lib/format';
import { zoneAbbr } from './ui';
import './panels.css';
import './optimize.css';

const STEP_MIN = 30;
const STEP_MS = STEP_MIN * 60_000;
const HOUR = 3600_000;
const SPANS = [12, 24, 48, 72] as const;
const STORE_KEY = 'rt.optimize.v1';
const DEFAULT_AVOID: AvoidKind[] = ['wind', 'ice', 'fog'];

const KINDS: { kind: AvoidKind; name: string; short: string; what: string; color: string; icon: string }[] = [
  {
    kind: 'wind',
    name: 'High wind',
    short: 'Wind',
    what: 'Gusts and crosswinds over RV thresholds',
    color: 'var(--gust)',
    icon: 'M3 8h10a3 3 0 1 0-3-3M3 12h15a3 3 0 1 1-3 3M3 16h7',
  },
  {
    kind: 'rain',
    name: 'Rain',
    short: 'Rain',
    what: 'Steady or heavy rain along the route',
    color: 'var(--precip)',
    icon: 'M8 4l-2 6M14 4l-2 6M20 4l-2 6M11 13l-2 6M17 13l-2 6',
  },
  {
    kind: 'ice',
    name: 'Ice / snow',
    short: 'Ice',
    what: 'Snowfall, freezing rain, and wet roads below freezing',
    color: 'var(--temp)',
    icon: 'M12 3v18M4.2 7.5l15.6 9M19.8 7.5l-15.6 9',
  },
  {
    kind: 'fog',
    name: 'Fog',
    short: 'Fog',
    what: 'Low visibility',
    color: 'var(--text-dim)',
    icon: 'M4 7h16M6 11h14M4 15h13M8 19h10',
  },
  {
    kind: 'nightGrades',
    name: 'Steep grades at night',
    short: 'Grades',
    what: 'Climbs and descents in the dark',
    color: 'var(--accent)',
    icon: 'M2 20l6-10 4 6 2-3 6 7zM17 3a3.6 3.6 0 1 0 4 4.4A3 3 0 0 1 17 3z',
  },
  {
    kind: 'traffic',
    name: 'Traffic',
    short: 'Traffic',
    what: 'Predicted delay for each departure',
    color: 'var(--wind)',
    icon: 'M4 17h16M6 17v-4l1.6-4.5h8.8L18 13v4M6 13h12M8 17v2M16 17v2',
  },
];
const KIND = Object.fromEntries(KINDS.map((k) => [k.kind, k])) as Record<AvoidKind, (typeof KINDS)[number]>;

function KindIcon({ kind, size = 20 }: { kind: AvoidKind; size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={KIND[kind].icon} />
    </svg>
  );
}

function loadPrefs(): { avoid: AvoidKind[]; spanH: number } {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null') as { avoid?: unknown; spanH?: unknown } | null;
    const avoid = Array.isArray(raw?.avoid) ? raw.avoid.filter((k): k is AvoidKind => typeof k === 'string' && k in KIND) : null;
    const spanH = SPANS.find((s) => s === raw?.spanH) ?? 24;
    return { avoid: avoid ?? DEFAULT_AVOID, spanH };
  } catch {
    return { avoid: DEFAULT_AVOID, spanH: 24 };
  }
}
function savePrefs(avoid: AvoidKind[], spanH: number) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ avoid, spanH }));
  } catch {
    /* private mode / storage blocked: the choice just won't be remembered */
  }
}

const fmtScore = (n: number) => (n >= 10 || n === 0 ? String(Math.round(n)) : n.toFixed(1));

function fmtDiff(ms: number): string {
  const min = Math.round(Math.abs(ms) / 60_000);
  if (min === 0) return 'same time as now';
  const h = Math.floor(min / 60);
  const m = min % 60;
  const amount = h >= 48 && m === 0 && h % 24 === 0 ? `${h / 24} days` : `${h > 0 ? `${h} h` : ''}${h > 0 && m > 0 ? ' ' : ''}${m > 0 ? `${m} min` : ''}`;
  return `${amount} ${ms > 0 ? 'later' : 'earlier'}`;
}

const COVERAGE_NOTE: Record<CandidateScore['coverage'], string | null> = {
  full: null,
  partial: "Forecast doesn't cover this whole trip",
  none: 'No forecast for this trip',
};

const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';

export default function OptimizeModal(props: {
  open: boolean;
  onClose: () => void;
  plan: TripPlan;
  timeline: TripTimeline | null;
  originTimezone: string | null;
  /** false when routing has no traffic model; the Traffic option is then disabled with trafficNote shown. */
  trafficAvailable: boolean;
  trafficNote: string | null;
  state: OptimizeState;
  onRun: (req: OptimizeRequest) => void;
  /** Apply a candidate as the trip's departure, with the search's daylight-only setting. The shell closes the modal after this. */
  onApply: (departureUtcMs: number, daylightOnly: boolean) => void;
}) {
  const { open, onClose, plan, timeline, trafficAvailable, trafficNote, state, onRun, onApply } = props;
  const tz = props.originTimezone || plan.origin.timezone || DEFAULT_TZ;
  const titleId = useId();

  const [prefs, setPrefs] = useState(loadPrefs);
  const [wall, setWall] = useState('');
  const [view, setView] = useState<'setup' | 'results'>('setup');
  const [picked, setPicked] = useState<number | null>(null); // candidate index chosen by the user
  const [preview, setPreview] = useState<number | null>(null); // candidate under the pointer / keyboard cursor
  const [nowMs, setNowMs] = useState(0);
  const [daylightOnly, setDaylightOnly] = useState(!!plan.days?.daylightOnly);

  // Reset per open: earliest = now rounded up to the next half hour, in the origin's wall time.
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      const now = Date.now();
      setNowMs(now);
      setWall(utcMsToWallTime(Math.ceil(now / STEP_MS) * STEP_MS, tz));
      setView('setup');
      setDaylightOnly(!!plan.days?.daylightOnly);
      setPicked(null);
      setPreview(null);
    }
  }
  // A finished run flips to the results.
  const [lastStatus, setLastStatus] = useState(state.status);
  if (state.status !== lastStatus) {
    setLastStatus(state.status);
    if (state.status === 'done' && lastStatus === 'running') {
      setView('results');
      setPicked(null);
      setPreview(null);
    }
  }

  const dialog = useRef<HTMLDivElement | null>(null);
  const body = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  // Focus in on open, back out on close; lock page scroll while open.
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialog.current?.focus();
    return () => {
      document.body.style.overflow = prevOverflow;
      if (opener?.isConnected) opener.focus();
    };
  }, [open]);
  // New view: start at the top with focus on the dialog, so screen readers announce the new content.
  useEffect(() => {
    if (!open) return;
    body.current?.scrollTo({ top: 0 });
  }, [open, view]);

  const result = state.result;
  const running = state.status === 'running';

  const avoid = prefs.avoid.filter((k) => k !== 'traffic' || trafficAvailable);
  const startMs = wallTimeToUtcMs(wall, tz);
  const startValid = Number.isFinite(startMs);
  const startPast = startValid && nowMs > 0 && startMs < nowMs - 5 * 60_000;
  const count = Math.floor((prefs.spanH * 60) / STEP_MIN) + 1;
  const blocker = !timeline
    ? 'Plot a route first, then search for a departure.'
    : avoid.length === 0
      ? 'Choose at least one thing to avoid.'
      : !startValid
        ? 'Enter the earliest time you could leave.'
        : startPast
          ? 'The earliest departure is in the past. Move it forward.'
          : null;

  const toggle = (kind: AvoidKind) => {
    const next = prefs.avoid.includes(kind) ? prefs.avoid.filter((k) => k !== kind) : [...prefs.avoid, kind];
    const ordered = KINDS.map((k) => k.kind).filter((k) => next.includes(k));
    setPrefs({ ...prefs, avoid: ordered });
    savePrefs(ordered, prefs.spanH);
  };
  const setSpan = (spanH: number) => {
    setPrefs({ ...prefs, spanH });
    savePrefs(prefs.avoid, spanH);
  };
  const run = () => {
    if (blocker || running) return;
    onRun({ avoid, windowStartUtcMs: startMs, windowEndUtcMs: startMs + prefs.spanH * HOUR, stepMinutes: STEP_MIN, daylightOnly });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== 'Tab' || !dialog.current) return;
    const items = [...dialog.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
    if (items.length === 0) {
      e.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === dialog.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  if (!open) return null;

  /* ---------------------------------------------------------------- views */

  const setup = (
    <>
      <div className="rt-opt__body" ref={body}>
        <p className="rt-opt__lede">
          Compares departure times against the forecast.
          {timeline && (
            <>
              {' '}
              Current departure: <b className="rt-num">{fmtLocal(plan.departureUtcMs, tz)}</b>.
            </>
          )}
        </p>

        <fieldset className="rt-opt__group" disabled={running}>
          <legend className="rt-label">Avoid</legend>
          <div className="rt-opt__tiles">
            {KINDS.map((k) => {
              const off = k.kind === 'traffic' && !trafficAvailable;
              const on = !off && prefs.avoid.includes(k.kind);
              return (
                <button
                  key={k.kind}
                  type="button"
                  className="rt-opt__tile"
                  aria-pressed={on}
                  disabled={off}
                  style={{ '--key': k.color } as CSSProperties}
                  onClick={() => toggle(k.kind)}
                >
                  <span className="rt-opt__tileicon">
                    <KindIcon kind={k.kind} size={22} />
                  </span>
                  <span className="rt-opt__tilename">{k.name}</span>
                  <span className="rt-opt__tilewhat">
                    {off ? (trafficNote ?? 'Needs a routing provider that predicts traffic.') : k.what}
                  </span>
                  <span className="rt-opt__check" aria-hidden="true">
                    {on && (
                      <svg viewBox="0 0 12 12" width="10" height="10">
                        <path d="M2 6.5l2.6 2.6L10 3.4" fill="none" stroke="currentColor" strokeWidth="2" />
                      </svg>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </fieldset>

        <fieldset className="rt-opt__group" disabled={running}>
          <legend className="rt-label">Search window</legend>
          <div className="rt-opt__window">
            <label className="rt-opt__field">
              <span>Earliest you could leave</span>
              <span className="rt-opt__when">
                <input
                  className="rt-input rt-num"
                  type="datetime-local"
                  value={wall}
                  step={STEP_MIN * 60}
                  onChange={(e) => setWall(e.target.value)}
                />
                <span className="rt-trip__zone rt-num" title={`Time zone at the start point: ${tz}`}>
                  {zoneAbbr(startValid ? startMs : plan.departureUtcMs, tz)}
                </span>
              </span>
            </label>
            <div className="rt-opt__field">
              <span id={`${titleId}-span`}>Look ahead</span>
              <div className="rt-opt__spans" role="group" aria-labelledby={`${titleId}-span`}>
                {SPANS.map((s) => (
                  <button key={s} type="button" className="rt-num" aria-pressed={prefs.spanH === s} onClick={() => setSpan(s)}>
                    {s} h
                  </button>
                ))}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="rt-btn rt-trip__daylight rt-opt__daylight"
            aria-pressed={daylightOnly}
            onClick={() => setDaylightOnly((d) => !d)}
          >
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <circle cx="8" cy="8" r="3.2" fill="none" stroke="currentColor" strokeWidth="1.5" />
              <path
                d="M8 1v2M8 13v2M1 8h2M13 8h2M3.1 3.1l1.4 1.4M11.5 11.5l1.4 1.4M3.1 12.9l1.4-1.4M11.5 4.5l1.4-1.4"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
            Drive in daylight only
            <span className="rt-opt__daylighthint">
              {daylightOnly ? 'Departures in the dark wait for first light' : 'Drives day and night'}
            </span>
          </button>
          <p className="rt-opt__count">
            <b className="rt-num">{count}</b> departure times, one every {STEP_MIN} min
            {startValid && (
              <>
                , from <span className="rt-num">{fmtLocal(startMs, tz, false)}</span> to{' '}
                <span className="rt-num">{fmtLocal(startMs + prefs.spanH * HOUR, tz)}</span>
              </>
            )}
            .
          </p>
        </fieldset>

        {result && !running && (
          <button type="button" className="rt-opt__link" onClick={() => setView('results')}>
            Show the last results (searched {fmtClock(result.computedAtMs, tz)})
          </button>
        )}
      </div>

      <div className="rt-opt__foot">
        <div className="rt-opt__status" aria-live="polite">
          {running ? (
            <span className="rt-opt__progress">
              <span className="rt-spinner" aria-hidden="true" />
              {state.progress ?? 'Searching'}
            </span>
          ) : state.status === 'error' && state.error ? (
            <span className="rt-opt__err" role="alert">
              {state.error}
            </span>
          ) : (
            blocker && <span className="rt-dim">{blocker}</span>
          )}
        </div>
        <button type="button" className="rt-btn rt-btn--primary rt-opt__go" disabled={!!blocker || running} aria-busy={running} onClick={run}>
          {running ? 'Searching' : 'Find best departure'}
        </button>
      </div>
    </>
  );

  let content: ReactNode = setup;
  if (view === 'results' && result && result.candidates.length > 0) {
    content = (
      <Results
        result={result}
        tz={tz}
        bodyRef={body}
        picked={picked}
        preview={preview}
        onPick={setPicked}
        onPreview={setPreview}
        onApply={onApply}
        planDaylight={!!plan.days?.daylightOnly}
        onClose={onClose}
        onBack={() => setView('setup')}
      />
    );
  } else if (view === 'results') {
    content = (
      <>
        <div className="rt-opt__body" ref={body}>
          <p className="rt-empty">The search returned no departure times to compare.</p>
        </div>
        <div className="rt-opt__foot">
          <button type="button" className="rt-btn rt-opt__go" onClick={() => setView('setup')}>
            Change what to avoid
          </button>
        </div>
      </>
    );
  }

  return createPortal(
    <div
      className="rt-opt__backdrop"
      data-rt-modal=""
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="rt-panel rt-opt"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        ref={dialog}
        onKeyDown={onKeyDown}
      >
        <header className="rt-opt__head">
          <h2 className="rt-title" id={titleId}>
            Find best departure
          </h2>
          <button type="button" className="rt-opt__close" aria-label="Close" onClick={onClose}>
            <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
              <path d="M2 2l10 10M12 2L2 12" stroke="currentColor" strokeWidth="1.8" fill="none" />
            </svg>
          </button>
        </header>
        {content}
      </div>
    </div>,
    document.body,
  );
}

/* ----------------------------------------------------------------- results */

function Breakdown(props: { c: CandidateScore; kinds: AvoidKind[]; unavailable: Partial<Record<AvoidKind, string>> }) {
  const { c, kinds, unavailable } = props;
  return (
    <ul className="rt-opt__kinds">
      {kinds.map((k) => {
        const s = c.byKind[k];
        const why = unavailable[k];
        return (
          <li key={k} style={{ '--key': KIND[k].color } as CSSProperties} data-clear={!!s && s.penalty === 0} data-off={!s}>
            <span className="rt-opt__kindicon">
              <KindIcon kind={k} size={16} />
            </span>
            <span className="rt-opt__kindname">{KIND[k].name}</span>
            <span className="rt-opt__kinddetail">
              {s ? s.detail : `Not scored: ${why ?? 'no data for this departure'}`}
              {s && why && <em> ({why})</em>}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function Results(props: {
  result: NonNullable<OptimizeState['result']>;
  tz: string;
  bodyRef: RefObject<HTMLDivElement | null>;
  picked: number | null;
  preview: number | null;
  onPick: (i: number | null) => void;
  onPreview: (i: number | null) => void;
  onApply: (departureUtcMs: number, daylightOnly: boolean) => void;
  /** The trip's own daylight-only setting, to tell when applying a result changes it. */
  planDaylight: boolean;
  onClose: () => void;
  onBack: () => void;
}) {
  const { result, tz, picked, preview, onPick, onPreview, onApply, onClose, onBack } = props;
  const { candidates, ranked, current, request, unavailable } = result;
  const kinds = request.avoid;
  const n = candidates.length;
  const daylight = !!request.daylightOnly;
  const changesDaylight = daylight !== props.planDaylight;
  const daylightNote = changesDaylight ? (daylight ? ', daylight only' : ', day and night') : '';

  const bestIdx = ranked[0] ?? 0;
  const best = candidates[bestIdx];
  // Index of the current departure inside the window, if it is one of the candidates.
  const currentIdx = candidates.findIndex((c) => Math.abs(c.departureUtcMs - current.departureUtcMs) < 60_000);
  // Only recommend a change when it actually beats what is already set.
  const improves =
    best.coverage === 'full' && current.coverage !== 'full'
      ? true
      : best.coverage !== 'full' && current.coverage === 'full'
        ? false
        : best.total < current.total - 1e-6;
  const selIdx = picked ?? (improves ? bestIdx : currentIdx >= 0 ? currentIdx : bestIdx);
  const sel = candidates[selIdx];
  const selIsCurrent = Math.abs(sel.departureUtcMs - current.departureUtcMs) < 60_000;
  const shownIdx = preview ?? selIdx;
  const shown = candidates[shownIdx];

  const maxTotal = Math.max(1e-9, ...candidates.map((c) => c.total), current.total);
  const pct = (i: number) => `${((i + 0.5) / n) * 100}%`;

  const ticks = useMemo(() => {
    const out: { i: number; label: string; day: boolean }[] = [];
    const spanH = (candidates[n - 1].departureUtcMs - candidates[0].departureUtcMs) / HOUR;
    const every = spanH > 48 ? 12 : spanH > 24 ? 6 : spanH > 12 ? 3 : 2;
    candidates.forEach((c, i) => {
      const lh = localHour(c.departureUtcMs, tz);
      if (Math.abs(lh - Math.round(lh)) > 0.01) return;
      const hour = Math.round(lh) % 24;
      if (hour === 0) out.push({ i, label: fmtLocal(c.departureUtcMs, tz, false).split(' ')[0], day: true });
      else if (hour % every === 0) out.push({ i, label: fmtClock(c.departureUtcMs, tz).replace(':00', ''), day: false });
    });
    return out;
  }, [candidates, n, tz]);

  const chart = useRef<HTMLDivElement | null>(null);
  const indexAt = (clientX: number) => {
    const r = chart.current!.getBoundingClientRect();
    return Math.min(n - 1, Math.max(0, Math.floor(((clientX - r.left) / Math.max(1, r.width)) * n)));
  };
  const down = useRef(false);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    down.current = true;
    onPick(indexAt(e.clientX));
    onPreview(null);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const i = indexAt(e.clientX);
    if (e.pointerType === 'touch' || down.current) {
      if (down.current) onPick(i);
    } else onPreview(i);
  };
  const onPointerEnd = () => {
    down.current = false;
  };
  const onChartKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = preview ?? selIdx;
    let next = at;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = at - 1;
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = at + 1;
    else if (e.key === 'PageDown') next = at - 6;
    else if (e.key === 'PageUp') next = at + 6;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = n - 1;
    else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onPick(at);
      onPreview(null);
      return;
    } else return;
    e.preventDefault();
    onPreview(Math.min(n - 1, Math.max(0, next)));
  };

  const describe = (c: CandidateScore) =>
    `${fmtLocal(c.departureUtcMs, tz)}, score ${fmtScore(c.total)}${COVERAGE_NOTE[c.coverage] ? `, ${COVERAGE_NOTE[c.coverage]}` : ''}`;

  const top = ranked.slice(0, 5);
  const usedKinds = kinds.filter((k) => candidates.some((c) => (c.byKind[k]?.penalty ?? 0) > 0));

  return (
    <>
      <div className="rt-opt__body" ref={props.bodyRef}>
        {/* verdict */}
        <section className="rt-opt__hero" aria-live="polite">
          <p className="rt-label rt-opt__verdict" data-good={improves && selIdx === bestIdx}>
            {selIdx === bestIdx && improves
              ? 'Best departure found'
              : selIsCurrent && !improves && picked == null
                ? 'Your current departure is already the best in this window'
                : selIsCurrent
                  ? 'Your current departure'
                  : selIdx === bestIdx
                    ? 'Lowest score in this window'
                    : 'Your pick'}
          </p>
          <p className="rt-opt__when-big rt-num">
            {fmtLocal(sel.departureUtcMs, tz)}
            <span className="rt-opt__arrive">
              arrive {fmtLocal(sel.arriveUtcMs, tz)}
              {sel.nights ? `, ${sel.nights} ${sel.nights === 1 ? 'night' : 'nights'}` : ''}
            </span>
          </p>
          {sel.rollsUtcMs != null && (
            <p className="rt-opt__small rt-num">Waits for first light; on the road at {fmtClock(sel.rollsUtcMs, tz)}.</p>
          )}
          <p className="rt-opt__compare">
            {!selIsCurrent && <b>{fmtDiff(sel.departureUtcMs - current.departureUtcMs)}. </b>}
            Score <b className="rt-num">{fmtScore(sel.total)}</b>
            {!selIsCurrent && (
              <>
                {' '}
                against <b className="rt-num">{fmtScore(current.total)}</b> for your current departure
              </>
            )}
          </p>
          {COVERAGE_NOTE[sel.coverage] && <p className="rt-opt__flag">{COVERAGE_NOTE[sel.coverage]}.</p>}
          <Breakdown c={sel} kinds={kinds} unavailable={unavailable} />
        </section>

        {/* strip chart */}
        <section className="rt-opt__section">
          <div className="rt-opt__sechead">
            <h3 className="rt-label">Every departure in the window</h3>
            <span className="rt-opt__hint">shorter bar = less to avoid</span>
          </div>
          <div className="rt-opt__marks" aria-hidden="true">
            {currentIdx >= 0 && (
              <span className="rt-opt__mark" style={{ left: pct(currentIdx) }}>
                Current
              </span>
            )}
            {improves && bestIdx !== currentIdx && (
              <span className="rt-opt__mark is-best" style={{ left: pct(bestIdx) }}>
                Best
              </span>
            )}
          </div>
          <div
            ref={chart}
            className="rt-opt__chart"
            role="slider"
            tabIndex={0}
            aria-label="Departure times in the window. Arrow keys compare, Enter chooses."
            aria-valuemin={0}
            aria-valuemax={n - 1}
            aria-valuenow={shownIdx}
            aria-valuetext={describe(shown)}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerEnd}
            onPointerCancel={onPointerEnd}
            onPointerLeave={() => {
              down.current = false;
              onPreview(null);
            }}
            onKeyDown={onChartKey}
            onBlur={() => onPreview(null)}
          >
            {candidates.map((c, i) => (
              <span
                key={c.departureUtcMs}
                className="rt-opt__col"
                data-sel={i === selIdx}
                data-preview={i === shownIdx && i !== selIdx}
                data-best={i === bestIdx && improves}
                data-now={i === currentIdx}
                data-coverage={c.coverage}
              >
                <span className="rt-opt__bar" style={{ height: c.coverage === 'none' ? '100%' : `${Math.max(3, (c.total / maxTotal) * 100)}%` }}>
                  {c.coverage !== 'none' &&
                    kinds.map((k) => {
                      const p = c.byKind[k]?.penalty ?? 0;
                      return p > 0 ? <i key={k} style={{ flexGrow: p, background: KIND[k].color }} /> : null;
                    })}
                </span>
              </span>
            ))}
          </div>
          <div className="rt-opt__axis rt-num" aria-hidden="true">
            {ticks.map((t) => (
              <span key={t.i} className={t.day ? 'is-day' : undefined} style={{ left: `${(t.i / n) * 100}%` }}>
                {t.label}
              </span>
            ))}
          </div>
          <div className="rt-opt__legend">
            {usedKinds.map((k) => (
              <span key={k} style={{ '--key': KIND[k].color } as CSSProperties}>
                {KIND[k].name}
              </span>
            ))}
            {candidates.some((c) => c.coverage !== 'full') && <span className="is-hatch">Forecast doesn't cover the whole trip</span>}
          </div>
          <div className="rt-opt__detail" data-preview={shownIdx !== selIdx}>
            <span className="rt-num">
              <b>{fmtLocal(shown.departureUtcMs, tz)}</b>
              <span className="rt-dim"> score </span>
              <b>{fmtScore(shown.total)}</b>
            </span>
            <span className="rt-opt__chips">
              {kinds.map((k) => {
                const s = shown.byKind[k];
                return (
                  <span key={k} data-clear={!s || s.penalty === 0} title={s?.detail}>
                    {KIND[k].short} <b className="rt-num">{s ? `${Math.round(s.minutes)} min` : 'n/a'}</b>
                  </span>
                );
              })}
              {COVERAGE_NOTE[shown.coverage] && <span className="is-flag">{COVERAGE_NOTE[shown.coverage]}</span>}
            </span>
          </div>
          {currentIdx < 0 && (
            <p className="rt-opt__small">Current departure is outside this window.</p>
          )}
        </section>

        {/* ranked list */}
        <section className="rt-opt__section">
          <div className="rt-opt__sechead">
            <h3 className="rt-label">Top departures</h3>
          </div>
          <ol className="rt-opt__ranked">
            {top.map((idx, rank) => {
              const c = candidates[idx];
              return (
                <li key={idx}>
                  <button type="button" className="rt-opt__row" aria-pressed={idx === selIdx} onClick={() => onPick(idx)}>
                    <span className="rt-opt__rank rt-num">{rank + 1}</span>
                    <span className="rt-opt__rowwhen">
                      <b className="rt-num">{fmtLocal(c.departureUtcMs, tz)}</b>
                      <span>
                        {fmtDiff(c.departureUtcMs - current.departureUtcMs)}
                        {COVERAGE_NOTE[c.coverage] && <em>. {COVERAGE_NOTE[c.coverage]}</em>}
                      </span>
                    </span>
                    <span className="rt-opt__rowscore rt-num">
                      {fmtScore(c.total)}
                      <span className="rt-opt__meter" aria-hidden="true">
                        <i style={{ width: `${Math.max(2, (c.total / maxTotal) * 100)}%` }} />
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        </section>

        {/* current, for comparison */}
        <section className="rt-opt__section rt-opt__current">
          <div className="rt-opt__sechead">
            <h3 className="rt-label">Your current departure</h3>
            <span className="rt-num">
              {fmtLocal(current.departureUtcMs, tz)}, score <b>{fmtScore(current.total)}</b>
            </span>
          </div>
          {COVERAGE_NOTE[current.coverage] && <p className="rt-opt__flag">{COVERAGE_NOTE[current.coverage]}.</p>}
          <Breakdown c={current} kinds={kinds} unavailable={unavailable} />
        </section>

        <p className="rt-opt__small">
          Score: minutes of rough conditions, weighted by severity. Lower is better.
          {result.notes[0] && ` ${result.notes[0]}`}
        </p>
        <p className="rt-opt__small rt-num">Searched {fmtLocal(result.computedAtMs, tz)}.</p>
      </div>

      <div className="rt-opt__foot">
        <button type="button" className="rt-opt__link" onClick={onBack}>
          Change what to avoid
        </button>
        {selIsCurrent ? (
          <button
            type="button"
            className="rt-btn rt-btn--primary rt-opt__go"
            onClick={() => (changesDaylight ? onApply(sel.departureUtcMs, daylight) : onClose())}
          >
            Keep current departure{daylightNote}
          </button>
        ) : (
          <button type="button" className="rt-btn rt-btn--primary rt-opt__go" onClick={() => onApply(sel.departureUtcMs, daylight)}>
            Use this departure{daylightNote}
            <span className="rt-num rt-opt__gowhen">{fmtLocal(sel.departureUtcMs, tz, false)}</span>
          </button>
        )}
      </div>
    </>
  );
}
