import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { LayerState } from '../types';
import './panels.css';

const LAYERS: { key: 'precip' | 'wind' | 'gusts' | 'alerts' | 'roads' | 'cameras'; label: string; color: string; title: string }[] = [
  { key: 'precip', label: 'Precip', color: 'var(--precip)', title: 'Forecast precipitation' },
  { key: 'wind', label: 'Wind', color: 'var(--wind)', title: 'Forecast wind' },
  { key: 'gusts', label: 'Gusts', color: 'var(--gust)', title: 'Forecast gusts' },
  { key: 'alerts', label: 'Alerts', color: 'var(--hz-2)', title: 'Weather alert areas' },
  { key: 'roads', label: 'Roads', color: 'var(--temp)', title: 'Caltrans and ODOT road conditions' },
  { key: 'cameras', label: 'Cameras', color: 'var(--text)', title: 'Traffic cameras' },
];

const RADAR_COLOR = 'var(--hz-1)';

export default function LayerToggles(props: {
  layers: LayerState;
  onChange: (layers: LayerState) => void;
  followVehicle: boolean;
  onFollowChange: (v: boolean) => void;
}) {
  const { layers, onChange, followVehicle, onFollowChange } = props;
  const composite = !!layers.composite;
  // Phones (<= 520px, see panels.css) collapse the cluster behind one button.
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  return (
    <div className="rt-layers" role="group" aria-label="Map layers" data-open={open} ref={root}>
      <button type="button" className="rt-layers__menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="rt-layers__dots" aria-hidden="true">
          {LAYERS.filter((l) => layers[l.key]).map((l) => (
            <i key={l.key} style={{ '--key': l.color } as CSSProperties} />
          ))}
          {layers.radar && <i style={{ '--key': RADAR_COLOR } as CSSProperties} />}
          {composite && <b>Composite</b>}
        </span>
        Layers
      </button>
      <div className="rt-layers__items">
      {LAYERS.map((l) => (
        <button
          key={l.key}
          type="button"
          className="rt-layers__btn"
          style={{ '--key': l.color } as CSSProperties}
          aria-pressed={!!layers[l.key]}
          title={l.title}
          onClick={() => onChange({ ...layers, [l.key]: !layers[l.key] })}
        >
          {l.label}
        </button>
      ))}
      {/* Live observation, not a forecast layer: tagged so it is never mistaken for one. */}
      <button
        type="button"
        className="rt-layers__btn rt-layers__btn--live"
        style={{ '--key': RADAR_COLOR } as CSSProperties}
        aria-pressed={!!layers.radar}
        title="Live NOAA radar"
        onClick={() => onChange({ ...layers, radar: !layers.radar })}
      >
        Radar
        <span className="rt-layers__live">Live</span>
        <small>Shown when the clock is near now</small>
      </button>
      <span className="rt-layers__sep" aria-hidden="true" />
      {/* View mode, not a layer: which forecast hour the field shows. */}
      <div className="rt-layers__mode" role="group" aria-label="Forecast time shown on the map">
        <button
          type="button"
          aria-pressed={!composite}
          title="Forecast at the clock time"
          onClick={() => composite && onChange({ ...layers, composite: false })}
        >
          At clock time
        </button>
        <button
          type="button"
          aria-pressed={composite}
          title="Forecast for when you pass each point"
          onClick={() => !composite && onChange({ ...layers, composite: true })}
        >
          Composite
        </button>
      </div>
      <span className="rt-layers__hint">
        {composite
          ? 'Forecast for when you pass each point.'
          : 'Forecast at the clock time.'}
      </span>
      <span className="rt-layers__sep" aria-hidden="true" />
      <button
        type="button"
        className="rt-layers__btn"
        style={{ '--key': 'var(--accent)' } as CSSProperties}
        aria-pressed={followVehicle}
        title="Keep the map centred on the vehicle"
        onClick={() => onFollowChange(!followVehicle)}
      >
        Follow
      </button>
      </div>
    </div>
  );
}
