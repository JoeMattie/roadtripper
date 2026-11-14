/** Marker art for state DOT road events: a rounded square (unlike round wind pins and triangular alerts). */
import type { RoadEvent } from '../types';
import { rgba, type MapTheme } from './theme';

export const ROAD_KINDS: RoadEvent['kind'][] = ['closure', 'chainControl', 'laneClosure', 'incident', 'roadwork', 'sign', 'roadWeather', 'other'];
export const ROAD_SEVERITIES: RoadEvent['severity'][] = ['info', 'minor', 'major', 'closed'];

/** Image id for a kind / severity / style. 'solid' = in effect when you pass; 'now' = a current report. */
export const roadIconId = (kind: string, severity: string, style: 'solid' | 'now'): string => `mv-road-${kind}-${severity}-${style}`;

function severityColor(theme: MapTheme, severity: RoadEvent['severity']): string {
  return severity === 'closed' ? theme.hz[3] : severity === 'major' ? theme.hz[2] : severity === 'minor' ? theme.hz[1] : theme.textDim;
}

/** Glyphs are drawn in a 24-unit box centred on 0,0 with the current stroke/fill colour. */
function glyph(g: CanvasRenderingContext2D, kind: RoadEvent['kind']): void {
  g.lineWidth = 2.6;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  const line = (...pts: number[]) => {
    g.beginPath();
    g.moveTo(pts[0], pts[1]);
    for (let i = 2; i < pts.length; i += 2) g.lineTo(pts[i], pts[i + 1]);
    g.stroke();
  };
  switch (kind) {
    case 'closure': // no-entry bar
      g.lineWidth = 4.4;
      line(-7, 0, 7, 0);
      break;
    case 'chainControl': // two chain links
      g.lineWidth = 2.4;
      g.beginPath();
      g.ellipse(-3.6, 0, 4.6, 3.2, -0.6, 0, Math.PI * 2);
      g.stroke();
      g.beginPath();
      g.ellipse(3.6, 0, 4.6, 3.2, -0.6, 0, Math.PI * 2);
      g.stroke();
      break;
    case 'laneClosure': // one lane merging into the other
      line(-4, 8, -4, -8);
      line(5, 8, 5, 2, -2, -5);
      break;
    case 'incident': // exclamation mark
      g.lineWidth = 3.2;
      line(0, -7.5, 0, 1.5);
      line(0, 7, 0, 7.2);
      break;
    case 'roadwork': // cone
      line(0, -8, -5.5, 6, 5.5, 6, 0, -8);
      line(-8, 6, 8, 6);
      line(-3, 0, 3, 0);
      break;
    case 'sign': // message board on a post
      g.strokeRect(-7.5, -7, 15, 9);
      line(0, 2, 0, 8);
      line(-4, -2.5, 4, -2.5);
      break;
    case 'roadWeather': // snowflake
      g.lineWidth = 2.2;
      for (let i = 0; i < 3; i++) {
        const a = (i * Math.PI) / 3;
        line(Math.cos(a) * -8, Math.sin(a) * -8, Math.cos(a) * 8, Math.sin(a) * 8);
      }
      break;
    default:
      g.beginPath();
      g.arc(0, 0, 3.2, 0, Math.PI * 2);
      g.fill();
  }
}

function rounded(g: CanvasRenderingContext2D, half: number, r: number): void {
  g.beginPath();
  g.moveTo(-half + r, -half);
  g.arcTo(half, -half, half, half, r);
  g.arcTo(half, half, -half, half, r);
  g.arcTo(-half, half, -half, -half, r);
  g.arcTo(-half, -half, half, -half, r);
  g.closePath();
}

/** All road marker images, drawn at 2x. */
export function buildRoadIcons(theme: MapTheme): [string, ImageData][] {
  const S = 56;
  const out: [string, ImageData][] = [];
  for (const kind of ROAD_KINDS) {
    for (const severity of ROAD_SEVERITIES) {
      for (const style of ['solid', 'now'] as const) {
        const c = document.createElement('canvas');
        c.width = S;
        c.height = S;
        const g = c.getContext('2d')!;
        g.translate(S / 2, S / 2);
        const color = severityColor(theme, severity);
        const strong = severity === 'closed' || severity === 'major';
        // Dark keyline so the plate separates from the route and the field.
        rounded(g, 22, 8);
        g.fillStyle = theme.bg;
        g.fill();
        rounded(g, 19, 6);
        if (style === 'solid' && strong) {
          g.fillStyle = color; // scheduled for your pass and serious: filled plate, dark glyph
          g.fill();
          g.strokeStyle = theme.bg;
          g.fillStyle = theme.bg;
        } else {
          g.fillStyle = rgba(theme.surface, 0.96);
          g.fill();
          g.lineWidth = 3;
          g.strokeStyle = color;
          // "Reported now" plates get a dashed rim: true at the moment, unknown at arrival.
          if (style === 'now') g.setLineDash([6, 4]);
          g.stroke();
          g.setLineDash([]);
          g.fillStyle = color;
        }
        g.scale(1.25, 1.25);
        glyph(g, kind);
        out.push([roadIconId(kind, severity, style), g.getImageData(0, 0, S, S)]);
      }
    }
  }
  return out;
}

/** Lower sorts first = wins collisions: closures and things in effect at your arrival beat routine lane work. */
export function roadPriority(ev: RoadEvent): number {
  const sev = ev.severity === 'closed' ? 0 : ev.severity === 'major' ? 1 : ev.severity === 'minor' ? 2 : 3;
  const time = ev.activeAtEta === true ? 0 : ev.activeAtEta === null ? 1 : 3;
  return sev * 2 + time;
}

/** Lowest zoom at which an event is drawn at all: quiet or not-in-effect items wait until the user zooms in. */
export function roadMinZoom(ev: RoadEvent): number {
  if (ev.activeAtEta === false) return 8;
  if (ev.severity === 'closed' || ev.severity === 'major') return 0;
  return ev.severity === 'minor' ? 6 : 7.5;
}
