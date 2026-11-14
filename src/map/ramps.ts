/** Colour ramps for the forecast field. Shared by the canvas renderer and the legend so they cannot drift. */
import { hexToRgb, mixRgb, type MapTheme, type RGB } from './theme';

/** Precipitation rate at which the ramp saturates, mm/h. */
export const PRECIP_MAX_MM = 20;
/** Below this the field is fully transparent (model drizzle noise). */
export const PRECIP_MIN_MM = 0.08;

/** Ramp position 0..1 for a precipitation rate. Square-root so light rain gets most of the range. */
export const precipPos = (mm: number): number => Math.sqrt(Math.min(Math.max(mm, 0), PRECIP_MAX_MM) / PRECIP_MAX_MM);

interface RampStop {
  mm: number;
  rgb: RGB;
  a: number;
}

function precipStops(theme: MapTheme): RampStop[] {
  const base = hexToRgb(theme.precip);
  const ink: RGB = [10, 22, 60];
  // Alpha is capped well below opaque and the ramp never goes white: the field must tint the night map,
  // not wash it out, so roads, labels and the route stay readable under heavy rain.
  return [
    { mm: PRECIP_MIN_MM, rgb: mixRgb(base, ink, 0.6), a: 0 },
    { mm: 0.3, rgb: mixRgb(base, ink, 0.5), a: 0.3 },
    { mm: 1, rgb: base, a: 0.46 },
    { mm: 3, rgb: mixRgb(base, [96, 222, 255], 0.75), a: 0.56 },
    { mm: 8, rgb: [150, 132, 255], a: 0.62 },
    { mm: PRECIP_MAX_MM, rgb: [236, 112, 222], a: 0.68 },
  ];
}

/** 256-entry RGBA lookup (straight alpha, alpha 0..255) indexed by round(precipPos(mm) * 255). */
export function buildPrecipLut(theme: MapTheme): Uint8ClampedArray {
  const stops = precipStops(theme).map((s) => ({ ...s, p: precipPos(s.mm) }));
  const lut = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const p = i / 255;
    let rgb: RGB = stops[0].rgb;
    let a = 0;
    if (p >= stops[stops.length - 1].p) {
      rgb = stops[stops.length - 1].rgb;
      a = stops[stops.length - 1].a;
    } else if (p > stops[0].p) {
      for (let s = 0; s < stops.length - 1; s++) {
        const lo = stops[s];
        const hi = stops[s + 1];
        if (p >= lo.p && p <= hi.p) {
          const t = (p - lo.p) / (hi.p - lo.p);
          rgb = mixRgb(lo.rgb, hi.rgb, t);
          a = lo.a + (hi.a - lo.a) * t;
          break;
        }
      }
    }
    lut[i * 4] = rgb[0];
    lut[i * 4 + 1] = rgb[1];
    lut[i * 4 + 2] = rgb[2];
    lut[i * 4 + 3] = a * 255;
  }
  return lut;
}

/** CSS gradient of the precipitation ramp, left = dry, right = PRECIP_MAX_MM. */
export function precipCssGradient(theme: MapTheme): string {
  const lut = buildPrecipLut(theme);
  const parts: string[] = [];
  for (let i = 0; i <= 16; i++) {
    const k = Math.round((i / 16) * 255) * 4;
    parts.push(`rgba(${lut[k]},${lut[k + 1]},${lut[k + 2]},${(lut[k + 3] / 255).toFixed(3)}) ${((i / 16) * 100).toFixed(1)}%`);
  }
  return `linear-gradient(90deg, ${parts.join(', ')})`;
}

/** Legend ticks for the precipitation bar, in inches per hour (display unit). */
export const PRECIP_TICKS_IN = [0.01, 0.1, 0.3, 0.8].map((inch) => ({
  label: inch === 0.8 ? '0.8+' : String(inch),
  pos: precipPos(inch * 25.4),
}));

/** Gust isotach bands. Lower bounds in mph; the field is stepped (not smooth) so it reads differently from precip. */
export const GUST_BANDS_MPH = [25, 35, 45, 55];
export const GUST_BAND_ALPHA = [0.1, 0.18, 0.27, 0.36];

export function gustBandColors(theme: MapTheme): RGB[] {
  const base = hexToRgb(theme.gust);
  const hot = hexToRgb(theme.hz[3]);
  return [base, base, mixRgb(base, hot, 0.35), mixRgb(base, hot, 0.8)];
}

export function gustBandCss(theme: MapTheme): string[] {
  return gustBandColors(theme).map(
    (c, i) => `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${Math.min(1, GUST_BAND_ALPHA[i] + 0.3)})`,
  );
}
