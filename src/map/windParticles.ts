/**
 * Wind streaks: particles advected by the forecast wind (windU / windV) and drawn on a 2D overlay canvas.
 *
 * Particles and their trails live in geographic (Web-Mercator) space, not screen space, and the canvas is
 * fully redrawn each frame from those positions. That keeps streaks glued to the map while it pans, zooms
 * or follows the vehicle, with no smear and no reset on camera moves. Particles only spawn and survive
 * where the grid has data, so streaks stop at the corridor edge.
 */
import type { Map as MlMap } from 'maplibre-gl';
import { latFromMercY, lngFromMercX, mercX, mercY, type GridFrame, type WindSample } from './fieldRenderer';
import { hexToRgb, mixRgb, type MapTheme } from './theme';

const CAP = 2600;
const LITE_CAP = 900;
/** Trail points kept per particle. */
const K = 12;
/** Seconds between trail points. */
const PUSH_S = 0.04;
/** One particle per this many CSS px^2 of visible corridor. */
const AREA_PER_PARTICLE = 760;
/** Screen px per second for each km/h of wind, plus a floor so calm air still drifts visibly. */
const PX_PER_KPH = 1.15;
const MIN_PX_S = 5;

const DEAD = 0;
const ALIVE = 1;
const DYING = 2;

export class WindParticles {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private readonly hx = new Float64Array(CAP);
  private readonly hy = new Float64Array(CAP);
  private readonly tx = new Float64Array(CAP * K);
  private readonly ty = new Float64Array(CAP * K);
  private readonly age = new Float32Array(CAP);
  private readonly life = new Float32Array(CAP);
  private readonly kph = new Float32Array(CAP);
  private readonly state = new Uint8Array(CAP);
  private readonly dieSteps = new Uint8Array(CAP);
  private ring = 0;
  private pushAcc = 0;
  private target = 0;
  private frameNo = 0;
  private lastView = '';
  private lastFrameVersion = -1;
  private dirty = false;
  private readonly sample: WindSample = { u: 0, v: 0, mask: 0 };
  private readonly styles: { color: string; width: number; alpha: number }[];
  /** Reduced-motion mode: streaks are pre-integrated and held still instead of animated. */
  private readonly still: boolean;

  /** Phones / coarse pointers: fewer particles and a lower backing-store resolution. */
  private readonly lite: boolean;

  constructor(theme: MapTheme, still: boolean, lite = false) {
    this.lite = lite;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'mv-wind-canvas';
    this.canvas.setAttribute('aria-hidden', 'true');
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas unavailable');
    this.ctx = ctx;
    this.still = still;
    const base = hexToRgb(theme.wind);
    const css = (c: number[]) => `rgb(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])})`;
    // Three speed classes: calm, breezy, strong. Brighter and heavier as the wind picks up.
    this.styles = [
      { color: css(mixRgb(base, [120, 150, 170], 0.45)), width: 1, alpha: 0.38 },
      { color: css(base), width: 1.25, alpha: 0.7 },
      { color: css(mixRgb(base, [255, 255, 255], 0.5)), width: 1.6, alpha: 0.95 },
    ];
  }

  resize(cssW: number, cssH: number): void {
    const dpr = Math.min(window.devicePixelRatio || 1, this.lite ? 1.5 : 2);
    if (cssW === this.w && cssH === this.h && dpr === this.dpr) return;
    this.w = cssW;
    this.h = cssH;
    this.dpr = dpr;
    this.canvas.width = Math.max(1, Math.round(cssW * dpr));
    this.canvas.height = Math.max(1, Math.round(cssH * dpr));
    this.canvas.style.width = `${cssW}px`;
    this.canvas.style.height = `${cssH}px`;
  }

  /** Drop every particle (grid replaced, layer toggled off). */
  reset(): void {
    this.state.fill(DEAD);
    this.target = 0;
    this.lastView = '';
    this.clear();
  }

  clear(): void {
    if (!this.dirty) return;
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.dirty = false;
  }

  /** Advance and draw one frame. `dtMs` is wall-clock time since the previous frame. */
  frame(map: MlMap, frame: GridFrame, dtMs: number): void {
    if (!frame.inCoverage || this.w === 0) {
      if (this.target !== 0) this.reset();
      else this.clear();
      return;
    }
    // Screen = affine(mercator). Exact for a north-up, unpitched mercator map (rotation and pitch are disabled).
    const pA = map.project([-130, 30]);
    const pB = map.project([-110, 50]);
    const ax = (pB.x - pA.x) / (mercX(-110) - mercX(-130));
    const bx = pA.x - ax * mercX(-130);
    const ay = (pB.y - pA.y) / (mercY(50) - mercY(30));
    const by = pA.y - ay * mercY(30);
    if (!Number.isFinite(ax) || !Number.isFinite(ay) || ax === 0 || ay === 0) return;

    const { w, h, sample, hx, hy, tx, ty, state } = this;
    this.frameNo++;

    // Particle budget follows how much of the viewport is actually covered by the corridor.
    const view = `${ax.toFixed(1)}|${bx.toFixed(0)}|${by.toFixed(0)}|${w}|${h}`;
    if (view !== this.lastView || frame.version !== this.lastFrameVersion || this.frameNo % 45 === 0) {
      const moved = view !== this.lastView;
      this.lastView = view;
      this.lastFrameVersion = frame.version;
      if (moved || this.frameNo % 45 === 0 || this.target === 0) {
        let hit = 0;
        const nx = 20;
        const ny = 14;
        for (let j = 0; j < ny; j++) {
          const lat = latFromMercY(((j + 0.5) / ny) * h / ay - by / ay);
          for (let i = 0; i < nx; i++) {
            const lng = lngFromMercX(((i + 0.5) / nx) * w / ax - bx / ax);
            if (frame.maskAt(lat, lng) > 0.5) hit++;
          }
        }
        this.target = Math.min(
          this.lite ? LITE_CAP : CAP,
          Math.round(((hit / (nx * ny)) * w * h) / (this.lite ? AREA_PER_PARTICLE * 1.6 : AREA_PER_PARTICLE)),
        );
      }
    }
    const target = this.target;

    const dt = Math.min(0.1, dtMs / 1000);
    let push = false;
    if (!this.still) {
      this.pushAcc += dt;
      if (this.pushAcc >= PUSH_S) {
        this.pushAcc %= PUSH_S;
        push = true;
        this.ring = (this.ring + 1) % K;
      }
    }
    const ring = this.ring;
    let spawnBudget = this.still ? 400 : 90;

    for (let i = 0; i < CAP; i++) {
      if (i >= target) {
        state[i] = DEAD;
        continue;
      }
      if (state[i] === DEAD) {
        if (spawnBudget <= 0) continue;
        spawnBudget--;
        const sx = Math.random() * w;
        const sy = Math.random() * h;
        const mx = (sx - bx) / ax;
        const my = (sy - by) / ay;
        frame.sampleWind(latFromMercY(my), lngFromMercX(mx), sample);
        if (sample.mask < 0.5) continue;
        state[i] = ALIVE;
        this.age[i] = 0;
        this.life[i] = 1.4 + Math.random() * 2.8;
        this.kph[i] = Math.hypot(sample.u, sample.v);
        hx[i] = mx;
        hy[i] = my;
        const base = i * K;
        if (this.still) {
          // Pre-integrate a full streak so the still image still shows direction and strength.
          let cx = mx;
          let cy = my;
          let leftCorridor = false;
          for (let s = 0; s < K; s++) {
            tx[base + ((ring + 1 + s) % K)] = cx;
            ty[base + ((ring + 1 + s) % K)] = cy;
            if (leftCorridor) continue; // remaining points collapse onto the last valid position
            frame.sampleWind(latFromMercY(cy), lngFromMercX(cx), sample);
            if (sample.mask < 0.2) {
              leftCorridor = true;
              continue;
            }
            const sp = Math.hypot(sample.u, sample.v);
            const k = sp > 0.01 ? ((MIN_PX_S + sp * PX_PER_KPH) / sp) * 0.07 : 0;
            cx += (sample.u * k) / ax;
            cy += (-sample.v * k) / ay;
          }
          hx[i] = cx;
          hy[i] = cy;
        } else {
          for (let s = 0; s < K; s++) {
            tx[base + s] = mx;
            ty[base + s] = my;
          }
        }
        continue;
      }

      const px = ax * hx[i] + bx;
      const py = ay * hy[i] + by;
      if (this.still) {
        if (px < -40 || py < -40 || px > w + 40 || py > h + 40 || frame.maskAt(latFromMercY(hy[i]), lngFromMercX(hx[i])) < 0.5) {
          state[i] = DEAD;
        }
        continue;
      }
      if (state[i] === ALIVE) {
        this.age[i] += dt;
        frame.sampleWind(latFromMercY(hy[i]), lngFromMercX(hx[i]), sample);
        if (sample.mask < 0.35 || this.age[i] > this.life[i] || px < -30 || py < -30 || px > w + 30 || py > h + 30) {
          state[i] = DYING;
          this.dieSteps[i] = K;
        } else {
          const sp = Math.hypot(sample.u, sample.v);
          this.kph[i] = sp;
          if (sp > 0.01) {
            const k = ((MIN_PX_S + sp * PX_PER_KPH) / sp) * dt;
            hx[i] += (sample.u * k) / ax;
            hy[i] += (-sample.v * k) / ay; // screen y grows southward, as does mercator y
          }
        }
      }
      if (push) {
        tx[i * K + ring] = hx[i];
        ty[i * K + ring] = hy[i];
        if (state[i] === DYING && --this.dieSteps[i] === 0) state[i] = DEAD;
      }
    }

    // Draw: one path per (speed class, trail age) so alpha can fall off along the tail.
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    this.dirty = true;
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';
    for (let cls = 0; cls < 3; cls++) {
      const st = this.styles[cls];
      ctx.strokeStyle = st.color;
      ctx.lineWidth = st.width;
      for (let k = 0; k < K; k++) {
        const aSlot = (ring + 1 + k) % K;
        const last = k === K - 1;
        const bSlot = (ring + 2 + k) % K;
        ctx.globalAlpha = st.alpha * Math.pow((k + 1) / K, 1.6);
        ctx.beginPath();
        for (let i = 0; i < target; i++) {
          if (state[i] === DEAD) continue;
          const sp = this.kph[i];
          if ((sp < 15 ? 0 : sp < 40 ? 1 : 2) !== cls) continue;
          const base = i * K;
          const x0 = ax * tx[base + aSlot] + bx;
          const y0 = ay * ty[base + aSlot] + by;
          const x1 = last ? ax * hx[i] + bx : ax * tx[base + bSlot] + bx;
          const y1 = last ? ay * hy[i] + by : ay * ty[base + bSlot] + by;
          if (x0 === x1 && y0 === y1) continue;
          ctx.moveTo(x0, y0);
          ctx.lineTo(x1, y1);
        }
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  }
}
