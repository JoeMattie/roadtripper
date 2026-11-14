import { useEffect, useMemo, useRef } from 'react';
import type { RouteDirection, RouteResult, TripTimeline } from '../types';
import { DEFAULT_TZ, fmtLocal, miles } from '../lib/format';
import { timeAtDist, vehicleAt } from '../lib/timeline';
import './panels.css';
import './directions.css';

const GLYPH: Record<RouteDirection['kind'], string> = {
  depart: 'M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 0 0 0-11z',
  highway: 'M5.5 14V7.5a3 3 0 0 1 3-3H12M9.5 2l2.5 2.5L9.5 7M3 14V9',
  exit: 'M4 14V9.5a4 4 0 0 1 4-4h4M9.5 3L12 5.5L9.5 8M4 2v3.5',
  fork: 'M8 14V9M8 9L4 4.5M8 9l4-4.5M4 4.5V7M4 4.5h2.5M12 4.5V7M12 4.5H9.5',
  waypoint: 'M8 14.5S3.5 9.8 3.5 6.5a4.5 4.5 0 0 1 9 0C12.5 9.8 8 14.5 8 14.5zM8 5v3',
  arrive: 'M3.5 3.5h9v9h-9zM6 8h4',
  other: 'M8 13.5V3M4.5 6.5L8 3l3.5 3.5',
};

/** "I-5 N" -> interstate / US / state, for the shield-like chip. */
const roadClass = (road: string) => (/^I-?\s?\d/i.test(road) ? 'interstate' : /^US-?\s?\d/i.test(road) ? 'us' : 'state');

const mi = (m: number) => Math.round(miles(m)).toLocaleString('en-US');

export default function Directions(props: {
  route: RouteResult | null;
  timeline: TripTimeline | null;
  simTimeMs: number;
  onSeek: (tMs: number) => void;
}) {
  const { route, timeline, simTimeMs, onSeek } = props;
  const directions = route?.directions;
  const tz = timeline?.plan.origin.timezone || DEFAULT_TZ;

  const steps = useMemo(
    () => (directions && timeline ? directions.map((d) => ({ d, tMs: timeAtDist(timeline, d.distM) })) : []),
    [directions, timeline],
  );

  // Current step: the last one at or before the vehicle's distance.
  const vehicleDistM = timeline && steps.length > 0 ? vehicleAt(timeline, simTimeMs).distM : -1;
  let current = -1;
  for (let i = 0; i < steps.length; i++) if (steps[i].d.distM <= vehicleDistM + 1) current = i;
  if (timeline && simTimeMs <= timeline.departUtcMs) current = Math.min(current, 0);

  // Keep the current step in view inside the list's own scroll area (never scroll the page), and stop
  // doing it once the user has scrolled the list themselves. A new route starts following again.
  const list = useRef<HTMLOListElement | null>(null);
  const userScrolled = useRef(false);
  useEffect(() => {
    userScrolled.current = false;
  }, [directions]);
  useEffect(() => {
    const el = list.current;
    if (!el || current < 0 || userScrolled.current) return;
    const row = el.children[current] as HTMLElement | undefined;
    if (!row) return;
    const top = row.offsetTop - el.offsetTop;
    if (top < el.scrollTop || top + row.offsetHeight > el.scrollTop + el.clientHeight) {
      el.scrollTop = Math.max(0, top - (el.clientHeight - row.offsetHeight) / 2);
    }
  }, [current]);
  const markScrolled = () => {
    userScrolled.current = true;
  };

  return (
    <section className="rt-panel rt-dir" aria-label="Directions">
      <div className="rt-head">
        <h2 className="rt-title">Directions</h2>
      </div>
      {!route || !timeline ? (
        <p className="rt-empty">Plot a route to see which highways it takes.</p>
      ) : !directions ? (
        <p className="rt-empty">This routing provider didn't return directions.</p>
      ) : steps.length === 0 ? (
        <p className="rt-empty">The route has no highway changes to list.</p>
      ) : (
        <ol className="rt-dir__list" ref={list} onWheel={markScrolled} onTouchMove={markScrolled} onKeyDown={(e) => (e.key === 'PageDown' || e.key === 'PageUp') && markScrolled()}>
          {steps.map(({ d, tMs }, i) => (
            <li key={`${d.distM}-${i}`}>
              <button
                type="button"
                className="rt-dir__row"
                data-kind={d.kind}
                data-state={i === current ? 'current' : i < current ? 'past' : 'ahead'}
                aria-current={i === current ? 'step' : undefined}
                title="Jump to when you reach this point"
                onClick={() => onSeek(tMs)}
              >
                <span className="rt-dir__glyph">
                  <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d={GLYPH[d.kind]} />
                  </svg>
                </span>
                <span className="rt-dir__text">
                  {d.road && (
                    <span className="rt-dir__road rt-num" data-class={roadClass(d.road)}>
                      {d.road}
                    </span>
                  )}
                  {d.text}
                </span>
                <span className="rt-dir__at rt-num">
                  mi {mi(d.distM)}
                  <span>{fmtLocal(tMs, tz)}</span>
                </span>
                {d.lengthM >= 3200 && (
                  <span className="rt-dir__stay rt-num">
                    then {mi(d.lengthM)} mi{d.road ? ` on ${d.road}` : ''}
                  </span>
                )}
              </button>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
