import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GpsFix, LiveState, LngLat, TripTimeline } from '../types';
import { timeAtDist } from '../lib/timeline';

/** Farther than this from the route line, the fix is treated as off-route (fuel stop, detour). */
const ON_ROUTE_M = 1500;
/** Below this ground speed the vehicle counts as parked, and the schedule is left alone. */
const MOVING_MPS = 4;
/** Don't reshuffle the schedule for differences smaller than this. */
const DRIFT_MS = 90_000;
/** ...or more often than this. */
const REANCHOR_EVERY_MS = 30_000;

const R = 6_371_000;
const rad = (d: number) => (d * Math.PI) / 180;

/** Nearest point on the trip polyline to (lat, lng): metres off the line and metres along the trip. */
export function projectOntoRoute(timeline: TripTimeline, lat: number, lng: number): { offRouteM: number; distM: number } {
  const { coords, distM } = timeline.path;
  const cos = Math.cos(rad(lat));
  // Local flat projection around the fix: metres east / north.
  const px = (c: LngLat) => rad(c[0] - lng) * cos * R;
  const py = (c: LngLat) => rad(c[1] - lat) * R;
  let best = Infinity;
  let bestDist = 0;
  let ax = px(coords[0]);
  let ay = py(coords[0]);
  for (let i = 1; i < coords.length; i++) {
    const bx = px(coords[i]);
    const by = py(coords[i]);
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    // Parameter of the closest point on segment a-b to the origin (the fix).
    const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    const cx = ax + dx * t;
    const cy = ay + dy * t;
    const d2 = cx * cx + cy * cy;
    if (d2 < best) {
      best = d2;
      bestDist = distM[i - 1] + (distM[i] - distM[i - 1]) * t;
    }
    ax = bx;
    ay = by;
  }
  return { offRouteM: Math.sqrt(best), distM: bestDist };
}

function describe(err: GeolocationPositionError): { status: LiveState['status']; message: string } {
  if (err.code === err.PERMISSION_DENIED) {
    return { status: 'denied', message: 'Location permission was denied. Allow location for this site in your browser settings.' };
  }
  return { status: 'unavailable', message: 'Location is unavailable right now.' };
}

export interface LiveOptions {
  timeline: TripTimeline | null;
  /** Shift the trip so the schedule matches where the vehicle actually is. */
  onReanchor: (departureUtcMs: number) => void;
}

/**
 * Live tracking for the drive itself: follows the device's GPS, works out where on the route it is,
 * and keeps the trip's schedule in step with real progress so everything ahead (ETAs, forecast at
 * each point, hazards) reflects when you will actually get there.
 */
export function useLive({ timeline, onReanchor }: LiveOptions) {
  const [enabled, setEnabled] = useState(false);
  const [fix, setFix] = useState<GpsFix | null>(null);
  const [problem, setProblem] = useState<{ status: LiveState['status']; message: string } | null>(null);

  const supported = typeof navigator !== 'undefined' && 'geolocation' in navigator && window.isSecureContext;

  // GPS watch.
  useEffect(() => {
    if (!enabled) {
      setFix(null);
      setProblem(null);
      return;
    }
    if (!supported) {
      setProblem({ status: 'unavailable', message: 'This browser cannot share its location here.' });
      return;
    }
    // Some devices leave speed and heading empty; derive them from consecutive fixes when they do.
    let prev: { lat: number; lng: number; atMs: number } | null = null;
    const id = navigator.geolocation.watchPosition(
      (pos) => {
        setProblem(null);
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        const atMs = pos.timestamp || Date.now();
        let speedMps = pos.coords.speed != null && !Number.isNaN(pos.coords.speed) ? pos.coords.speed : null;
        let headingDeg = pos.coords.heading != null && !Number.isNaN(pos.coords.heading) ? pos.coords.heading : null;
        if (prev && atMs - prev.atMs >= 1_000) {
          const dy = rad(lat - prev.lat) * R;
          const dx = rad(lng - prev.lng) * Math.cos(rad(lat)) * R;
          const metres = Math.hypot(dx, dy);
          const seconds = (atMs - prev.atMs) / 1000;
          // Ignore jitter smaller than the accuracy radius.
          if (speedMps == null && seconds <= 120) speedMps = metres > pos.coords.accuracy ? metres / seconds : 0;
          if (headingDeg == null && metres > Math.max(15, pos.coords.accuracy)) {
            headingDeg = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
          }
        }
        if (!prev || atMs - prev.atMs >= 1_000) prev = { lat, lng, atMs };
        setFix({ lat, lng, accuracyM: pos.coords.accuracy, headingDeg, speedMps, atMs });
      },
      (err) => setProblem(describe(err)),
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 30_000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  }, [enabled, supported]);

  // Keep the screen awake while tracking, where the browser allows it.
  useEffect(() => {
    if (!enabled) return;
    type Sentinel = { release: () => Promise<void> };
    const wl = (navigator as Navigator & { wakeLock?: { request: (t: 'screen') => Promise<Sentinel> } }).wakeLock;
    if (!wl) return;
    let sentinel: Sentinel | null = null;
    let cancelled = false;
    const acquire = () => {
      wl.request('screen')
        .then((s) => {
          if (cancelled) void s.release();
          else sentinel = s;
        })
        .catch(() => {});
    };
    acquire();
    const onVisible = () => document.visibilityState === 'visible' && acquire();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      void sentinel?.release().catch(() => {});
    };
  }, [enabled]);

  const projected = useMemo(
    () => (fix && timeline ? projectOntoRoute(timeline, fix.lat, fix.lng) : null),
    [fix, timeline],
  );
  const onRoute = !!projected && projected.offRouteM <= Math.max(ON_ROUTE_M, (fix?.accuracyM ?? 0) * 2);

  // Re-anchor the schedule to real progress while moving along the route.
  const lastAnchor = useRef(0);
  const onReanchorRef = useRef(onReanchor);
  onReanchorRef.current = onReanchor;
  useEffect(() => {
    if (!enabled || !fix || !timeline || !projected || !onRoute) return;
    const moving = (fix.speedMps ?? 0) >= MOVING_MPS;
    if (!moving || projected.distM < 1_000) return; // parked, or not out of the driveway yet
    const now = Date.now();
    if (now - lastAnchor.current < REANCHOR_EVERY_MS) return;
    const plannedHere = timeAtDist(timeline, projected.distM);
    const drift = fix.atMs - plannedHere;
    if (Math.abs(drift) < DRIFT_MS) return;
    lastAnchor.current = now;
    onReanchorRef.current(timeline.departUtcMs + drift);
  }, [enabled, fix, timeline, projected, onRoute]);

  const state: LiveState = useMemo(
    () => ({
      status: !enabled ? 'off' : problem ? problem.status : fix ? 'tracking' : 'locating',
      fix: enabled ? fix : null,
      offRouteM: projected ? projected.offRouteM : null,
      routeDistM: projected ? projected.distM : null,
      onRoute,
      message: problem?.message ?? null,
    }),
    [enabled, problem, fix, projected, onRoute],
  );

  const toggle = useCallback(() => setEnabled((e) => !e), []);
  return { live: state, enabled, supported, toggle, setEnabled };
}
