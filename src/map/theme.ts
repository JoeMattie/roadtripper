/** Reads the shared design tokens (src/styles/tokens.css) so canvas + GL drawing use the same palette as the DOM. */

export type RGB = [number, number, number];

export interface MapTheme {
  bg: string;
  surface: string;
  surface2: string;
  surface3: string;
  line: string;
  lineSoft: string;
  text: string;
  textDim: string;
  textFaint: string;
  accent: string;
  wind: string;
  gust: string;
  precip: string;
  temp: string;
  /** Hazard colours by level 0..3. */
  hz: [string, string, string, string];
}

/** Fallbacks mirror tokens.css; only used if the stylesheet has not loaded (tests, harnesses). */
const FALLBACK: MapTheme = {
  bg: '#07090d',
  surface: '#0e1218',
  surface2: '#151b24',
  surface3: '#1d2531',
  line: '#263041',
  lineSoft: '#1a212c',
  text: '#e9edf3',
  textDim: '#93a0b4',
  textFaint: '#5d6a7e',
  accent: '#ffb020',
  wind: '#5ee0d0',
  gust: '#ff7a59',
  precip: '#4aa3ff',
  temp: '#c9a2ff',
  hz: ['#3a4658', '#e8d44d', '#ff9a3c', '#ff4d5e'],
};

export function readTheme(el: Element = document.documentElement): MapTheme {
  const cs = getComputedStyle(el);
  const v = (name: string, fallback: string): string => {
    const raw = cs.getPropertyValue(name).trim();
    return /^#[0-9a-f]{3,8}$/i.test(raw) ? raw : fallback;
  };
  return {
    bg: v('--bg', FALLBACK.bg),
    surface: v('--surface', FALLBACK.surface),
    surface2: v('--surface-2', FALLBACK.surface2),
    surface3: v('--surface-3', FALLBACK.surface3),
    line: v('--line', FALLBACK.line),
    lineSoft: v('--line-soft', FALLBACK.lineSoft),
    text: v('--text', FALLBACK.text),
    textDim: v('--text-dim', FALLBACK.textDim),
    textFaint: v('--text-faint', FALLBACK.textFaint),
    accent: v('--accent', FALLBACK.accent),
    wind: v('--wind', FALLBACK.wind),
    gust: v('--gust', FALLBACK.gust),
    precip: v('--precip', FALLBACK.precip),
    temp: v('--temp', FALLBACK.temp),
    hz: [
      v('--hz-0', FALLBACK.hz[0]),
      v('--hz-1', FALLBACK.hz[1]),
      v('--hz-2', FALLBACK.hz[2]),
      v('--hz-3', FALLBACK.hz[3]),
    ],
  };
}

/** Reads a px length custom property inherited by `el` (e.g. the shell's --sidebar-w). */
export function readPx(el: Element, name: string, fallback: number): number {
  const raw = getComputedStyle(el).getPropertyValue(name).trim();
  const n = parseFloat(raw);
  return Number.isFinite(n) && /px$|^\d+(\.\d+)?$/.test(raw) ? n : fallback;
}

export function hexToRgb(hex: string): RGB {
  let h = hex.replace('#', '');
  if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
  const n = parseInt(h.slice(0, 6), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgba(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r},${g},${b},${alpha})`;
}

export function mixRgb(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

export function mixHex(a: string, b: string, t: number): string {
  const [r, g, bl] = mixRgb(hexToRgb(a), hexToRgb(b), t);
  return `rgb(${Math.round(r)},${Math.round(g)},${Math.round(bl)})`;
}
