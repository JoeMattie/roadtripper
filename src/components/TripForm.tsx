import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { DrivingDays, Place, TripPlan, Waypoint } from '../types';
import { DEFAULT_TZ, utcMsToWallTime, wallTimeToUtcMs } from '../lib/format';
import { LOCATE_MESSAGE, LocateError, canLocate, currentLocationPlace } from '../lib/currentLocation';
import { resolvePlaceTimezone, searchPlaces } from '../lib/geocode';
import { defaultPlan, nextFridayAt } from '../lib/presets';
import { DEFAULT_DAY_START_MINUTES } from '../lib/timeline';
import { zoneAbbr } from './ui';
import './panels.css';

const HOUR_MS = 3600_000;
const PACE_MIN = 0.6;
const PACE_MAX = 1.1;
/** Longest Plot route waits for a picked place's time zone before going ahead without it. */
const ZONE_WAIT_MS = 3000;

/* ------------------------------------------------------------ PlaceInput */

interface PlaceInputProps {
  label: string;
  value: Place | null;
  placeholder: string;
  onChange: (place: Place) => void;
}

/** Combobox: debounced, abortable search; Up/Down/Enter/Escape; reverts to the chosen place on blur. */
function PlaceInput({ label, value, placeholder, onChange }: PlaceInputProps) {
  const listId = useId();
  const [text, setText] = useState(value?.label ?? '');
  const [syncedLabel, setSyncedLabel] = useState(value?.label ?? '');
  const [open, setOpen] = useState(false);
  const [results, setResults] = useState<Place[]>([]);
  const [active, setActive] = useState(0);
  const [status, setStatus] = useState<'idle' | 'loading' | 'error'>('idle');
  const [query, setQuery] = useState<string | null>(null); // non-null only after the user types

  // Parent changed the value (plan reset, reorder): follow it.
  const label_ = value?.label ?? '';
  if (label_ !== syncedLabel) {
    setSyncedLabel(label_);
    setText(label_);
    setQuery(null);
  }

  useEffect(() => {
    if (query == null) return;
    const q = query.trim();
    if (q.length < 2) {
      setResults([]);
      setStatus('idle');
      return;
    }
    const ctl = new AbortController();
    setStatus('loading');
    const timer = setTimeout(() => {
      searchPlaces(q, ctl.signal).then(
        (places) => {
          if (ctl.signal.aborted) return;
          setResults(places);
          setActive(0);
          setStatus('idle');
        },
        () => {
          if (ctl.signal.aborted) return;
          setResults([]);
          setStatus('error');
        },
      );
    }, 250);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  }, [query]);

  const choose = (place: Place) => {
    setText(place.label);
    setSyncedLabel(place.label);
    setQuery(null);
    setOpen(false);
    setResults([]);
    onChange(place);
  };

  const typed = query != null && query.trim().length >= 2;
  const showList = open && typed;

  return (
    <div className="rt-combo">
      <input
        className="rt-input"
        type="text"
        role="combobox"
        aria-label={label}
        aria-expanded={showList}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={showList && results[active] ? `${listId}-${active}` : undefined}
        autoComplete="off"
        spellCheck={false}
        placeholder={placeholder}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setQuery(e.target.value);
          setOpen(true);
        }}
        onFocus={(e) => e.target.select()}
        onBlur={() => {
          setOpen(false);
          setQuery(null);
          setText(value?.label ?? '');
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            if (!showList || results.length === 0) return;
            e.preventDefault();
            const step = e.key === 'ArrowDown' ? 1 : -1;
            setActive((a) => (a + step + results.length) % results.length);
          } else if (e.key === 'Enter') {
            if (showList && results[active]) {
              e.preventDefault();
              choose(results[active]);
            }
          } else if (e.key === 'Escape' && showList) {
            e.preventDefault();
            setOpen(false);
          }
        }}
      />
      {status === 'loading' && typed && <span className="rt-spinner rt-combo__busy" aria-hidden="true" />}
      <ul
        className="rt-combo__list"
        id={listId}
        role="listbox"
        aria-label={`${label} suggestions`}
        hidden={!showList}
      >
        {results.map((p, i) => (
          <li
            key={`${p.lat},${p.lng},${i}`}
            id={`${listId}-${i}`}
            className="rt-combo__opt"
            role="option"
            aria-selected={i === active}
            // mousedown, not click: fires before the input's blur closes the list
            onMouseDown={(e) => {
              e.preventDefault();
              choose(p);
            }}
            onMouseEnter={() => setActive(i)}
          >
            {p.label}
          </li>
        ))}
        {showList && results.length === 0 && (
          <li className="rt-combo__note" role="presentation">
            {status === 'loading'
              ? 'Searching…'
              : status === 'error'
                ? 'Place search failed. Check your connection and try again.'
                : 'No matching places.'}
          </li>
        )}
      </ul>
    </div>
  );
}

/* -------------------------------------------------------------- TripForm */

interface DraftWaypoint {
  id: string;
  place: Place | null;
  stopMinutes: number;
  overnight?: boolean;
}

interface Draft {
  origin: Place;
  destination: Place;
  waypoints: DraftWaypoint[];
  speedFactor: number;
  days: DrivingDays;
}

const NO_DAYS: DrivingDays = { daylightOnly: false, maxDriveHours: null, startMinutes: DEFAULT_DAY_START_MINUTES };
const MAX_HOURS_CHOICES = [4, 5, 6, 7, 8, 9, 10, 11, 12];
/** Day start choices, minutes after midnight: 5:00 AM to 11:00 AM by half hours. */
const START_CHOICES = Array.from({ length: 13 }, (_, i) => 5 * 60 + i * 30);
const fmtStart = (min: number) => {
  const h = Math.floor(min / 60);
  return `${((h + 11) % 12) + 1}:${String(min % 60).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

const draftOf = (plan: TripPlan): Draft => ({
  origin: plan.origin,
  destination: plan.destination,
  waypoints: plan.waypoints.map((w) => ({ ...w })),
  speedFactor: plan.speedFactor,
  days: plan.days ?? NO_DAYS,
});

const sameDays = (a: DrivingDays | undefined, b: DrivingDays | undefined) => {
  const x = a ?? NO_DAYS;
  const y = b ?? NO_DAYS;
  return x.daylightOnly === y.daylightOnly && x.maxDriveHours === y.maxDriveHours && x.startMinutes === y.startMinutes;
};

const samePlace = (a: Place | null, b: Place | null) =>
  a === b || (!!a && !!b && a.lat === b.lat && a.lng === b.lng && a.label === b.label);

function isDirty(d: Draft, plan: TripPlan): boolean {
  if (!samePlace(d.origin, plan.origin) || !samePlace(d.destination, plan.destination)) return true;
  if (Math.abs(d.speedFactor - plan.speedFactor) > 1e-6) return true;
  if (!sameDays(d.days, plan.days)) return true;
  if (d.waypoints.length !== plan.waypoints.length) return true;
  return d.waypoints.some((w, i) => {
    const p = plan.waypoints[i];
    return !samePlace(w.place, p.place) || w.stopMinutes !== p.stopMinutes || !!w.overnight !== !!p.overnight;
  });
}

const newId = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `wp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export default function TripForm(props: {
  plan: TripPlan;
  onSubmit: (plan: TripPlan) => void;
  onDepartureChange: (departureUtcMs: number) => void;
  busy: boolean;
  error: string | null;
  /** Opens the "Find best departure" dialog. The button renders only when this is provided. */
  onOptimize?: () => void;
}) {
  const { plan, onSubmit, onDepartureChange, busy, error } = props;

  const [draft, setDraft] = useState<Draft>(() => draftOf(plan));
  const [basePlan, setBasePlan] = useState(plan);
  // A newly committed route / places resets the draft; a departure-only change must not.
  if (
    basePlan !== plan &&
    (basePlan.origin !== plan.origin ||
      basePlan.destination !== plan.destination ||
      basePlan.waypoints !== plan.waypoints ||
      basePlan.speedFactor !== plan.speedFactor ||
      basePlan.days !== plan.days)
  ) {
    setBasePlan(plan);
    setDraft(draftOf(plan));
  } else if (basePlan !== plan) {
    setBasePlan(plan);
  }

  // Departure is typed as wall-clock time where the trip starts.
  const tz = draft.origin.timezone || DEFAULT_TZ;
  const committedWall = utcMsToWallTime(plan.departureUtcMs, tz);
  const [wall, setWall] = useState(committedWall);
  const [wallSynced, setWallSynced] = useState(committedWall);
  if (committedWall !== wallSynced) {
    setWallSynced(committedWall);
    setWall(committedWall);
  }

  const fri10 = useMemo(() => nextFridayAt(22), []);
  const fri11 = useMemo(() => nextFridayAt(23), []);
  const rvPace = useMemo(() => defaultPlan().speedFactor, []);

  // "Use my location": fills the start like picking a suggestion; the user still presses Plot route.
  const [locatable] = useState(canLocate);
  const [locating, setLocating] = useState(false);
  const [locateError, setLocateError] = useState<string | null>(null);
  const useMyLocation = () => {
    setLocateError(null);
    setLocating(true);
    // Called straight from the tap so iOS Safari will show its permission prompt.
    currentLocationPlace().then(
      (origin) => {
        setLocating(false);
        setDraft((d) => ({ ...d, origin }));
      },
      (err: unknown) => {
        setLocating(false);
        setLocateError(LOCATE_MESSAGE[err instanceof LocateError ? err.reason : 'unavailable']);
      },
    );
  };

  const dirty = isDirty(draft, plan);
  const emptyStop = draft.waypoints.findIndex((w) => !w.place);
  const canSubmit = !busy && emptyStop === -1;

  // Address-search results carry no time zone. Look it up for the place the user picked and swap the
  // resolved place into the draft, provided the draft still holds that same pick. The pick is usable
  // straight away; the start's zone (departure wall time and zone label) updates when it arrives.
  const zoneLookups = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const lookups = zoneLookups.current;
    return () => lookups.forEach((c) => c.abort());
  }, []);
  const fillZone = (slot: string, place: Place) => {
    zoneLookups.current.get(slot)?.abort();
    zoneLookups.current.delete(slot);
    if (place.timezone) return;
    const ctl = new AbortController();
    zoneLookups.current.set(slot, ctl);
    resolvePlaceTimezone(place, ctl.signal).then(
      (resolved) => {
        if (ctl.signal.aborted || resolved === place) return;
        setDraft((d) => ({
          ...d,
          origin: d.origin === place ? resolved : d.origin,
          destination: d.destination === place ? resolved : d.destination,
          waypoints: d.waypoints.some((w) => w.place === place)
            ? d.waypoints.map((w) => (w.place === place ? { ...w, place: resolved } : w))
            : d.waypoints,
        }));
      },
      () => {
        /* aborted: a newer pick replaced this one */
      },
    );
  };
  const [resolving, setResolving] = useState(false);

  const setWaypoint = (id: string, patch: Partial<DraftWaypoint>) =>
    setDraft((d) => ({ ...d, waypoints: d.waypoints.map((w) => (w.id === id ? { ...w, ...patch } : w)) }));
  const moveWaypoint = (i: number, dir: -1 | 1) =>
    setDraft((d) => {
      const j = i + dir;
      if (j < 0 || j >= d.waypoints.length) return d;
      const next = d.waypoints.slice();
      [next[i], next[j]] = [next[j], next[i]];
      return { ...d, waypoints: next };
    });

  const pacePct = Math.round(draft.speedFactor * 100);
  const timePct = Math.round((1 / draft.speedFactor - 1) * 100);
  const fill = ((draft.speedFactor - PACE_MIN) / (PACE_MAX - PACE_MIN)) * 100;

  return (
    <form
      className="rt-panel rt-trip"
      aria-label="Trip"
      onSubmit={(e) => {
        e.preventDefault();
        if (!canSubmit || resolving) return;
        const waypoints = draft.waypoints.filter((w): w is Waypoint => w.place != null);
        const submit = (origin: Place, destination: Place, wps: Waypoint[]) =>
          onSubmit({
            origin,
            destination,
            waypoints: wps,
            departureUtcMs: plan.departureUtcMs,
            speedFactor: draft.speedFactor,
            days: draft.days,
          });
        const places = [draft.origin, draft.destination, ...waypoints.map((w) => w.place)];
        if (places.every((p) => p.timezone)) {
          submit(draft.origin, draft.destination, waypoints);
          return;
        }
        // A zone lookup is still out: give it up to 3 s (answers already in are cached and instant), then
        // plot with whatever we have; a place still without a zone falls back to the app default.
        setResolving(true);
        const deadline = new Promise<null>((r) => setTimeout(() => r(null), ZONE_WAIT_MS));
        const settle = (p: Place) => Promise.race([resolvePlaceTimezone(p).catch(() => p), deadline]).then((r) => r ?? p);
        void Promise.all(places.map(settle)).then(([origin, destination, ...rest]) => {
          setResolving(false);
          submit(origin, destination, waypoints.map((w, i) => ({ ...w, place: rest[i] })));
        });
      }}
    >
      <div className="rt-head">
        <h2 className="rt-title">Trip</h2>
        {dirty && <span className="rt-label" style={{ color: 'var(--accent)' }}>Not plotted yet</span>}
      </div>

      <div className="rt-trip__endpoints">
        <span className="rt-trip__pin" aria-hidden="true" />
        <div className="rt-trip__origin">
          <PlaceInput
            label="Start"
            placeholder="Start: city or address"
            value={draft.origin}
            onChange={(origin) => {
              setLocateError(null);
              setDraft((d) => ({ ...d, origin }));
              fillZone('origin', origin);
            }}
          />
          {locatable && (
            <button
              type="button"
              className="rt-btn rt-trip__locate"
              onClick={useMyLocation}
              disabled={locating}
              aria-busy={locating}
              aria-label="Use my location as the start"
              title="Use my location as the start"
            >
              {locating ? (
                <span className="rt-spinner" aria-hidden="true" />
              ) : (
                <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
                  <circle cx="8" cy="8" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.5" />
                  <circle cx="8" cy="8" r="1.4" fill="currentColor" />
                  <path d="M8 0.8v3M8 12.2v3M0.8 8h3M12.2 8h3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
              )}
              <span>{locating ? 'Finding you' : 'Use my location'}</span>
            </button>
          )}
          {locateError && (
            <p className="rt-error rt-trip__locerr" role="alert">
              {locateError}
            </p>
          )}
        </div>

        {draft.waypoints.map((w, i) => (
          <WaypointRow
            key={w.id}
            index={i}
            count={draft.waypoints.length}
            waypoint={w}
            onPlace={(place) => {
              setWaypoint(w.id, { place });
              fillZone(w.id, place);
            }}
            onStop={(stopMinutes) => setWaypoint(w.id, { stopMinutes })}
            onOvernight={(overnight) => setWaypoint(w.id, { overnight })}
            onMove={(dir) => moveWaypoint(i, dir)}
            onRemove={() => setDraft((d) => ({ ...d, waypoints: d.waypoints.filter((x) => x.id !== w.id) }))}
          />
        ))}

        <button
          type="button"
          className="rt-btn rt-btn--ghost rt-trip__add"
          onClick={() =>
            setDraft((d) => ({ ...d, waypoints: [...d.waypoints, { id: newId(), place: null, stopMinutes: 0 }] }))
          }
        >
          + Add a stop or via point
        </button>

        <span className="rt-trip__pin rt-trip__pin--dest" aria-hidden="true" />
        <PlaceInput
          label="Destination"
          placeholder="Destination: city or address"
          value={draft.destination}
          onChange={(destination) => {
            setDraft((d) => ({ ...d, destination }));
            fillZone('destination', destination);
          }}
        />
      </div>

      <div className="rt-trip__group" role="group" aria-labelledby="rt-dep-label">
        <div className="rt-trip__grouphead">
          <span className="rt-label" id="rt-dep-label">Departure</span>
          <span className="rt-faint" style={{ fontSize: 11 }}>updates the forecast right away</span>
        </div>
        <div className="rt-trip__dep">
          <input
            className="rt-input rt-num"
            type="datetime-local"
            aria-label={`Departure date and time, ${zoneAbbr(plan.departureUtcMs, tz)}, at the start point`}
            value={wall}
            onChange={(e) => {
              setWall(e.target.value);
              const ms = wallTimeToUtcMs(e.target.value, tz);
              if (Number.isFinite(ms) && ms !== plan.departureUtcMs) onDepartureChange(ms);
            }}
            onBlur={() => setWall(committedWall)}
          />
          <span className="rt-trip__zone rt-num" title={`Time zone at the start point: ${tz}`}>
            {zoneAbbr(plan.departureUtcMs, tz)}
          </span>
        </div>
        <div className="rt-trip__quick">
          <button
            type="button"
            className="rt-btn rt-num"
            aria-label="Leave one hour earlier"
            onClick={() => onDepartureChange(plan.departureUtcMs - HOUR_MS)}
          >
            −1 h
          </button>
          <button
            type="button"
            className="rt-btn rt-num"
            aria-label="Leave one hour later"
            onClick={() => onDepartureChange(plan.departureUtcMs + HOUR_MS)}
          >
            +1 h
          </button>
          <button
            type="button"
            className="rt-btn"
            title="Set departure to now, rounded up to the next 5 minutes"
            onClick={() => onDepartureChange(Math.ceil(Date.now() / 300_000) * 300_000)}
          >
            Leave now
          </button>
          <button
            type="button"
            className="rt-btn"
            aria-pressed={plan.departureUtcMs === fri10}
            title="Leave next Friday at 10 PM Pacific time"
            onClick={() => onDepartureChange(fri10)}
          >
            Fri 10 PM
          </button>
          <button
            type="button"
            className="rt-btn"
            aria-pressed={plan.departureUtcMs === fri11}
            title="Leave next Friday at 11 PM Pacific time"
            onClick={() => onDepartureChange(fri11)}
          >
            Fri 11 PM
          </button>
        </div>
        {props.onOptimize && (
          <button type="button" className="rt-btn rt-trip__optimize" onClick={props.onOptimize}>
            <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
              <circle cx="6" cy="6" r="3.2" fill="none" stroke="currentColor" strokeWidth="1.4" />
              <path d="M6 0v2.4M6 9.6V12M0 6h2.4M9.6 6H12" stroke="currentColor" strokeWidth="1.4" />
            </svg>
            Find best departure
          </button>
        )}
      </div>

      <div className="rt-trip__group">
        <div className="rt-trip__grouphead">
          <label className="rt-label" htmlFor="rt-pace">Pace</label>
          <span className="rt-trip__pace rt-num">
            <b>{pacePct}%</b> of routed speed
            <span className="rt-dim">
              {' '}
              ({timePct === 0 ? 'same' : `${timePct > 0 ? '+' : '−'}${Math.abs(timePct)}%`} drive time)
            </span>
          </span>
        </div>
        <input
          id="rt-pace"
          className="rt-range"
          type="range"
          min={PACE_MIN}
          max={PACE_MAX}
          step={0.01}
          value={draft.speedFactor}
          style={{ '--f': fill / 100 } as CSSProperties}
          aria-valuetext={`${pacePct} percent of the routing provider's speed`}
          onChange={(e) => setDraft((d) => ({ ...d, speedFactor: Number(e.target.value) }))}
        />
        <div className="rt-trip__scale rt-num">
          <span>60%</span>
          <button
            type="button"
            className="rt-btn rt-btn--ghost"
            style={{ height: 18, padding: '0 4px', fontSize: 10 }}
            onClick={() => setDraft((d) => ({ ...d, speedFactor: rvPace }))}
          >
            RV default {Math.round(rvPace * 100)}%
          </button>
          <span>110%</span>
        </div>
      </div>

      <div className="rt-trip__group" role="group" aria-labelledby="rt-days-label">
        <div className="rt-trip__grouphead">
          <span className="rt-label" id="rt-days-label">Driving days</span>
        </div>
        <button
          type="button"
          className="rt-btn rt-trip__daylight"
          aria-pressed={draft.days.daylightOnly}
          title="Park at dusk wherever the vehicle is, and go on at first light"
          onClick={() => setDraft((d) => ({ ...d, days: { ...d.days, daylightOnly: !d.days.daylightOnly } }))}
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
        </button>
        <div className="rt-trip__days">
          <label>
            <span className="rt-faint">Most driving a day</span>
            <select
              className="rt-input rt-num"
              value={draft.days.maxDriveHours ?? ''}
              onChange={(e) =>
                setDraft((d) => ({ ...d, days: { ...d.days, maxDriveHours: e.target.value === '' ? null : Number(e.target.value) } }))
              }
            >
              <option value="">No limit</option>
              {MAX_HOURS_CHOICES.map((h) => (
                <option key={h} value={h}>
                  {h} hours
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="rt-faint">Later days start</span>
            <select
              className="rt-input rt-num"
              value={draft.days.startMinutes ?? 'dawn'}
              onChange={(e) =>
                setDraft((d) => ({
                  ...d,
                  days: { ...d.days, startMinutes: e.target.value === 'dawn' ? null : Number(e.target.value) },
                }))
              }
            >
              <option value="dawn">At first light</option>
              {START_CHOICES.map((m) => (
                <option key={m} value={m}>
                  {fmtStart(m)}
                </option>
              ))}
              {draft.days.startMinutes != null && !START_CHOICES.includes(draft.days.startMinutes) && (
                <option value={draft.days.startMinutes}>{fmtStart(draft.days.startMinutes)}</option>
              )}
            </select>
          </label>
        </div>
      </div>

      <div className="rt-trip__submit">
        <button type="submit" className="rt-btn rt-btn--primary" disabled={!canSubmit || resolving} aria-busy={busy || resolving} data-ready={dirty && canSubmit}>
          {(busy || resolving) && <span className="rt-spinner" aria-hidden="true" />}
          {busy || resolving ? 'Plotting route' : 'Plot route'}
        </button>
        {emptyStop !== -1 && (
          <p className="rt-trip__hint">Choose a place for stop {emptyStop + 1}, or remove it.</p>
        )}
        {error && (
          <p className="rt-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </form>
  );
}

function WaypointRow(props: {
  index: number;
  count: number;
  waypoint: DraftWaypoint;
  onPlace: (p: Place) => void;
  onStop: (minutes: number) => void;
  onOvernight: (overnight: boolean) => void;
  onMove: (dir: -1 | 1) => void;
  onRemove: () => void;
}) {
  const { index, count, waypoint, onPlace, onStop, onOvernight, onMove, onRemove } = props;
  const n = index + 1;
  return (
    <>
      <span className="rt-trip__pin rt-trip__pin--via" aria-hidden="true" />
      <div className="rt-trip__way" role="group" aria-label={`Stop ${n}`}>
        <PlaceInput label={`Stop ${n} place`} placeholder={`Stop ${n}: place`} value={waypoint.place} onChange={onPlace} />
        {waypoint.overnight ? (
          <div className="rt-trip__stop rt-trip__stop--night" title="Stays the night here, until the next day starts">
            Night
          </div>
        ) : (
          <div className="rt-trip__stop" title="Minutes parked here. 0 passes straight through.">
            <input
              className="rt-input rt-num"
              type="number"
              min={0}
              max={2880}
              step={5}
              inputMode="numeric"
              aria-label={`Stop ${n} duration in minutes, 0 to pass through`}
              value={waypoint.stopMinutes}
              onChange={(e) => {
                const v = Math.round(Number(e.target.value));
                onStop(Number.isFinite(v) ? Math.min(2880, Math.max(0, v)) : 0);
              }}
            />
            <span>min</span>
          </div>
        )}
        <div className="rt-trip__waybtns">
          <button
            type="button"
            className="rt-btn rt-btn--ghost"
            aria-pressed={!!waypoint.overnight}
            aria-label={`Stay the night at stop ${n}`}
            title="Stay the night here"
            onClick={() => onOvernight(!waypoint.overnight)}
          >
            <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
              <path d="M10.8 2.2a6 6 0 1 0 3 9.6A5 5 0 0 1 10.8 2.2Z" fill="currentColor" />
            </svg>
          </button>
          <button
            type="button"
            className="rt-btn rt-btn--ghost"
            aria-label={`Move stop ${n} earlier`}
            disabled={index === 0}
            onClick={() => onMove(-1)}
          >
            ↑
          </button>
          <button
            type="button"
            className="rt-btn rt-btn--ghost"
            aria-label={`Move stop ${n} later`}
            disabled={index === count - 1}
            onClick={() => onMove(1)}
          >
            ↓
          </button>
          <button type="button" className="rt-btn rt-btn--ghost" aria-label={`Remove stop ${n}`} onClick={onRemove}>
            ×
          </button>
        </div>
      </div>
    </>
  );
}
