/**
 * Live radar: NOAA/NWS MRMS quality-controlled base reflectivity (1 km CONUS mosaic) from NCEP's public
 * GeoServer, drawn as WMS raster tiles.
 *
 * This is an OBSERVATION of the present. The engine decides when it may be drawn (only while the sim clock
 * is close to now, never in composite view); this class only owns the map source/layer and keeps it fresh:
 *  - it reads the newest frame time from the WMS capabilities (so the legend can show the real observation
 *    time and every tile comes from the same frame),
 *  - refreshes every few minutes while active (the caller's frame loop stops in background tabs, which
 *    pauses refreshes for free),
 *  - and reports tile failures as a status instead of throwing or logging.
 */
import type { Map as MlMap, RasterTileSource } from 'maplibre-gl';

const WMS = 'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows';
const LAYER = 'conus_bref_qcd';
const TILE_PX = 256;
const REFRESH_MS = 4 * 60_000;
const RETRY_MS = 45_000;
const CAPS_TIMEOUT_MS = 10_000;
/** Tiles that must fail (with none succeeding) since the last refresh before the layer is called unavailable. */
const ERROR_LIMIT = 4;

export const RADAR_SOURCE_ID = 'mv-radar';
export const RADAR_LAYER_ID = 'mv-radar';
export const RADAR_ATTRIBUTION =
  'Radar: <a href="https://www.nssl.noaa.gov/projects/mrms/" target="_blank" rel="noopener">NOAA/NWS MRMS</a>';

export type RadarStatus = 'idle' | 'loading' | 'on' | 'error';

/** dBZ colour key approximating the GeoServer default reflectivity style the tiles are drawn with. */
export const RADAR_KEY: { dbz: number; color: string }[] = [
  { dbz: 5, color: '#8f9bb5' },
  { dbz: 10, color: '#4f74b9' },
  { dbz: 15, color: '#4ab4d8' },
  { dbz: 20, color: '#22d13c' },
  { dbz: 30, color: '#0c8a1e' },
  { dbz: 35, color: '#f3e21c' },
  { dbz: 40, color: '#efb416' },
  { dbz: 45, color: '#ef7a16' },
  { dbz: 50, color: '#e01616' },
  { dbz: 55, color: '#a50e0e' },
  { dbz: 60, color: '#f4f4f4' },
  { dbz: 65, color: '#e672ee' },
  { dbz: 70, color: '#8a2be2' },
];
export const RADAR_KEY_MIN = RADAR_KEY[0].dbz;
export const RADAR_KEY_MAX = RADAR_KEY[RADAR_KEY.length - 1].dbz;

export function radarKeyCss(): string {
  const span = RADAR_KEY_MAX - RADAR_KEY_MIN;
  return `linear-gradient(90deg, ${RADAR_KEY.map((s) => `${s.color} ${(((s.dbz - RADAR_KEY_MIN) / span) * 100).toFixed(1)}%`).join(', ')})`;
}

function tileUrl(timeIso: string | null, bust: number | null): string {
  const q =
    `service=WMS&version=1.1.1&request=GetMap&layers=${LAYER}&styles=&format=image/png&transparent=true` +
    `&srs=EPSG:3857&width=${TILE_PX}&height=${TILE_PX}&bbox={bbox-epsg-3857}`;
  // With a frame time every tile is the same observation; without one, fall back to "latest" + a cache-buster.
  return `${WMS}?${q}${timeIso ? `&time=${encodeURIComponent(timeIso)}` : ''}${bust != null ? `&_=${bust}` : ''}`;
}

export class RadarLayer {
  status: RadarStatus = 'idle';
  /** Time of the radar frame on screen, when the server told us. */
  observedMs: number | null = null;
  /** When we last asked for a fresh frame (used as the label if the observation time is unknown). */
  fetchedMs: number | null = null;
  /** Bumped on every change the legend should re-read. */
  version = 0;

  private readonly map: MlMap;
  private readonly beforeId: () => string | undefined;
  private active = false;
  private timeIso: string | null = null;
  private nextRefreshAt = 0;
  private refreshing: AbortController | null = null;
  private tileErrors = 0;
  private tileOk = 0;
  private destroyed = false;
  /** A new frame was requested; stay 'loading' until MapLibre reports the source's visible tiles are in. */
  private awaitingTiles = false;

  constructor(map: MlMap, beforeId: () => string | undefined) {
    this.map = map;
    this.beforeId = beforeId;
    map.on('error', this.onMapError);
    map.on('sourcedata', this.onSourceData);
  }

  /** Whether the layer may be drawn right now. Inactive = hidden, no tile requests, no refreshes. */
  setActive(active: boolean): void {
    if (active === this.active) return;
    this.active = active;
    if (active) {
      this.nextRefreshAt = 0; // refresh on the next tick: what we have may be stale
      if (this.status === 'idle' || this.status === 'error') this.setStatus('loading');
    }
    this.syncVisibility();
  }

  /** Call from the frame loop. */
  tick(): void {
    if (!this.active || this.destroyed) return;
    if (this.awaitingTiles && this.status !== 'error' && this.map.getSource(RADAR_SOURCE_ID)) {
      // True as soon as every tile in view has settled, and immediately when none are needed (outside CONUS).
      if (this.map.isSourceLoaded(RADAR_SOURCE_ID)) {
        this.awaitingTiles = false;
        this.setStatus('on');
      }
    }
    if (!this.refreshing && Date.now() >= this.nextRefreshAt) void this.refresh();
  }

  /** The style was (re)loaded: our source and layer are gone and must be re-added on demand. */
  onStyleLoad(): void {
    if (this.active) {
      this.ensureLayer();
      this.syncVisibility();
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.refreshing?.abort();
    this.map.off('error', this.onMapError);
    this.map.off('sourcedata', this.onSourceData);
  }

  private setStatus(status: RadarStatus): void {
    if (status !== this.status) {
      this.status = status;
      this.version++;
    }
  }

  private async refresh(): Promise<void> {
    const ctrl = new AbortController();
    this.refreshing = ctrl;
    const timer = setTimeout(() => ctrl.abort(), CAPS_TIMEOUT_MS);
    let timeIso: string | null = null;
    try {
      const res = await fetch(`${WMS}?service=WMS&version=1.3.0&request=GetCapabilities`, { signal: ctrl.signal, cache: 'no-store' });
      if (res.ok) {
        // <Dimension name="time" default="2026-11-14T05:17:56Z" ...>: the newest frame.
        const m = /<Dimension[^>]*name="time"[^>]*default="([^"]+)"/.exec(await res.text());
        if (m && Number.isFinite(Date.parse(m[1]))) timeIso = m[1];
      }
    } catch {
      /* capabilities unreachable: still try the tiles without a frame time */
    } finally {
      clearTimeout(timer);
      this.refreshing = null;
    }
    if (this.destroyed || !this.active) return;

    const now = Date.now();
    this.fetchedMs = now;
    this.nextRefreshAt = now + (timeIso ? REFRESH_MS : RETRY_MS);
    const retry = this.status === 'error';
    const changed = timeIso !== this.timeIso || !timeIso || retry;
    this.timeIso = timeIso;
    this.observedMs = timeIso ? Date.parse(timeIso) : null;
    this.version++;
    if (changed || !this.map.getSource(RADAR_SOURCE_ID)) {
      this.tileErrors = 0;
      this.tileOk = 0;
      const url = tileUrl(timeIso, !timeIso || retry ? Math.floor(now / 60_000) : null);
      const src = this.map.getSource(RADAR_SOURCE_ID) as RasterTileSource | undefined;
      if (src) src.setTiles([url]);
      else this.ensureLayer(url);
    }
    // tick() promotes 'loading' to 'on' once the visible tiles are in; tile failures flip it to 'error'.
    if (this.map.getLayer(RADAR_LAYER_ID)) {
      this.awaitingTiles = true;
      if (retry) this.setStatus('loading');
    }
    this.syncVisibility();
  }

  private ensureLayer(url: string = tileUrl(this.timeIso, this.timeIso ? null : Math.floor(Date.now() / 60_000))): void {
    const map = this.map;
    try {
      if (!map.getSource(RADAR_SOURCE_ID)) {
        map.addSource(RADAR_SOURCE_ID, {
          type: 'raster',
          tiles: [url],
          tileSize: TILE_PX,
          minzoom: 2,
          maxzoom: 9, // 1 km data: no point asking for finer tiles, MapLibre overzooms
          bounds: [-130, 20, -60, 55], // contiguous US; nothing is requested outside it
          attribution: RADAR_ATTRIBUTION,
        });
      }
      if (!map.getLayer(RADAR_LAYER_ID)) {
        map.addLayer(
          {
            id: RADAR_LAYER_ID,
            type: 'raster',
            source: RADAR_SOURCE_ID,
            layout: { visibility: 'none' },
            paint: { 'raster-opacity': 0.72, 'raster-fade-duration': 250, 'raster-resampling': 'linear' },
          },
          this.beforeId(),
        );
      }
    } catch {
      this.setStatus('error');
    }
  }

  private syncVisibility(): void {
    const map = this.map;
    if (!map.getLayer(RADAR_LAYER_ID)) return;
    const want = this.active ? 'visible' : 'none';
    if (map.getLayoutProperty(RADAR_LAYER_ID, 'visibility') !== want) map.setLayoutProperty(RADAR_LAYER_ID, 'visibility', want);
  }

  // Having a listener for the map's 'error' event is also what keeps MapLibre from console.error-ing failed tiles.
  private onMapError = (e: unknown): void => {
    if ((e as { sourceId?: string }).sourceId !== RADAR_SOURCE_ID) return;
    this.tileErrors++;
    if (this.tileOk === 0 && this.tileErrors >= ERROR_LIMIT && this.active) {
      this.setStatus('error');
      this.nextRefreshAt = Math.min(this.nextRefreshAt, Date.now() + RETRY_MS);
    }
  };

  private onSourceData = (e: unknown): void => {
    const ev = e as { sourceId?: string; tile?: { state?: string } };
    if (ev.sourceId !== RADAR_SOURCE_ID || !ev.tile || ev.tile.state !== 'loaded') return;
    this.tileOk++;
    if (this.active && this.status === 'error') this.setStatus('on');
  };
}
