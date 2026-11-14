import { useMemo, useState, type RefObject } from 'react';
import type { LayerState, RouteWeather, WeatherGrid } from '../types';
import { fmtUtc } from '../lib/format';
import { GUST_BANDS_MPH, PRECIP_TICKS_IN, gustBandCss, precipCssGradient } from './ramps';
import { RADAR_KEY_MAX, RADAR_KEY_MIN, radarKeyCss } from './radar';
import { readTheme } from './theme';

type LegendView = 'min' | 'compact' | 'open';
const VIEW_KEY = 'roadtripper.legendView';
const WHAT_IT_IS = 'Forecast layer';

/** Short model name for the legend tag, from the weather module's source text. */
function modelName(source: string | undefined): string | null {
  if (!source) return null;
  if (/HRRR/i.test(source)) return 'HRRR';
  if (/GFS/i.test(source)) return 'GFS';
  if (/open-?meteo/i.test(source)) return 'Open-Meteo';
  return null;
}

/** Stored choice if there is one; otherwise minimised on phone-sized screens, compact elsewhere. */
function loadView(): LegendView {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    if (v === 'min' || v === 'compact' || v === 'open') return v;
  } catch {
    /* storage blocked: fall through to the default */
  }
  const small = typeof matchMedia === 'function' && matchMedia('(max-width: 820px)').matches;
  return small ? 'min' : 'compact';
}

/** Only an explicit choice is stored, so the screen-size default keeps applying until the user picks. */
function storeView(view: LegendView): void {
  try {
    localStorage.setItem(VIEW_KEY, view);
  } catch {
    /* storage blocked: the choice just will not persist */
  }
}

interface MapLegendProps {
  layers: LayerState;
  grid: WeatherGrid | null;
  routeWeather: RouteWeather | null;
  /** Root + valid-time nodes are written by the map engine every frame-ish, bypassing React. */
  rootRef: RefObject<HTMLElement | null>;
  validRef: RefObject<HTMLElement | null>;
  /** Explanation for an empty forecast layer, also engine-owned. */
  failRef: RefObject<HTMLElement | null>;
  /** Live-radar status line, also engine-owned. */
  radarRef: RefObject<HTMLElement | null>;
}

/**
 * On-map key for the forecast layer. It always says what the layer is (a model approximation, not radar),
 * which instant it is valid for, and where its data stops.
 */
export default function MapLegend({ layers, grid, routeWeather, rootRef, validRef, radarRef, failRef }: MapLegendProps) {
  const theme = useMemo(() => readTheme(), []);
  const precipBg = useMemo(() => precipCssGradient(theme), [theme]);
  const gustColors = useMemo(() => gustBandCss(theme), [theme]);
  const radarBg = useMemo(() => radarKeyCss(), []);
  const [view, setViewState] = useState<LegendView>(loadView);
  const setView = (next: LegendView) => {
    setViewState(next);
    storeView(next);
  };
  const open = view === 'open';
  const min = view === 'min';
  const anyField = layers.precip || layers.wind || layers.gusts;
  const meta = grid?.meta ?? routeWeather?.meta ?? null;
  const model = modelName(grid?.meta.source);

  return (
    <aside
      className="mv-legend"
      ref={rootRef}
      data-state="idle"
      data-view={view}
      aria-label="Forecast layer legend"
    >
      {/* Minimised: the whole chip is one button. It stays in the DOM so the engine-owned nodes survive. */}
      <button
        type="button"
        className="mv-legend__chip"
        hidden={!min}
        onClick={() => setView('compact')}
        aria-label={`${WHAT_IT_IS}. Show legend.`}
        title={WHAT_IT_IS}
      >
        <span className="mv-legend__swatch" style={{ background: precipBg }} aria-hidden="true" />
      </button>

      <header className="mv-legend__head">
        <span className="mv-legend__title">Forecast model</span>
        <span className="mv-legend__btns">
          <button
            type="button"
            className="mv-legend__toggle"
            aria-expanded={open}
            aria-controls="mv-legend-more"
            onClick={() => setView(open ? 'compact' : 'open')}
          >
            {open ? 'Less' : 'About'}
          </button>
          <button
            type="button"
            className="mv-legend__toggle mv-legend__toggle--min"
            aria-label="Minimise legend"
            title="Minimise"
            onClick={() => setView('min')}
          >
            <span aria-hidden="true">–</span>
          </button>
        </span>
        {model && <span className="mv-legend__tag">{model}</span>}
      </header>

      <div className="mv-legend__valid">
        <span className="mv-legend__k" data-mode="clock">
          Valid
        </span>
        <span className="mv-legend__k" data-mode="composite">
          Composite
        </span>
        {/* Text is owned by the engine (textContent), so React renders no children here. */}
        <span className="mv-spin mv-legend__busy" role="img" aria-label="Loading" />
        <strong ref={validRef} className="mv-legend__v" aria-live="off" />
        {/* Only visible in the minimised chip, so it still shows that radar is switched on. */}
        <span className="mv-legend__livechip" title="Live radar on">
          Radar
        </span>
      </div>

      {/* Always rendered (the engine writes its status line); shown only while the radar layer is switched on. */}
      <section className="mv-legend__radar" aria-label="Live radar">
        <div className="mv-legend__radarhead">
          <span className="mv-legend__livetag">Live radar</span>
          <span className="mv-spin mv-legend__radarbusy" role="img" aria-label="Loading radar" />
        </div>
        <p ref={radarRef as RefObject<HTMLParagraphElement | null>} className="mv-legend__radartext" role="status" />
        <div className="mv-legend__row mv-legend__radarkey">
          <span className="mv-legend__k">dBZ</span>
          <div className="mv-legend__scale">
            <div className="mv-legend__bar" style={{ background: radarBg }} />
            <div className="mv-legend__ticks">
              {[10, 30, 50, 70].map((dbz) => (
                <span key={dbz} style={{ left: `${((dbz - RADAR_KEY_MIN) / (RADAR_KEY_MAX - RADAR_KEY_MIN)) * 100}%` }}>
                  {dbz}
                </span>
              ))}
            </div>
          </div>
        </div>
      </section>

      {anyField ? (
        <div className="mv-legend__rows">
          {layers.precip && (
            <div className="mv-legend__row mv-legend__row--precip">
              <span className="mv-legend__k">Precip in/h</span>
              <div className="mv-legend__scale">
                <div className="mv-legend__bar" style={{ background: precipBg }} />
                <div className="mv-legend__ticks">
                  {PRECIP_TICKS_IN.map((t) => (
                    <span key={t.label} style={{ left: `${t.pos * 100}%` }}>
                      {t.label}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          )}
          {layers.gusts && (
            <div className="mv-legend__row">
              <span className="mv-legend__k">Gust mph</span>
              <div className="mv-legend__scale">
                <div className="mv-legend__bands">
                  {GUST_BANDS_MPH.map((mph, i) => (
                    <span key={mph} style={{ background: gustColors[i] }} />
                  ))}
                </div>
                <div className="mv-legend__ticks mv-legend__ticks--bands">
                  {GUST_BANDS_MPH.map((mph, i) => (
                    <span key={mph} style={{ left: `${(i / GUST_BANDS_MPH.length) * 100}%` }}>
                      {i === GUST_BANDS_MPH.length - 1 ? `${mph}+` : mph}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          )}
          {layers.wind && (
            <div className="mv-legend__row">
              <span className="mv-legend__k">Wind mph</span>
              <div className="mv-legend__streaks">
                <span data-cls="0">
                  <i />
                  under 9
                </span>
                <span data-cls="1">
                  <i />
                  9 to 25
                </span>
                <span data-cls="2">
                  <i />
                  25+
                </span>
              </div>
            </div>
          )}
        </div>
      ) : (
        <p className="mv-legend__note mv-legend__note--always">Forecast layers off.</p>
      )}

      <p className="mv-legend__note mv-legend__note--warn" data-for="partial">
        Part of the trip is past the forecast range.
      </p>
      <p className="mv-legend__note mv-legend__note--warn" data-for="nocover">
        Clock is outside the forecast range.
      </p>
      {/* Engine-owned: says why the layer is empty (rate limit, network...) and when it should return. */}
      <p ref={failRef as RefObject<HTMLParagraphElement | null>} className="mv-legend__note mv-legend__note--warn" data-for="nodata" />
      <p className="mv-legend__note" data-for="nogrid">
        Map forecast not loaded.
      </p>

      <div className="mv-legend__more" id="mv-legend-more">
        {/* A key and the source line only. */}
        <ul className="mv-legend__key">
          {(layers.wind || layers.gusts) && (
            <li>
              <span className="mv-legend__vane" aria-hidden="true" />
              Pins: wind direction, {layers.gusts || !layers.wind ? 'gust (G)' : 'wind (W)'} mph at your arrival
            </li>
          )}
          <li>Tint: forecast coverage</li>
          <li>Squares: road reports. Solid = active when you pass, dashed = reported now, faded = other times</li>
          <li>Discs: traffic cameras. Click to view</li>
          <li>Triangles: weather alerts</li>
        </ul>
        {meta && (
          <footer className="mv-legend__foot">
            <span className="mv-legend__src" title={meta.source}>
              {meta.source}
            </span>
            <span>{meta.modelRunUtcMs != null ? `Run ${fmtUtc(meta.modelRunUtcMs)}` : `Fetched ${fmtUtc(meta.fetchedAtMs)}`}</span>
            {grid && (
              <span>
                {grid.stepDeg}° grid · {grid.cellCount} cells
              </span>
            )}
            {meta.attribution && <span className="mv-legend__attr">{meta.attribution}</span>}
          </footer>
        )}
      </div>
    </aside>
  );
}
