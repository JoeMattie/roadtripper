import type { ForecastSourceId, ForecastSourceStatus } from '../types';
import './panels.css';

/** What each source supplies, in a sentence. The long caveats live in DataStatus. */
const ABOUT: Record<ForecastSourceId, string> = {
  openmeteo: 'Route forecast from Open-Meteo weather models. The map uses HRRR when available.',
  nws: 'Route forecast from the National Weather Service (US only). The map uses HRRR when available.',
};

const STATUS_TAG: Partial<Record<ForecastSourceStatus['status'], string>> = {
  partial: 'Partial',
  unavailable: 'Off',
};
const STATUS_WORD: Record<ForecastSourceStatus['status'], string> = {
  idle: 'not loaded',
  loading: 'loading',
  ready: 'ready',
  partial: 'partial',
  unavailable: 'unavailable',
};

export default function ForecastSourceSwitch(props: {
  source: ForecastSourceId;
  sources: ForecastSourceStatus[];
  onChange: (id: ForecastSourceId) => void;
}) {
  const { source, sources, onChange } = props;

  const active = sources.find((s) => s.id === source);
  // The other source supplies the route forecast when the selected one failed or doesn't cover the trip.
  const standIn = sources.find((s) => s.inUse && s.id !== source);

  return (
    <section className="rt-panel rt-src" aria-label="Forecast data source">
      <div className="rt-head rt-src__head">
        <h2 className="rt-label">Forecast data from</h2>
      </div>
      <div className="rt-src__seg" role="group" aria-label="Forecast data source">
        {sources.map((s) => {
          const tag = standIn?.id === s.id ? 'In use' : STATUS_TAG[s.status];
          return (
            <button
              key={s.id}
              type="button"
              className="rt-src__opt"
              aria-pressed={s.id === source}
              data-standin={standIn?.id === s.id}
              aria-label={`${s.label}, ${s.id === source ? 'selected, ' : ''}${STATUS_WORD[s.status]}${standIn?.id === s.id ? ', in use as the stand-in' : ''}`}
              // An unavailable source can still be chosen: the app retries it and falls back if it fails again.
              onClick={() => s.id !== source && onChange(s.id)}
            >
              {s.status === 'loading' ? (
                <span className="rt-spinner" aria-hidden="true" />
              ) : (
                <span className="rt-src__dot" data-status={s.status} aria-hidden="true" />
              )}
              <span>{s.label}</span>
              {tag && <span className="rt-src__tag">{tag}</span>}
            </button>
          );
        })}
      </div>
      {active && standIn ? (
        <p className="rt-src__line" role="status" data-tone="warn">
          <b>Using {standIn.label} instead.</b> {active.note || `${active.label} is unavailable.`}
        </p>
      ) : active ? (
        <p className="rt-src__line" role="status" data-tone={active.status === 'partial' || active.status === 'unavailable' ? 'warn' : undefined}>
          {ABOUT[active.id]}
          {active.status === 'loading' && ' Loading.'}
          {active.status === 'partial' && (
            <>
              {' '}
              <b>Partial:</b> {active.note}
            </>
          )}
          {active.status === 'unavailable' && (
            <>
              {' '}
              <b>Unavailable:</b> {active.note}
            </>
          )}
          {active.status === 'ready' && active.note && active.note !== ABOUT[active.id] && <> {active.note}</>}
        </p>
      ) : null}
    </section>
  );
}
