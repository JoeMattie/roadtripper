import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import './panels.css';
import './load.css';

export interface LoadStage {
  id: string;
  label: string; // "Route", "Forecast", "Map layer", "Road conditions", "Alerts"
  status: 'pending' | 'loading' | 'done' | 'error' | 'skipped';
  done?: number;
  total?: number; // when known, e.g. 48 of 142
  note?: string; // short reason for error/skipped
}

/** How long the finished bar stays readable before it fades, and the fade itself. */
const LINGER_MS = 1100;
const FADE_MS = 350;

const STATE_WORD: Record<LoadStage['status'], string> = {
  pending: 'Waiting',
  loading: 'Loading',
  done: 'Done',
  error: 'Failed',
  skipped: 'Skipped',
};

const counts = (s: LoadStage) => (s.total != null && s.total > 0 && s.done != null ? `${Math.min(s.done, s.total)} of ${s.total}` : null);

/** 0..1. Stages with done/total contribute fractionally; finished ones (including failures) count as 1. */
function stageFraction(s: LoadStage): number {
  if (s.status === 'done' || s.status === 'skipped' || s.status === 'error') return 1;
  if (s.status === 'loading' && s.total != null && s.total > 0 && s.done != null) return Math.min(1, Math.max(0, s.done / s.total));
  return 0;
}

function Glyph({ status }: { status: LoadStage['status'] }) {
  if (status === 'loading') return <span className="rt-spinner" aria-hidden="true" />;
  const d =
    status === 'done' ? 'M2.5 6.5l2.4 2.4L9.5 3.6' : status === 'error' ? 'M3 3l6 6M9 3l-6 6' : status === 'skipped' ? 'M3 6h6' : 'M6 3.2a2.8 2.8 0 1 0 0 5.6a2.8 2.8 0 0 0 0-5.6';
  return (
    <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

export default function LoadProgress(props: { stages: LoadStage[] }) {
  const { stages } = props;
  const [open, setOpen] = useState(false);

  const errors = stages.filter((s) => s.status === 'error');
  const active = stages.filter((s) => s.status === 'loading');
  const waiting = stages.filter((s) => s.status === 'pending');
  const busy = active.length + waiting.length > 0;
  const clean = !busy && errors.length === 0; // nothing left to say

  // 'shown' while there is something to report; a clean finish lingers, fades, then unmounts.
  const [phase, setPhase] = useState<'shown' | 'leaving' | 'gone'>(clean ? 'gone' : 'shown');
  const [wasClean, setWasClean] = useState(clean);
  const [dismissed, setDismissed] = useState(false);
  if (clean !== wasClean) {
    setWasClean(clean);
    setPhase('shown'); // a new load starts, or a load just finished: show it (the effect below fades a clean one)
  }
  const [wasBusy, setWasBusy] = useState(busy);
  if (busy !== wasBusy) {
    setWasBusy(busy);
    if (busy) setDismissed(false); // a dismissed error summary comes back with the next load
  }
  useEffect(() => {
    if (!clean) return;
    const linger = setTimeout(() => setPhase('leaving'), LINGER_MS);
    const gone = setTimeout(() => {
      setPhase('gone');
      setOpen(false);
    }, LINGER_MS + FADE_MS);
    return () => {
      clearTimeout(linger);
      clearTimeout(gone);
    };
  }, [clean]);

  if (stages.length === 0 || (clean && phase === 'gone') || (!busy && dismissed)) return null;

  const fraction = stages.reduce((sum, s) => sum + stageFraction(s), 0) / stages.length;
  const pct = Math.round(fraction * 100);

  // Headline: what is loading right now; then what is waiting; then the outcome.
  const head = active[0] ?? waiting[0];
  let line: string;
  let announce: string; // stage names only, so the live region speaks when the stage changes, not on every count
  if (active.length > 0) {
    const c = counts(head);
    line = c ? `${head.label}: ${c}` : `Loading ${head.label.toLowerCase()}`;
    if (active.length > 1) line += `, +${active.length - 1} more`;
    announce = `Loading ${active.map((s) => s.label.toLowerCase()).join(', ')}`;
  } else if (waiting.length > 0) {
    line = `Waiting: ${head.label.toLowerCase()}`;
    announce = line;
  } else if (errors.length > 0) {
    line = `${errors.map((s) => s.label).join(', ')} failed to load`;
    announce = line;
  } else {
    line = 'Loaded';
    announce = line;
  }
  const tone = errors.length > 0 ? 'error' : busy ? 'busy' : 'done';

  return (
    <div className="rt-load" data-tone={tone} data-leaving={phase === 'leaving'} data-open={open}>
      <div className="rt-load__row">
        <button
          type="button"
          className="rt-load__toggle"
          aria-expanded={open}
          aria-label={`${line}. ${pct} percent. ${open ? 'Hide' : 'Show'} what is loading.`}
          onClick={() => setOpen((o) => !o)}
        >
          <span className="rt-load__glyph">{busy ? <span className="rt-spinner" aria-hidden="true" /> : <Glyph status={errors.length ? 'error' : 'done'} />}</span>
          <span className="rt-load__line" aria-hidden="true">
            {line}
          </span>
          <span className="rt-load__pct rt-num" aria-hidden="true">
            {busy ? `${pct}%` : ''}
          </span>
          <svg className="rt-load__chev" viewBox="0 0 10 10" width="9" height="9" aria-hidden="true">
            <path d="M2 3.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.5" />
          </svg>
        </button>
        {!busy && errors.length > 0 && (
          <button type="button" className="rt-load__dismiss" aria-label="Dismiss" onClick={() => setDismissed(true)}>
            <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
              <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" strokeWidth="1.6" fill="none" />
            </svg>
          </button>
        )}
      </div>
      <div
        className="rt-load__track"
        role="progressbar"
        aria-label="Loading trip data"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-valuetext={`${pct} percent. ${line}`}
      >
        <i style={{ '--p': fraction } as CSSProperties} />
      </div>
      <span className="rt-load__sr" role="status">
        {announce}
      </span>
      {open && (
        <ul className="rt-load__list">
          {stages.map((s) => (
            <li key={s.id} data-status={s.status}>
              <span className="rt-load__glyph">
                <Glyph status={s.status} />
              </span>
              <span className="rt-load__label">{s.label}</span>
              <span className="rt-load__state rt-num">{(s.status === 'loading' && counts(s)) || STATE_WORD[s.status]}</span>
              {s.note && <span className="rt-load__note">{s.note}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
