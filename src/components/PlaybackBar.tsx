import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import type { LiveState, TripTimeline, VehicleState } from '../types';
import { DEFAULT_TZ, fmtClock, fmtDay, fmtDuration, fmtLocal, localHour, miles, mph } from '../lib/format';
import { stopPhrase, tripScale, zoneAbbr } from './ui';
import './panels.css';
import './dock.css';

const LOCKED_TITLE = 'Live tracking is on';
const STEP_MS = 5 * 60_000;
const BIG_STEP_MS = 30 * 60_000;

/** 600 -> "10 min/s", 3600 -> "1 h/s". */
function rateLabel(rate: number): string {
  if (rate >= 3600) {
    const h = rate / 3600;
    return `${Number.isInteger(h) ? h : h.toFixed(1)} h/s`;
  }
  if (rate >= 60) return `${Math.round(rate / 60)} min/s`;
  return `${Math.round(rate)} s/s`;
}

function isTextEntry(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true;
  if (el instanceof HTMLInputElement) return !['range', 'checkbox', 'radio', 'button', 'submit'].includes(el.type);
  return false;
}

/** Elements where Space already means "activate this". */
function ownsSpace(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el instanceof HTMLInputElement) return el.type !== 'range';
  return !!el.closest('button, a[href], summary, [role="button"], [role="option"]');
}

export default function PlaybackBar(props: {
  timeline: TripTimeline | null;
  vehicle: VehicleState | null;
  timezone: string | null;
  playing: boolean;
  rate: number;
  rates: number[];
  onPlayPause: () => void;
  onRate: (rate: number) => void;
  onSeek: (tMs: number) => void;
  onRestart: () => void;
  departureUtcMs: number;
  originTimezone: string | null;
  /** final=false while dragging (preview), final=true on release / keyboard commit. */
  onDepartureChange: (departureUtcMs: number, final: boolean) => void;
  /** Opens the "Find best departure" dialog. The buttons render only when this is provided. */
  onOptimize?: () => void;
  /** Live GPS tracking. While locating or tracking, the clock is real time and the shell owns the schedule. */
  live?: LiveState;
  /** false hides the Live control entirely. */
  liveSupported?: boolean;
  onLiveToggle?: () => void;
}) {
  const { timeline, vehicle, timezone, playing, rate, rates, onPlayPause, onRate, onSeek, onRestart } = props;
  const liveState = props.live;
  const showLive = !!props.onLiveToggle && props.liveSupported !== false && !!liveState;
  /** Locating or tracking: transport, scrubber, and departure controls are locked. */
  const locked = showLive && (liveState.status === 'locating' || liveState.status === 'tracking');
  const liveFailed = showLive && (liveState.status === 'denied' || liveState.status === 'unavailable');
  let liveText: string | null = null;
  let liveDetail: string | null = null;
  if (showLive && liveState.status === 'locating') liveText = 'Finding you';
  else if (showLive && liveState.status === 'tracking') {
    if (liveState.onRoute) {
      liveText = 'Live';
      if (liveState.fix?.speedMps != null) liveDetail = `${Math.round(liveState.fix.speedMps * 2.236936)} mph`;
    } else {
      liveText = 'Off route';
      if (liveState.offRouteM != null) {
        const off = miles(liveState.offRouteM);
        liveDetail = `${off < 10 ? off.toFixed(1) : Math.round(off)} mi`;
      }
    }
  }

  const tz = timezone || timeline?.plan.origin.timezone || DEFAULT_TZ;
  const depart = timeline?.departUtcMs ?? 0;
  const arrive = timeline?.arriveUtcMs ?? 0;
  const t = vehicle ? Math.min(arrive, Math.max(depart, vehicle.tMs)) : depart;
  // Same axis as the route chart under it: nights squeezed, so thumb and playhead line up.
  const scale = useMemo(() => (timeline ? tripScale(timeline) : null), [timeline]);
  const SCRUB_STEPS = 10_000;
  const ready = !!timeline && !!vehicle;

  // Keyboard: Space toggles play, Left/Right step the clock (Shift for a bigger step).
  const keys = useRef({ t, depart, arrive, ready: ready && !locked, onPlayPause, onSeek });
  useEffect(() => {
    keys.current = { t, depart, arrive, ready: ready && !locked, onPlayPause, onSeek };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = keys.current;
      if (!s.ready || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTextEntry(e.target)) return;
      if (document.querySelector('[data-rt-modal]')) return; // a dialog is open: keys belong to it
      // Controls that handle their own arrows / Space (the departure slider).
      if (e.target instanceof Element && e.target.closest('[data-rt-own-keys]')) return;
      if (e.key === ' ' || e.code === 'Space') {
        if (ownsSpace(e.target)) return;
        e.preventDefault();
        s.onPlayPause();
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault(); // also stops the native range step, so the scrubber steps the same amount
        const step = (e.shiftKey ? BIG_STEP_MS : STEP_MS) * (e.key === 'ArrowLeft' ? -1 : 1);
        s.onSeek(Math.min(s.arrive, Math.max(s.depart, s.t + step)));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  let phase = 'No route yet';
  let phaseTone = 'idle';
  if (vehicle) {
    phaseTone = vehicle.phase;
    if (vehicle.phase === 'before') phase = 'Before departure';
    else if (vehicle.phase === 'driving') phase = 'Driving';
    else if (vehicle.phase === 'stopped') phase = vehicle.stoppedAt ? stopPhrase(vehicle.stoppedAt) : 'Stopped';
    else phase = 'Arrived';
  }
  // Narrow layout has no room for the status readout; fold anything other than "driving" into the day label.
  const phaseMini = !vehicle
    ? null
    : vehicle.phase === 'before'
      ? 'Not left yet'
      : vehicle.phase === 'stopped'
        ? vehicle.stoppedAt?.overnight
          ? `Night ${vehicle.stoppedAt.overnight.night}`
          : 'Stopped'
        : vehicle.phase === 'arrived'
          ? 'Arrived'
          : null;
  const speed = vehicle && vehicle.phase === 'driving' ? mph(vehicle.speedKph) : null;

  return (
    <section className="rt-panel rt-play" aria-label="Playback">
     <div className="rt-play__in">
      <div className="rt-play__row">
        <div className="rt-play__transport" data-live={showLive ? (locked ? 'on' : 'off') : undefined}>
          {showLive && (
            <button
              type="button"
              className="rt-play__live"
              aria-pressed={locked}
              data-status={liveState.status}
              aria-label={locked ? 'Live GPS tracking is on. Turn off.' : 'Follow my GPS position live'}
              title={locked ? 'Stop live tracking' : 'Follow my GPS position'}
              onClick={props.onLiveToggle}
            >
              {liveState.status === 'locating' ? (
                <span className="rt-spinner" aria-hidden="true" />
              ) : (
                <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
                  <path d="M13.5 2.5L2.5 7l4.6 1.9L9 13.5z" fill={locked ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
                </svg>
              )}
              <span>Live</span>
            </button>
          )}
          <button
            type="button"
            className="rt-play__btn rt-play__btn--restart"
            onClick={onRestart}
            disabled={!ready || locked}
            aria-label="Restart from departure"
            title="Restart from departure"
          >
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <rect x="2" y="3" width="2" height="10" fill="currentColor" />
              <path d="M14 3v10L5.5 8z" fill="currentColor" />
            </svg>
          </button>
          <button
            type="button"
            className="rt-play__btn rt-play__btn--main"
            onClick={onPlayPause}
            disabled={!ready || locked}
            aria-label={playing ? 'Pause' : 'Play'}
            title={playing ? 'Pause (Space)' : 'Play (Space)'}
          >
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              {playing ? (
                <path d="M3 2h3.5v12H3zM9.5 2H13v12H9.5z" fill="currentColor" />
              ) : (
                <path d="M4 2l10 6-10 6z" fill="currentColor" />
              )}
            </svg>
          </button>
          <button
            type="button"
            className="rt-play__ratecycle rt-num"
            aria-label={`Playback speed ${rateLabel(rate)}. Tap to change.`}
            disabled={locked}
            onClick={() => onRate(rates[(rates.indexOf(rate) + 1) % rates.length] ?? rate)}
          >
            {rateLabel(rate)}
          </button>
          <div className="rt-play__rates" role="group" aria-label="Playback speed, trip time per second">
            {rates.map((r) => (
              <button
                key={r}
                type="button"
                className="rt-play__rate rt-num"
                aria-pressed={r === rate}
                disabled={locked}
                onClick={() => onRate(r)}
              >
                {rateLabel(r)}
              </button>
            ))}
          </div>
        </div>

        <div className="rt-play__clock" aria-live="off">
          <span className="rt-label rt-play__daylabel" data-alt={(liveText ?? phaseMini) != null} data-livelabel={liveText != null}>
            <span className="rt-play__day">{ready ? fmtDay(t, tz) : 'Local time at vehicle'}</span>
            {liveText ? (
              <span className="rt-play__mini" data-live={liveState?.onRoute || liveState?.status === 'locating' ? 'ok' : 'warn'}>
                {liveText}
                {liveDetail && ` ${liveDetail}`}
              </span>
            ) : (
              phaseMini && <span className="rt-play__mini">{phaseMini}</span>
            )}
            {ready && <span className="rt-play__zone"> {zoneAbbr(t, tz)}</span>}
          </span>
          <span className="rt-play__time rt-num">
            {ready ? fmtClock(t, tz) : '--:--'}
            <small>{ready ? zoneAbbr(t, tz) : ''}</small>
          </span>
        </div>

        <dl className="rt-play__stats">
          <div>
            <dt className="rt-label">Elapsed</dt>
            <dd className="rt-num">{ready ? fmtDuration((t - depart) / 1000) : '--'}</dd>
          </div>
          <div className="is-key">
            <dt className="rt-label">Time left</dt>
            <dd className="rt-num">
              {ready ? fmtDuration((arrive - t) / 1000) : '--'}
              <span className="rt-play__suffix"> left</span>
            </dd>
          </div>
          <div>
            <dt className="rt-label">Driven</dt>
            <dd className="rt-num">
              {ready ? Math.round(miles(vehicle.distM)).toLocaleString('en-US') : '--'}
              <small>mi</small>
            </dd>
          </div>
          <div className="is-key">
            <dt className="rt-label">To go</dt>
            <dd className="rt-num">
              {ready ? Math.round(miles(vehicle.remainingDistM)).toLocaleString('en-US') : '--'}
              <small>mi</small>
            </dd>
          </div>
          {liveText ? (
            <div className="rt-play__phase" data-phase={liveState?.status === 'tracking' && !liveState.onRoute ? 'offroute' : 'driving'} role="status">
              <dt className="rt-label">Status</dt>
              <dd>
                {liveState?.status === 'locating' && <span className="rt-spinner rt-play__livespin" aria-hidden="true" />}
                {liveText}
                {liveDetail && <span className="rt-num"> {liveDetail}</span>}
              </dd>
            </div>
          ) : (
            <div className="rt-play__phase" data-phase={phaseTone}>
              <dt className="rt-label">Status</dt>
              <dd title={phase}>
                {phase}
                {speed != null && <span className="rt-num"> {Math.round(speed)} mph</span>}
              </dd>
            </div>
          )}
        </dl>
        {props.onOptimize && (
          <button type="button" className="rt-btn rt-play__optimize" onClick={props.onOptimize} disabled={locked} title={locked ? LOCKED_TITLE : undefined}>
            <OptimizeGlyph />
            Find best departure
          </button>
        )}
      </div>
      {liveFailed && liveState.message && (
        <p className="rt-play__livemsg" role="alert">
          {liveState.message}
        </p>
      )}

      <DepartureSlider
        value={props.departureUtcMs}
        tz={props.originTimezone || timeline?.plan.origin.timezone || DEFAULT_TZ}
        hasTimeline={!!timeline}
        onChange={props.onDepartureChange}
        onOptimize={props.onOptimize}
        disabled={locked}
      />

      <div className="rt-play__scrub">
        <span className="rt-label rt-play__end">Trip</span>
        <input
          className="rt-range rt-play__range"
          type="range"
          min={0}
          max={SCRUB_STEPS}
          step={1}
          value={scale ? Math.round(scale.frac(t) * SCRUB_STEPS) : 0}
          disabled={!ready || locked}
          data-live={locked}
          title={locked ? LOCKED_TITLE : undefined}
          style={{ '--f': scale ? scale.frac(t) : 0 } as CSSProperties}
          aria-label="Trip time"
          aria-valuetext={ready ? `${fmtLocal(t, tz)}, ${fmtDuration((t - depart) / 1000)} elapsed` : 'No route'}
          onChange={(e) => scale && onSeek(scale.time(Number(e.target.value) / SCRUB_STEPS))}
        />
      </div>
     </div>
    </section>
  );
}

function OptimizeGlyph() {
  return (
    <svg className="rt-optglyph" viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
      <circle cx="6" cy="6" r="3.2" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M6 0v2.4M6 9.6V12M0 6h2.4M9.6 6H12" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

/* ------------------------------------------------------- DepartureSlider */

const HOUR = 3600_000;
const SNAP = 15 * 60_000;
const HALF_WINDOW = 12 * HOUR;
const PAST_GRACE = 5 * 60_000;
const KEY_COMMIT_MS = 400;

const snap = (ms: number) => Math.round(ms / SNAP) * SNAP;

function fmtDelta(ms: number): string {
  const min = Math.round(Math.abs(ms) / 60_000);
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${ms < 0 ? '−' : '+'}${h > 0 ? `${h}h` : ''}${m > 0 || h === 0 ? `${h > 0 ? ' ' : ''}${m}m` : ''}`;
}

/**
 * Slim departure slider: full width = exactly 24 h. The window is fixed at anchor ± 12 h so the track
 * never slides under the pointer; it re-centres only when another control moves departure outside it.
 */
function DepartureSlider(props: {
  value: number;
  tz: string;
  hasTimeline: boolean;
  onChange: (departureUtcMs: number, final: boolean) => void;
  onOptimize?: () => void;
  /** Live tracking owns the schedule: the slider shows departure but can't be moved. */
  disabled?: boolean;
}) {
  const { value, tz, hasTimeline, onChange, onOptimize, disabled = false } = props;

  const [anchorState, setAnchor] = useState<number | null>(null);
  /** Local value while dragging or between a key press and its debounced commit. */
  const [local, setLocal] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  let anchor = anchorState ?? value;
  if (anchorState == null ? hasTimeline : local == null && Math.abs(value - anchorState) > HALF_WINDOW) {
    // First timeline, or a preset / nudge / typed time moved departure out of the window: re-centre.
    setAnchor(value);
    anchor = value;
  }
  const winStart = anchor - HALF_WINDOW;
  const winEnd = anchor + HALF_WINDOW;
  // Don't offer departures already in the past (unless the whole window is).
  const earliest = Math.ceil((now - PAST_GRACE) / SNAP) * SNAP;
  const lo = earliest < winEnd ? Math.max(winStart, earliest) : winStart;
  const clamp = (ms: number) => Math.min(winEnd, Math.max(lo, snap(ms)));

  const shown = local ?? value;
  const pct = (ms: number) => `${(Math.min(1, Math.max(0, (ms - winStart) / (2 * HALF_WINDOW))) * 100).toFixed(3)}%`;

  const trackRef = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ grabPx: number; last: number; moved: boolean } | null>(null);
  const keyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<number | null>(null);
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  });

  const flushKeys = () => {
    if (keyTimer.current) clearTimeout(keyTimer.current);
    keyTimer.current = null;
    if (pending.current != null) {
      onChangeRef.current(pending.current, true);
      pending.current = null;
      setLocal(null);
    }
  };
  useEffect(
    () => () => {
      if (keyTimer.current) clearTimeout(keyTimer.current);
    },
    [],
  );

  const valueAt = (clientX: number, grabPx: number) => {
    const r = trackRef.current!.getBoundingClientRect();
    return clamp(winStart + ((clientX - grabPx - r.left) / Math.max(1, r.width)) * 2 * HALF_WINDOW);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled || e.button !== 0 || !trackRef.current) return;
    if ((e.target as Element).closest('button')) return; // the anchor reset handles itself
    flushKeys();
    setNow(Date.now());
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.focus();
    // Grabbing the thumb keeps its offset (no jump); pressing the track jumps to that time.
    const onThumb = !!(e.target as Element).closest('.rt-dep__thumb');
    const r = trackRef.current.getBoundingClientRect();
    const thumbX = r.left + ((shown - winStart) / (2 * HALF_WINDOW)) * r.width;
    const grabPx = onThumb ? e.clientX - thumbX : 0;
    drag.current = { grabPx, last: shown, moved: false };
    if (!onThumb) step(valueAt(e.clientX, 0));
  };
  const step = (v: number) => {
    const d = drag.current;
    if (!d || v === d.last) return;
    d.last = v;
    d.moved = true;
    setLocal(v);
    onChange(v, false);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current) step(valueAt(e.clientX, drag.current.grabPx));
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (d?.moved) onChange(d.last, true);
    setLocal(null);
  };

  const reset = () => {
    if (disabled) return;
    flushKeys();
    if (shown !== anchor) onChange(anchor, true);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (disabled || e.metaKey || e.ctrlKey || e.altKey) return;
    let delta = 0;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') delta = -(e.shiftKey ? HOUR : SNAP);
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') delta = e.shiftKey ? HOUR : SNAP;
    else if (e.key === 'PageDown') delta = -HOUR;
    else if (e.key === 'PageUp') delta = HOUR;
    else if (e.key === 'Home') {
      e.preventDefault();
      reset();
      return;
    } else return;
    e.preventDefault();
    const t = Date.now();
    setNow(t);
    const next = clamp((pending.current ?? shown) + delta);
    if (next === (pending.current ?? shown)) return;
    pending.current = next;
    setLocal(next);
    onChange(next, false);
    // One committed change (and at most one re-route) per burst of key presses.
    if (keyTimer.current) clearTimeout(keyTimer.current);
    keyTimer.current = setTimeout(flushKeys, KEY_COMMIT_MS);
  };

  // Hour ticks in the origin's zone; labels every 3 h, midnight marked with the day.
  const ticks: { t: number; hour: number }[] = [];
  for (let t = Math.ceil(winStart / HOUR) * HOUR; t <= winEnd; t += HOUR) {
    ticks.push({ t, hour: Math.round(localHour(t, tz)) % 24 });
  }
  const delta = shown - anchor;
  const thumbFrac = (shown - winStart) / (2 * HALF_WINDOW);
  const local12 = fmtLocal(shown, tz);

  return (
    <div className="rt-dep" data-rt-dep="" data-disabled={disabled}>
      {onOptimize ? (
        // Narrow bars have no room for the labelled button, so the departure readout itself opens the dialog.
        <button
          type="button"
          className="rt-dep__head rt-dep__head--btn"
          aria-label={`Find best departure time. Leaving ${local12}.`}
          title={disabled ? LOCKED_TITLE : 'Find best departure time'}
          disabled={disabled}
          onClick={onOptimize}
        >
          <span className="rt-label">
            Depart <OptimizeGlyph />
          </span>
          <span className="rt-num rt-dep__value">{fmtClock(shown, tz)}</span>
        </button>
      ) : (
        <span className="rt-dep__head">
          <span className="rt-label">Depart</span>
          <span className="rt-num rt-dep__value">{fmtClock(shown, tz)}</span>
        </span>
      )}
      <div
        ref={trackRef}
        className="rt-dep__track"
        role="slider"
        tabIndex={0}
        data-rt-own-keys=""
        aria-label="Departure time"
        aria-orientation="horizontal"
        aria-valuemin={lo}
        aria-valuemax={winEnd}
        aria-valuenow={shown}
        aria-valuetext={`${local12}${delta === 0 ? '' : `, ${fmtDelta(delta)} from ${fmtLocal(anchor, tz, false)}`}`}
        aria-disabled={disabled}
        title={disabled ? LOCKED_TITLE : 'Drag to change when you leave. Full width is 24 hours. Double-click to go back.'}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={reset}
        onKeyDown={onKeyDown}
        onBlur={flushKeys}
      >
        <span className="rt-dep__rail" />
        {lo > winStart && <span className="rt-dep__past" style={{ width: pct(lo) }} title="Already in the past" />}
        {delta !== 0 && (
          <span
            className="rt-dep__moved"
            style={{ left: pct(Math.min(anchor, shown)), width: `${(Math.abs(delta) / (2 * HALF_WINDOW)) * 100}%` }}
          />
        )}
        {ticks.map(({ t, hour }) => (
          <span
            key={t}
            className={`rt-dep__tick${hour === 0 ? ' is-midnight' : hour % 3 === 0 ? ' is-major' : ''}${hour % 6 === 0 ? ' is-six' : ''}`}
            style={{ left: pct(t) }}
          >
            {(hour % 3 === 0 || hour === 0) && (
              <i className="rt-num">
                {hour === 0 ? fmtLocal(t, tz, false).split(' ')[0] : fmtClock(t, tz).replace(':00', '')}
              </i>
            )}
          </span>
        ))}
        <button
          type="button"
          className="rt-dep__anchor"
          data-at={delta === 0}
          style={{ left: pct(anchor) }}
          tabIndex={delta === 0 || disabled ? -1 : 0}
          disabled={disabled}
          aria-label={`Back to ${fmtLocal(anchor, tz)}`}
          title={`Back to ${fmtLocal(anchor, tz)}`}
          onClick={reset}
        />
        <span className="rt-dep__thumb" style={{ left: pct(shown) }}>
          {delta !== 0 && (
            <b className={`rt-num${thumbFrac > 0.9 ? ' is-left' : ''}`}>{fmtDelta(delta)}</b>
          )}
        </span>
      </div>
    </div>
  );
}
