import { useCallback, useEffect, useRef, useState } from 'react';
import type { TripTimeline } from '../types';
import { usePref } from './prefs';

export const RATES = [300, 900, 1800, 3600, 7200];

/**
 * Simulated trip clock. `simTimeRef` is advanced every animation frame (the map reads it directly);
 * `simTimeMs` is a ~12 Hz React snapshot for readouts so panels do not re-render at 60 fps.
 * When the departure time changes, elapsed trip time is preserved.
 */
/**
 * @param live When true the clock follows the real time of day (for GPS tracking during the drive)
 *             and playback is disabled.
 */
export function useClock(timeline: TripTimeline | null, live = false) {
  const simTimeRef = useRef(0);
  const [simTimeMs, setSimTimeMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = usePref<number>('rate', 1800, (v): v is number => typeof v === 'number' && RATES.includes(v));

  const boundsRef = useRef<{ start: number; end: number } | null>(null);
  /** Overnight stops as [arrive, depart]; playback skips them. Scrubbing still reaches them. */
  const nightsRef = useRef<[number, number][]>([]);
  const rateRef = useRef(rate);
  rateRef.current = rate;

  // Re-anchor on timeline change, keeping elapsed time.
  useEffect(() => {
    nightsRef.current = timeline ? timeline.stops.filter((s) => s.overnight).map((s) => [s.arriveUtcMs, s.departUtcMs]) : [];
    if (!timeline) {
      boundsRef.current = null;
      return;
    }
    const prev = boundsRef.current;
    const elapsed = prev ? simTimeRef.current - prev.start : 0;
    const start = timeline.departUtcMs;
    const end = timeline.arriveUtcMs;
    boundsRef.current = { start, end };
    simTimeRef.current = Math.min(end, Math.max(start, start + elapsed));
    setSimTimeMs(simTimeRef.current);
  }, [timeline]);

  const seek = useCallback((tMs: number) => {
    const b = boundsRef.current;
    if (!b || !Number.isFinite(tMs)) return;
    simTimeRef.current = Math.min(b.end, Math.max(b.start, tMs));
    setSimTimeMs(simTimeRef.current);
  }, []);

  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    let lastSnap = 0;
    const tick = (now: number) => {
      const b = boundsRef.current;
      const dt = Math.min(100, now - last); // clamp so a background tab doesn't jump the trip
      last = now;
      if (b) {
        let t = Math.min(b.end, simTimeRef.current + dt * rateRef.current);
        // Nights go by in a blink: playing into one jumps to the next morning.
        for (const [a, d] of nightsRef.current) if (t > a && t < d) t = d;
        simTimeRef.current = t;
        if (now - lastSnap > 80) {
          lastSnap = now;
          setSimTimeMs(simTimeRef.current);
        }
        if (simTimeRef.current >= b.end) {
          setSimTimeMs(b.end);
          setPlaying(false);
          return;
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  // Live mode: the clock is the wall clock, held inside the trip's time range.
  useEffect(() => {
    if (!live) return;
    setPlaying(false);
    const tick = () => {
      const b = boundsRef.current;
      if (!b) return;
      simTimeRef.current = Math.min(b.end, Math.max(b.start, Date.now()));
      setSimTimeMs(simTimeRef.current);
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [live, timeline]);

  const playPause = useCallback(() => {
    const b = boundsRef.current;
    if (!b) return;
    setPlaying((p) => {
      if (!p && simTimeRef.current >= b.end) {
        simTimeRef.current = b.start;
        setSimTimeMs(b.start);
      }
      return !p;
    });
  }, []);

  const restart = useCallback(() => {
    const b = boundsRef.current;
    if (b) seek(b.start);
  }, [seek]);

  return { simTimeRef, simTimeMs, playing, rate, setRate, seek, playPause, restart };
}
