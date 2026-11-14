/**
 * Coarse driving directions: where the trip changes highway, not turn by turn.
 *
 * Both routing adapters turn their provider's guidance into a flat list of RawStep, and
 * coarseDirections() reduces that to: the departure, every change of numbered highway, stops, and
 * the arrival. Runs of local streets collapse into one step, and lane-keeping instructions that
 * stay on the same highway disappear.
 */
import type { RouteDirection } from '../../types';

export interface RawStep {
  /** Metres from the start of the whole trip. */
  distM: number;
  lat: number;
  lng: number;
  legIndex: number;
  /** 'waypoint' and 'arrive' are markers; everything else is a manoeuvre onto `roads` / `street`. */
  type: 'depart' | 'maneuver' | 'waypoint' | 'arrive';
  /** Numbered routes this step puts the driver on, in sign style ("I-5 N"). Empty for local streets. */
  roads: string[];
  street: string | null;
  towards: string | null;
  exit: string | null;
  /** How the road is joined. */
  via: 'exit' | 'fork-left' | 'fork-right' | 'merge' | 'turn' | 'continue';
}

const DIRECTION_WORD: Record<string, string> = {
  NORTH: 'N',
  SOUTH: 'S',
  EAST: 'E',
  WEST: 'W',
  NORTHBOUND: 'N',
  SOUTHBOUND: 'S',
  EASTBOUND: 'E',
  WESTBOUND: 'W',
  N: 'N',
  S: 'S',
  E: 'E',
  W: 'W',
};

/**
 * Normalise a numbered-route reference to US sign style, or null if it is not one.
 * "I 5" -> "I-5", "I 5 North" -> "I-5 N", "CA 99" -> "CA-99", "US 97" -> "US-97", "OR-99E" stays,
 * "I-84 W" stays, "I 5 Truck" -> "I-5 Truck". Historic alignments ("US 99 Hist") are not signed
 * routes you follow, so they return null.
 */
export function signLabel(raw: string): string | null {
  const m = /^\s*([A-Za-z]{1,4})[\s-]?(\d{1,4}[A-Za-z]?)\b\s*(.*)$/.exec(raw);
  if (!m) return null;
  const prefix = m[1].toUpperCase();
  let rest = m[3].trim();
  if (/\bhist(oric)?\b/i.test(rest)) return null;
  let dir = '';
  const words = rest.split(/\s+/).filter(Boolean);
  const last = words[words.length - 1]?.toUpperCase();
  if (last && DIRECTION_WORD[last]) {
    dir = DIRECTION_WORD[last];
    words.pop();
  }
  rest = words.join(' ');
  if (rest && !/^(truck|business|bus|alt|alternate|byp|bypass|spur|loop|toll|express)$/i.test(rest)) return null;
  const qualifier = rest ? ` ${rest[0].toUpperCase()}${rest.slice(1).toLowerCase()}` : '';
  return `${prefix}-${m[2].toUpperCase()}${qualifier}${dir ? ` ${dir}` : ''}`;
}

/** "I-5 N" -> "I-5", "I-5 Truck N" -> "I-5": the highway itself, for "is this still the same road?". */
export function roadBase(label: string): string {
  const m = /^([A-Z]+-\d+[A-Z]?)/.exec(label);
  return m ? m[1] : label;
}

const RANK = (label: string): number => (label.startsWith('I-') ? 0 : label.startsWith('US-') ? 1 : 2);

/** Of several concurrent routes, the one on the biggest shield: interstate, then US, then state. Stable. */
function primaryRoad(roads: string[]): string | null {
  let best: string | null = null;
  for (const r of roads) if (best == null || RANK(r) < RANK(best)) best = r;
  return best;
}

/** Numbered stints shorter than this, next to local streets, are just part of getting on or off. */
const SHORT_HIGHWAY_M = 2000;
/** An unnumbered gap this short inside one highway does not interrupt it. */
const SAME_ROAD_GAP_M = 8000;
/** A stretch of unnumbered road this short between two highways is a ramp, not a step. */
const CONNECTOR_M = 800;

interface Segment {
  kind: 'road' | 'local' | 'waypoint' | 'arrive';
  /** roadBase for 'road' segments. */
  base: string | null;
  label: string | null;
  first: RawStep;
  distM: number;
  endM: number;
  towards: string | null;
  exit: string | null;
  via: RawStep['via'];
  street: string | null;
}

/**
 * Reduce provider guidance to coarse steps. `pointLabels` are the plan's place labels in order
 * (origin, waypoints..., destination), used to name stops and the arrival.
 */
export function coarseDirections(raw: RawStep[], totalDistM: number, pointLabels: string[] = []): RouteDirection[] {
  const steps = raw.filter((s) => Number.isFinite(s.distM) && Number.isFinite(s.lat) && Number.isFinite(s.lng));
  if (steps.length < 2) return [];
  steps.sort((a, b) => a.distM - b.distM);

  // 1. Group consecutive raw steps into segments: one per highway, per run of local streets, per marker.
  const segs: Segment[] = [];
  for (const s of steps) {
    const cur = segs[segs.length - 1];
    if (s.type === 'waypoint' || s.type === 'arrive') {
      segs.push({ kind: s.type, base: null, label: null, first: s, distM: s.distM, endM: s.distM, towards: null, exit: null, via: 'continue', street: s.street });
      continue;
    }
    const bases = s.roads.map(roadBase);
    if (cur && cur.kind === 'road' && cur.base && bases.includes(cur.base)) {
      // Still on the same highway (possibly now concurrent with others). Pick up a sign destination
      // if the joining instruction had none and this one is right behind it.
      if (!cur.towards && s.towards && s.distM - cur.distM < 3000) cur.towards = s.towards;
      // The label may gain its direction suffix a moment later ("I-5" then "I-5 N").
      const same = s.roads.find((r) => roadBase(r) === cur.base);
      if (same && cur.label && same.length > cur.label.length && s.distM - cur.distM < 3000) cur.label = same;
      continue;
    }
    const label = primaryRoad(s.roads);
    if (label) {
      segs.push({ kind: 'road', base: roadBase(label), label, first: s, distM: s.distM, endM: s.distM, towards: s.towards, exit: s.exit, via: s.via, street: s.street });
    } else if (cur && cur.kind === 'local') {
      if (!cur.exit && s.exit && s.distM - cur.distM < 1500) cur.exit = s.exit;
    } else {
      segs.push({ kind: 'local', base: null, label: null, first: s, distM: s.distM, endM: s.distM, towards: s.towards, exit: s.exit, via: s.via, street: s.street });
    }
  }
  if (segs[segs.length - 1].kind !== 'arrive') return []; // guidance without an arrival is not trustworthy
  for (let i = 0; i < segs.length; i++) segs[i].endM = i + 1 < segs.length ? segs[i + 1].distM : totalDistM;

  // 2. A very short numbered stint that touches local streets or a stop is part of the local run.
  const isLocalish = (g: Segment | undefined) => !g || g.kind !== 'road';
  for (let i = 0; i < segs.length; i++) {
    const g = segs[i];
    if (g.kind === 'road' && g.endM - g.distM < SHORT_HIGHWAY_M && (isLocalish(segs[i - 1]) || isLocalish(segs[i + 1]))) {
      g.kind = 'local';
      g.base = null;
      g.label = null;
    }
  }
  // An unnumbered stretch with the same highway on both sides (a town's main street) is still that highway.
  for (let i = 1; i + 1 < segs.length; i++) {
    const g = segs[i];
    const before = segs[i - 1];
    const after = segs[i + 1];
    if (g.kind === 'local' && before.kind === 'road' && after.kind === 'road' && before.base === after.base && g.endM - g.distM < SAME_ROAD_GAP_M) {
      g.kind = 'road';
      g.base = before.base;
      g.label = before.label;
    }
  }
  // 3. Merge neighbours that are now the same thing.
  const merged: Segment[] = [];
  for (const g of segs) {
    const prev = merged[merged.length - 1];
    if (prev && ((g.kind === 'local' && prev.kind === 'local') || (g.kind === 'road' && prev.kind === 'road' && g.base === prev.base))) {
      prev.endM = g.endM;
      if (!prev.exit && g.exit && g.distM - prev.distM < 1500) prev.exit = g.exit;
      continue;
    }
    merged.push(g);
  }

  // 4. Emit.
  const out: RouteDirection[] = [];
  const push = (g: Segment, kind: RouteDirection['kind'], text: string, road: string | null, towards: string | null) =>
    out.push({ distM: g.distM, lat: g.first.lat, lng: g.first.lng, kind, text, road, towards, lengthM: 0, legIndex: g.first.legIndex });
  const toward = (t: string | null) => (t ? ` toward ${t}` : '');
  let stops = 0;

  merged.forEach((g, i) => {
    const prev = merged[i - 1];
    const next = merged[i + 1];
    if (g.kind === 'arrive') {
      const label = pointLabels[pointLabels.length - 1];
      push(g, 'arrive', `Arrive at ${label || 'your destination'}`, null, null);
    } else if (g.kind === 'waypoint') {
      stops++;
      const label = pointLabels[stops];
      push(g, 'waypoint', `Arrive at ${label && stops < pointLabels.length - 1 ? label : `stop ${stops}`}`, null, null);
    } else if (g.kind === 'road') {
      const road = g.label!;
      if (i === 0) push(g, 'depart', `Start on ${road}${toward(g.towards)}`, road, g.towards);
      else if (g.via === 'exit') {
        push(g, 'exit', `Take ${g.exit ? `exit ${g.exit}` : 'the exit'} for ${road}${toward(g.towards)}`, road, g.towards);
      } else if ((g.via === 'fork-left' || g.via === 'fork-right') && prev?.kind === 'road') {
        push(g, 'fork', `Keep ${g.via === 'fork-left' ? 'left' : 'right'} for ${road}${toward(g.towards)}`, road, g.towards);
      } else {
        push(g, 'highway', `${g.via === 'merge' || prev?.kind !== 'road' ? 'Take' : 'Continue onto'} ${road}${toward(g.towards)}`, road, g.towards);
      }
    } else {
      // Local streets.
      const lengthM = g.endM - g.distM;
      const leaving = prev?.kind === 'road' ? `Leave ${prev.label}${g.exit ? ` at exit ${g.exit}` : ''}${toward(g.towards)}; ` : '';
      const where =
        next?.kind === 'road'
          ? ` to ${next.label}`
          : next?.kind === 'arrive'
            ? ' to your destination'
            : next?.kind === 'waypoint'
              ? ' to the stop'
              : '';
      if (i === 0 || prev?.kind === 'waypoint') {
        const street = g.first.type === 'depart' || i === 0 ? g.street : null;
        push(g, i === 0 ? 'depart' : 'other', `${i === 0 ? 'Start' : 'Continue'}${street ? ` on ${street}` : ''}: local streets${where}`, null, null);
      } else if (prev?.kind === 'road' && next?.kind === 'road' && lengthM < CONNECTOR_M) {
        // just a ramp between two highways: the next step says everything
      } else {
        const text = `${leaving}local streets${where}`;
        push(g, prev?.kind === 'road' ? 'exit' : 'other', text[0].toUpperCase() + text.slice(1), null, prev?.kind === 'road' ? g.towards : null);
      }
    }
  });

  for (let i = 0; i < out.length; i++) out[i].lengthM = i + 1 < out.length ? Math.max(0, out[i + 1].distM - out[i].distM) : 0;
  return out;
}
