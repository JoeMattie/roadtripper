/**
 * Composite view support: instead of one forecast instant for the whole map, every grid cell is evaluated at
 * the time the vehicle passes the nearest point of the route ("conditions as you meet them").
 *
 * Split in two so a departure-time drag stays cheap:
 *   cellRouteDistances  - nearest along-route distance per grid cell. Depends only on route geometry + grid
 *                         layout, so it is computed once and cached by the caller.
 *   cellArrivalTimes    - distance -> arrival time through the timeline's path. A few hundred binary searches;
 *                         this is all that reruns when only the clock side of the timeline changes.
 */
import type { TripTimeline, WeatherGrid } from '../types';

const D2R = Math.PI / 180;
/** Route vertices closer together than this are skipped when searching (the search refines on segments anyway). */
const MIN_SPACING_M = 1500;

/** For each grid cell ([latIdx][lngIdx], same layout as the grid arrays) the trip distance of the nearest route point. */
export function cellRouteDistances(grid: WeatherGrid, timeline: TripTimeline): Float64Array {
  const { coords, distM } = timeline.path;
  const nLat = grid.lats.length;
  const nLng = grid.lngs.length;
  const out = new Float64Array(nLat * nLng);
  if (coords.length === 0) return out;

  // Thinned copy of the path in a local equirectangular plane (degrees, x scaled by cos(mid latitude)).
  const midLat = (grid.lats[0] + grid.lats[nLat - 1]) / 2;
  const kx = Math.cos(midLat * D2R);
  const xs: number[] = [];
  const ys: number[] = [];
  const ds: number[] = [];
  let lastD = -Infinity;
  for (let i = 0; i < coords.length; i++) {
    if (i !== coords.length - 1 && distM[i] - lastD < MIN_SPACING_M) continue;
    xs.push(coords[i][0] * kx);
    ys.push(coords[i][1]);
    ds.push(distM[i]);
    lastD = distM[i];
  }
  const n = xs.length;

  for (let yi = 0; yi < nLat; yi++) {
    const py = grid.lats[yi];
    for (let xi = 0; xi < nLng; xi++) {
      const px = grid.lngs[xi] * kx;
      // Nearest vertex. Where the route passes close to itself the nearest by distance simply wins.
      let best = 0;
      let bestD2 = Infinity;
      for (let i = 0; i < n; i++) {
        const dx = xs[i] - px;
        const dy = ys[i] - py;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestD2) {
          bestD2 = d2;
          best = i;
        }
      }
      // Refine onto the two segments touching that vertex so the result varies smoothly, not in vertex steps.
      let dist = ds[best];
      for (const a of [best - 1, best]) {
        const b = a + 1;
        if (a < 0 || b >= n) continue;
        const sx = xs[b] - xs[a];
        const sy = ys[b] - ys[a];
        const len2 = sx * sx + sy * sy;
        if (len2 === 0) continue;
        const t = Math.min(1, Math.max(0, ((px - xs[a]) * sx + (py - ys[a]) * sy) / len2));
        const dx = xs[a] + sx * t - px;
        const dy = ys[a] + sy * t - py;
        const d2 = dx * dx + dy * dy;
        if (d2 <= bestD2) {
          bestD2 = d2;
          dist = ds[a] + (ds[b] - ds[a]) * t;
        }
      }
      out[yi * nLng + xi] = dist;
    }
  }
  return out;
}

/**
 * Arrival time (UTC ms) for each cell's route distance, interpolated along the full-resolution path.
 * At a stop (same distance, two times) this returns the ARRIVAL time, not the departure after the dwell.
 */
export function cellArrivalTimes(timeline: TripTimeline, cellDist: Float64Array, out: Float64Array): Float64Array {
  const { distM, tMs } = timeline.path;
  const n = distM.length;
  for (let c = 0; c < cellDist.length; c++) {
    if (n === 0) {
      out[c] = NaN;
      continue;
    }
    const d = cellDist[c];
    // Lower bound: first vertex at or beyond d. Ties (a stop) resolve to the earlier vertex = arrival.
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (distM[mid] < d) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) {
      out[c] = tMs[0];
      continue;
    }
    const span = distM[lo] - distM[lo - 1];
    const f = span > 0 ? Math.min(1, Math.max(0, (d - distM[lo - 1]) / span)) : 1;
    out[c] = tMs[lo - 1] + (tMs[lo] - tMs[lo - 1]) * f;
  }
  return out;
}
