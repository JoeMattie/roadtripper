/**
 * Forecast field for the map.
 *
 * GridFrame   : the WeatherGrid collapsed to one instant (linear blend of the two bracketing model steps).
 * FieldTexture: rasterises a GridFrame to a small canvas laid out in Web-Mercator space, which MapLibre
 *               stretches over the grid's bounding box as a `canvas` source (so pan/zoom cost nothing).
 *
 * The grid is a corridor around the route: cells outside it are NaN. Both classes carry a validity mask and
 * the raster fades to transparent over ~1.5 cells at the corridor edge, so no weather is implied where the
 * model was never queried.
 */
import type { WeatherGrid } from '../types';
import { KPH_TO_MPH } from '../lib/format';
import { GUST_BAND_ALPHA, GUST_BANDS_MPH, PRECIP_MIN_MM, buildPrecipLut, gustBandColors, precipPos } from './ramps';
import type { MapTheme, RGB } from './theme';

const D2R = Math.PI / 180;
/** Normalised Web-Mercator y (0 = north edge of the world, 1 = south). */
export const mercY = (lat: number): number => 0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * D2R) / 2)) / (2 * Math.PI);
export const mercX = (lng: number): number => (lng + 180) / 360;
export const latFromMercY = (y: number): number => Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) / D2R;
export const lngFromMercX = (x: number): number => x * 360 - 180;

export interface WindSample {
  /** km/h, eastward / northward. */
  u: number;
  v: number;
  /** 0..1 data validity at the point (bilinear of the cell mask). */
  mask: number;
}

/** Linear blend of one value between two time steps, tolerating NaN on either side. False if both are NaN. */
function blend(src: Float32Array, dst: Float32Array, c: number, a0: number, a1: number, f: number): boolean {
  const a = src[a0];
  const b = src[a1];
  const fa = a === a; // not NaN
  const fb = b === b;
  if (fa && fb) dst[c] = a + (b - a) * f;
  else if (fa) dst[c] = a;
  else if (fb) dst[c] = b;
  else {
    dst[c] = 0;
    return false;
  }
  return true;
}

export class GridFrame {
  readonly grid: WeatherGrid;
  readonly nLat: number;
  readonly nLng: number;
  readonly dLat: number;
  readonly dLng: number;
  readonly precip: Float32Array;
  readonly gust: Float32Array;
  readonly u: Float32Array;
  readonly v: Float32Array;
  /** 1 where the cell has data at this instant, else 0. */
  readonly mask: Float32Array;
  /** True when the requested time lies inside the grid's time axis. */
  inCoverage = false;
  /** Sim time the frame currently represents (NaN before the first update). */
  tMs = NaN;
  /** Cells with data at the current instant. 0 inside coverage means every request failed or was empty. */
  validCells = 0;
  /** Composite mode only: cells with model data whose arrival time is outside the grid's time range. */
  uncoveredCells = 0;
  /** Bumped whenever the blended arrays change; consumers compare to know when to redraw. */
  version = 0;
  private lastI0 = -1;
  private lastF = -1;

  constructor(grid: WeatherGrid) {
    this.grid = grid;
    this.nLat = grid.lats.length;
    this.nLng = grid.lngs.length;
    this.dLat = this.nLat > 1 ? (grid.lats[this.nLat - 1] - grid.lats[0]) / (this.nLat - 1) : grid.stepDeg || 1;
    this.dLng = this.nLng > 1 ? (grid.lngs[this.nLng - 1] - grid.lngs[0]) / (this.nLng - 1) : grid.stepDeg || 1;
    const cells = this.nLat * this.nLng;
    this.precip = new Float32Array(cells);
    this.gust = new Float32Array(cells);
    this.u = new Float32Array(cells);
    this.v = new Float32Array(cells);
    this.mask = new Float32Array(cells);
  }

  get coverageStartMs(): number {
    return this.grid.timesUtcMs[0] ?? NaN;
  }
  get coverageEndMs(): number {
    return this.grid.timesUtcMs[this.grid.timesUtcMs.length - 1] ?? NaN;
  }

  /** Blend the grid to `tMs`. Cheap no-op when the clock moved less than ~15 s of forecast time. */
  update(tMs: number): void {
    const times = this.grid.timesUtcMs;
    const n = times.length;
    const cells = this.nLat * this.nLng;
    this.tMs = tMs;
    if (n === 0 || cells === 0 || !Number.isFinite(tMs) || tMs < times[0] || tMs > times[n - 1]) {
      if (this.inCoverage || this.lastI0 !== -2) {
        this.inCoverage = false;
        this.validCells = 0;
        this.uncoveredCells = 0;
        this.lastI0 = -2;
        this.version++;
      }
      return;
    }
    // Bracketing steps.
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= tMs) lo = mid;
      else hi = mid;
    }
    const span = times[hi] - times[lo];
    const f = span > 0 ? (tMs - times[lo]) / span : 0;
    if (this.inCoverage && lo === this.lastI0 && Math.abs(f - this.lastF) < 0.004) return;
    this.inCoverage = true;
    this.lastI0 = lo;
    this.lastF = f;
    this.version++;

    this.uncoveredCells = 0;
    let valid = 0;
    for (let c = 0; c < cells; c++) if (this.blendCell(c, lo, hi, f)) valid++;
    this.validCells = valid;
  }

  /**
   * Composite mode: every cell is blended at its own time (the vehicle's arrival at the nearest route point).
   * Cells whose time falls outside the grid's time axis are left empty, never clamped to the nearest hour.
   */
  updateComposite(cellTimes: Float64Array): void {
    const times = this.grid.timesUtcMs;
    const n = times.length;
    const cells = this.nLat * this.nLng;
    this.tMs = NaN;
    this.lastI0 = -3; // forces a full recompute when the frame returns to clock mode
    this.version++;
    let valid = 0;
    let uncovered = 0;
    for (let c = 0; c < cells; c++) {
      const t = cellTimes[c];
      if (n === 0 || !(t >= times[0] && t <= times[n - 1])) {
        this.clearCell(c);
        // Only count cells the model actually has data for; the corridor's NaN surround is not "uncovered".
        if (n > 0 && this.grid.windKph[c] === this.grid.windKph[c]) uncovered++;
        continue;
      }
      let lo = 0;
      let hi = n - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (times[mid] <= t) lo = mid;
        else hi = mid;
      }
      const span = times[hi] - times[lo];
      if (this.blendCell(c, lo, hi, span > 0 ? (t - times[lo]) / span : 0)) valid++;
    }
    this.validCells = valid;
    this.uncoveredCells = uncovered;
    this.inCoverage = valid > 0;
  }

  private clearCell(c: number): void {
    this.precip[c] = 0;
    this.gust[c] = 0;
    this.u[c] = 0;
    this.v[c] = 0;
    this.mask[c] = 0;
  }

  /** Blend one cell between time steps `lo` and `hi`. Returns whether the cell has any data. */
  private blendCell(c: number, lo: number, hi: number, f: number): boolean {
    const g = this.grid;
    const cells = this.nLat * this.nLng;
    const a0 = lo * cells + c;
    const a1 = hi * cells + c;
    const p = blend(g.precipMm, this.precip, c, a0, a1, f);
    const q = blend(g.gustKph, this.gust, c, a0, a1, f);
    const r = blend(g.windU, this.u, c, a0, a1, f);
    const s = blend(g.windV, this.v, c, a0, a1, f);
    const ok = p || q || (r && s);
    this.mask[c] = ok ? 1 : 0;
    return ok;
  }

  /** Bilinear wind at a point, weighted by the validity mask. Returns mask 0 outside the corridor. */
  sampleWind(lat: number, lng: number, out: WindSample): WindSample {
    out.u = 0;
    out.v = 0;
    out.mask = 0;
    if (!this.inCoverage) return out;
    const gx = (lng - this.grid.lngs[0]) / this.dLng;
    const gy = (lat - this.grid.lats[0]) / this.dLat;
    if (gx < -1 || gy < -1 || gx > this.nLng || gy > this.nLat) return out;
    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    const fx = gx - x0;
    const fy = gy - y0;
    let wSum = 0;
    for (let k = 0; k < 4; k++) {
      const xi = x0 + (k & 1);
      const yi = y0 + (k >> 1);
      if (xi < 0 || yi < 0 || xi >= this.nLng || yi >= this.nLat) continue;
      const c = yi * this.nLng + xi;
      const w = (k & 1 ? fx : 1 - fx) * (k >> 1 ? fy : 1 - fy) * this.mask[c];
      if (w <= 0) continue;
      out.u += w * this.u[c];
      out.v += w * this.v[c];
      wSum += w;
    }
    if (wSum > 0) {
      out.u /= wSum;
      out.v /= wSum;
    }
    out.mask = wSum;
    return out;
  }

  /** Validity only (cheaper than sampleWind); used to spawn particles and estimate visible coverage. */
  maskAt(lat: number, lng: number): number {
    const gx = Math.round((lng - this.grid.lngs[0]) / this.dLng);
    const gy = Math.round((lat - this.grid.lats[0]) / this.dLat);
    if (gx < 0 || gy < 0 || gx >= this.nLng || gy >= this.nLat) return 0;
    return this.mask[gy * this.nLng + gx];
  }
}

export interface FieldRenderOptions {
  precip: boolean;
  gusts: boolean;
}

/** Margin, in grid cells, added around the grid so the edge fade has room to reach zero. */
const MARGIN_CELLS = 1.5;
const MAX_TEXELS = 600_000;
const TEXELS_PER_CELL = 16;

const smooth = (e0: number, e1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

export class FieldTexture {
  readonly canvas: HTMLCanvasElement;
  /** Corner coordinates for the MapLibre canvas source: TL, TR, BR, BL as [lng, lat]. */
  readonly coordinates: [[number, number], [number, number], [number, number], [number, number]];
  readonly width: number;
  readonly height: number;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly image: ImageData;
  private readonly colIdx: Int32Array;
  private readonly colW: Float32Array;
  private readonly rowIdx: Int32Array;
  private readonly rowW: Float32Array;
  private readonly tmpP: Float32Array;
  private readonly tmpG: Float32Array;
  private readonly tmpM: Float32Array;
  private readonly accP: Float32Array;
  private readonly accG: Float32Array;
  private readonly accM: Float32Array;
  private readonly precipLut: Uint8ClampedArray;
  private readonly gustColors: RGB[];
  private readonly veil: RGB;

  constructor(frame: GridFrame, theme: MapTheme) {
    const { grid, nLat, nLng, dLat, dLng } = frame;
    const lng0 = grid.lngs[0] - MARGIN_CELLS * dLng;
    const lng1 = grid.lngs[nLng - 1] + MARGIN_CELLS * dLng;
    const lat0 = Math.max(-84, grid.lats[0] - MARGIN_CELLS * dLat);
    const lat1 = Math.min(84, grid.lats[nLat - 1] + MARGIN_CELLS * dLat);
    const yTop = mercY(lat1);
    const yBot = mercY(lat0);
    const aspect = (yBot - yTop) / ((lng1 - lng0) / 360); // height / width in mercator space

    let w = Math.round((nLng + 2 * MARGIN_CELLS) * TEXELS_PER_CELL);
    let h = Math.round(w * aspect);
    const over = (w * h) / MAX_TEXELS;
    if (over > 1) {
      w = Math.round(w / Math.sqrt(over));
      h = Math.round(h / Math.sqrt(over));
    }
    this.width = w = Math.max(8, w);
    this.height = h = Math.max(8, h);

    this.canvas = document.createElement('canvas');
    this.canvas.width = w;
    this.canvas.height = h;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas unavailable');
    this.ctx = ctx;
    this.image = ctx.createImageData(w, h);
    this.coordinates = [
      [lng0, lat1],
      [lng1, lat1],
      [lng1, lat0],
      [lng0, lat0],
    ];

    // Quadratic B-spline taps (3 per axis): C1-smooth upsampling without the diamond artefacts of bilinear.
    const taps = (g: number, n: number, idx: Int32Array, wts: Float32Array, at: number) => {
      const i = Math.round(g);
      const d = g - i;
      const ws = [0.5 * (0.5 - d) * (0.5 - d), 0.75 - d * d, 0.5 * (0.5 + d) * (0.5 + d)];
      for (let k = 0; k < 3; k++) {
        const j = i + k - 1;
        idx[at + k] = j >= 0 && j < n ? j : -1;
        wts[at + k] = ws[k];
      }
    };
    this.colIdx = new Int32Array(w * 3);
    this.colW = new Float32Array(w * 3);
    for (let x = 0; x < w; x++) {
      const lng = lng0 + ((x + 0.5) / w) * (lng1 - lng0);
      taps((lng - grid.lngs[0]) / dLng, nLng, this.colIdx, this.colW, x * 3);
    }
    this.rowIdx = new Int32Array(h * 3);
    this.rowW = new Float32Array(h * 3);
    for (let y = 0; y < h; y++) {
      const lat = latFromMercY(yTop + ((y + 0.5) / h) * (yBot - yTop));
      taps((lat - grid.lats[0]) / dLat, nLat, this.rowIdx, this.rowW, y * 3);
    }

    this.tmpP = new Float32Array(nLat * w);
    this.tmpG = new Float32Array(nLat * w);
    this.tmpM = new Float32Array(nLat * w);
    this.accP = new Float32Array(w);
    this.accG = new Float32Array(w);
    this.accM = new Float32Array(w);
    this.precipLut = buildPrecipLut(theme);
    this.gustColors = gustBandColors(theme);
    this.veil = [150, 176, 214];
  }

  clear(): void {
    this.ctx.clearRect(0, 0, this.width, this.height);
  }

  /** Rasterise the frame. ~1-3 ms for a route-scale corridor; callers throttle to forecast-time changes. */
  render(frame: GridFrame, opts: FieldRenderOptions): void {
    if (!frame.inCoverage || (!opts.precip && !opts.gusts)) {
      this.clear();
      return;
    }
    const w = this.width;
    const h = this.height;
    const { nLat, nLng, precip, gust, mask } = frame;
    const { colIdx, colW, rowIdx, rowW, tmpP, tmpG, tmpM, accP, accG, accM } = this;

    // Horizontal pass: grid rows -> texture columns, mask-weighted.
    for (let j = 0; j < nLat; j++) {
      const row = j * nLng;
      const out = j * w;
      for (let x = 0; x < w; x++) {
        let sp = 0;
        let sg = 0;
        let sm = 0;
        for (let k = 0; k < 3; k++) {
          const ci = colIdx[x * 3 + k];
          if (ci < 0) continue;
          const wt = colW[x * 3 + k] * mask[row + ci];
          if (wt === 0) continue;
          sp += wt * precip[row + ci];
          sg += wt * gust[row + ci];
          sm += wt;
        }
        tmpP[out + x] = sp;
        tmpG[out + x] = sg;
        tmpM[out + x] = sm;
      }
    }

    const data = this.image.data;
    const lut = this.precipLut;
    const gc = this.gustColors;
    const veil = this.veil;
    const bandLo = GUST_BANDS_MPH[0];
    const bandStep = GUST_BANDS_MPH[1] - GUST_BANDS_MPH[0];
    const lastBand = GUST_BANDS_MPH.length - 1;

    // Vertical pass + colour.
    for (let y = 0; y < h; y++) {
      accP.fill(0);
      accG.fill(0);
      accM.fill(0);
      for (let k = 0; k < 3; k++) {
        const rj = rowIdx[y * 3 + k];
        if (rj < 0) continue;
        const wt = rowW[y * 3 + k];
        const src = rj * w;
        for (let x = 0; x < w; x++) {
          accP[x] += wt * tmpP[src + x];
          accG[x] += wt * tmpG[src + x];
          accM[x] += wt * tmpM[src + x];
        }
      }
      let o = y * w * 4;
      for (let x = 0; x < w; x++, o += 4) {
        const m = accM[x];
        if (m < 0.04) {
          data[o + 3] = 0;
          continue;
        }
        const edge = smooth(0.12, 0.78, m);
        // Coverage veil: a barely-there tint so "dry" is distinguishable from "no data".
        let r = veil[0];
        let g = veil[1];
        let b = veil[2];
        let a = 0.05;

        if (opts.precip) {
          const mm = accP[x] / m;
          if (mm > PRECIP_MIN_MM) {
            const li = Math.round(precipPos(mm) * 255) * 4;
            const pa = lut[li + 3] / 255;
            const na = pa + a * (1 - pa);
            r = (lut[li] * pa + r * a * (1 - pa)) / na;
            g = (lut[li + 1] * pa + g * a * (1 - pa)) / na;
            b = (lut[li + 2] * pa + b * a * (1 - pa)) / na;
            a = na;
          }
        }
        // Gust bands go over precipitation: they are the rarer, higher-stakes signal for a tall vehicle.
        if (opts.gusts) {
          const mph = (accG[x] / m) * KPH_TO_MPH;
          if (mph >= bandLo) {
            const pos = (mph - bandLo) / bandStep;
            const band = Math.min(lastBand, Math.floor(pos));
            const frac = pos - band;
            // Stepped isotach bands, but each step is a short smooth ramp in value space so the edge stays
            // anti-aliased when the low-res texture is stretched. A brighter rim marks each band's lower edge.
            const t = smooth(0, 0.16, frac);
            const prevA = band > 0 ? GUST_BAND_ALPHA[band - 1] : 0;
            const c0 = gc[Math.max(0, band - 1)];
            const c1 = gc[band];
            const rim = pos < lastBand + 1 ? 0.2 * t * (1 - smooth(0.1, 0.34, frac)) : 0;
            const ga = prevA + (GUST_BAND_ALPHA[band] - prevA) * t + rim;
            const na = ga + a * (1 - ga);
            r = ((c0[0] + (c1[0] - c0[0]) * t) * ga + r * a * (1 - ga)) / na;
            g = ((c0[1] + (c1[1] - c0[1]) * t) * ga + g * a * (1 - ga)) / na;
            b = ((c0[2] + (c1[2] - c0[2]) * t) * ga + b * a * (1 - ga)) / na;
            a = na;
          }
        }
        data[o] = r;
        data[o + 1] = g;
        data[o + 2] = b;
        data[o + 3] = a * edge * 255;
      }
    }
    this.ctx.putImageData(this.image, 0, 0);
  }
}
