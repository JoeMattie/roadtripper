/** Traffic camera markers: icon art and the zoom thinning that keeps dense urban stretches from burying the route. */
import type { HazardSegment, RoadCamera, RoadEvent } from '../types';
import { rgba, type MapTheme } from './theme';

export const CAM_ICON = 'mv-cam';
export const CAM_ICON_OFF = 'mv-cam-off';
export const CAM_ICON_ACTIVE = 'mv-cam-active';

/** Deliberately quieter than road plates and alert badges: a small dark disc with a grey camera. */
export function buildCameraIcons(theme: MapTheme): [string, ImageData][] {
  const S = 44;
  const make = (kind: 'on' | 'off' | 'active'): ImageData => {
    const c = document.createElement('canvas');
    c.width = S;
    c.height = S;
    const g = c.getContext('2d')!;
    g.translate(S / 2, S / 2);
    const ink = kind === 'active' ? theme.accent : kind === 'off' ? theme.textFaint : theme.textDim;
    g.beginPath();
    g.arc(0, 0, kind === 'active' ? 19 : 16, 0, Math.PI * 2);
    g.fillStyle = rgba(theme.surface, kind === 'off' ? 0.8 : 0.95);
    g.fill();
    g.lineWidth = kind === 'active' ? 3.5 : 1.5;
    g.strokeStyle = kind === 'active' ? theme.accent : rgba(ink, 0.7);
    g.stroke();
    // Camera body + lens + viewfinder bump.
    g.fillStyle = ink;
    g.beginPath();
    g.roundRect(-9.5, -5, 19, 12.5, 2.5);
    g.fill();
    g.fillRect(-4, -8.5, 7, 4);
    g.beginPath();
    g.arc(0, 1.2, 3.6, 0, Math.PI * 2);
    g.fillStyle = theme.surface;
    g.fill();
    if (kind === 'off') {
      // Out of service: struck through.
      g.lineCap = 'round';
      g.lineWidth = 5;
      g.strokeStyle = theme.surface;
      g.beginPath();
      g.moveTo(-11, 11);
      g.lineTo(11, -11);
      g.stroke();
      g.lineWidth = 2.2;
      g.strokeStyle = theme.textDim;
      g.stroke();
    }
    return g.getImageData(0, 0, S, S);
  };
  return [
    [CAM_ICON, make('on')],
    [CAM_ICON_OFF, make('off')],
    [CAM_ICON_ACTIVE, make('active')],
  ];
}

/**
 * Minimum along-route spacing per zoom step. At whole-route zoom on a desktop (zoom 4 to 5) that is about one
 * camera every 50 miles;
 * each step in roughly halves it, and from zoom 11 every camera shows (at zoom 10 they are still about a mile apart,
 * because the markers do not collide with each other and would otherwise pile up in cities).
 */
const LEVELS: { zoom: number; spacingM: number }[] = [
  { zoom: 0, spacingM: 240_000 }, // a phone showing the whole trip: a handful, far enough apart to tap
  { zoom: 4, spacingM: 80_000 },
  { zoom: 6, spacingM: 40_000 },
  { zoom: 7, spacingM: 20_000 },
  { zoom: 8, spacingM: 9_000 },
  { zoom: 9, spacingM: 4_000 },
  { zoom: 10, spacingM: 1_500 },
];
const ALL_FROM_ZOOM = 11;
const NEAR_M = 4_000;

/**
 * Lowest zoom at which each camera is drawn, keyed by camera id. Cameras next to a hazard stretch or a road
 * event are picked first within each spacing bin, because that is where a look at the road is most useful.
 */
export function cameraMinZooms(cameras: RoadCamera[], hazards: HazardSegment[], events: RoadEvent[]): Map<string, number> {
  const out = new Map<string, number>();
  if (!cameras.length) return out;
  const interest = (cam: RoadCamera): number => {
    let score = 0;
    for (const hz of hazards) {
      if (hz.level >= 1 && cam.distM >= hz.startDistM - NEAR_M && cam.distM <= hz.endDistM + NEAR_M) score = Math.max(score, hz.level);
    }
    for (const ev of events) {
      if (ev.activeAtEta !== false && Math.abs(ev.distM - cam.distM) <= NEAR_M) score = Math.max(score, ev.severity === 'info' ? 1 : 3);
    }
    return score;
  };
  const scored = cameras.filter((c) => c.inService && Number.isFinite(c.distM)).map((cam) => ({ cam, score: interest(cam) }));
  const chosen: number[] = []; // distM of cameras already shown at a coarser level
  for (const level of LEVELS) {
    const bins = new Map<number, { cam: RoadCamera; score: number; off: number }>();
    for (const { cam, score } of scored) {
      if (out.has(cam.id)) continue;
      if (chosen.some((d) => Math.abs(d - cam.distM) < level.spacingM * 0.6)) continue; // too close to one already on screen
      const bin = Math.floor(cam.distM / level.spacingM);
      const off = Math.abs(cam.distM - (bin + 0.5) * level.spacingM);
      const best = bins.get(bin);
      if (!best || score > best.score || (score === best.score && off < best.off)) bins.set(bin, { cam, score, off });
    }
    for (const { cam } of bins.values()) {
      out.set(cam.id, level.zoom);
      chosen.push(cam.distM);
    }
  }
  // Everything else, and anything out of service, waits until the user is zoomed right in.
  for (const cam of cameras) if (!out.has(cam.id)) out.set(cam.id, ALL_FROM_ZOOM);
  return out;
}
