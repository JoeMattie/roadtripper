import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Place } from '../../types';
import { clearTrafficCache, fetchTrafficProfile, setTrafficPacing, trafficProfileAvailable, trafficSummaryUrl } from './traffic';

/** Captured before any test installs fake timers. */
const realSetTimeout = globalThis.setTimeout;

const points: Place[] = [
  { label: 'San Diego', lat: 32.7157, lng: -117.1611 },
  { label: 'Portland', lat: 45.5152, lng: -122.6784 },
];
const NOW = Date.UTC(2026, 10, 14, 0, 0);
const HOUR = 3_600_000;
const deps = [1, 2, 3, 4, 5, 6].map((h) => NOW + h * HOUR);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Travel time depends on the departure hour so results can be matched to requests. */
function summaryFor(url: string, status = 200): Response {
  const departAt = new URL(url, 'http://localhost').searchParams.get('departAt')!;
  const hour = (Date.parse(departAt) - NOW) / HOUR;
  return json(
    { routes: [{ summary: { travelTimeInSeconds: 55_000 + hour * 600, noTrafficTravelTimeInSeconds: 55_100 } }] },
    status,
  );
}

describe('fetchTrafficProfile', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.stubEnv('VITE_TRAFFIC_ROUTING', 'tomtom');
    setTrafficPacing({ minIntervalMs: 0, retryBaseMs: 1, maxRetryWaitMs: 20 });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    clearTrafficCache();
  });

  it('never asks for guidance: the profile only needs totals', () => {
    expect(trafficSummaryUrl(points, deps[0])).not.toMatch(/instructionsType|language|extendedRouteRepresentation/);
  });

  it('requests a summary-only route through the proxy with no key', () => {
    expect(trafficSummaryUrl(points, deps[0])).toBe(
      '/api/tomtom/routing/1/calculateRoute/32.71570,-117.16110:45.51520,-122.67840/json' +
        '?traffic=true&travelMode=car&routeType=fastest&computeTravelTimeFor=all&routeRepresentation=summaryOnly' +
        '&departAt=2026-11-14T01%3A00%3A00%2B00%3A00',
    );
  });

  it('happy path: one request per departure, ascending, bounded concurrency, delay never negative', async () => {
    let inFlight = 0;
    let peak = 0;
    const fetchMock = vi.fn(async (url: string) => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return summaryFor(url);
    });
    vi.stubGlobal('fetch', fetchMock);
    expect(trafficProfileAvailable()).toBe(true);

    // Unsorted, with a duplicate and a time that rounds onto an existing 15-minute slot.
    const p = await fetchTrafficProfile(points, [deps[3], deps[0], deps[5], deps[1], deps[1], deps[2] + 4 * 60_000, deps[4], deps[2]]);
    expect(p.status).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
    expect(p.points.map((x) => x.departureUtcMs)).toEqual(deps);
    expect(p.points.map((x) => x.travelTimeS)).toEqual([55_600, 56_200, 56_800, 57_400, 58_000, 58_600]);
    expect(p.points[0]).toEqual({
      departureUtcMs: deps[0],
      travelTimeS: 55_600,
      noTrafficTravelTimeS: 55_100,
      delayS: 500,
    });
    expect(p.note).toBe('Checked 6 departure times.');
    for (const [url] of fetchMock.mock.calls) expect(url).not.toMatch(/[?&]key=/);

    // Faster than free flow -> delay clamps to 0.
    vi.stubGlobal('fetch', vi.fn(async () => json({ routes: [{ summary: { travelTimeInSeconds: 50_000, noTrafficTravelTimeInSeconds: 50_400 } }] })));
    const q = await fetchTrafficProfile(points, [NOW + 9 * HOUR]);
    expect(q.points[0].delayS).toBe(0);
  });

  it('partial failure: failed departures are omitted and status is partial', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const hour = (Date.parse(new URL(url, 'http://localhost').searchParams.get('departAt')!) - NOW) / HOUR;
      if (hour === 2) return new Response('Bad Gateway', { status: 502 });
      if (hour === 4) return json({ routes: [{ summary: { travelTimeInSeconds: 1 } }] }); // no free-flow time
      if (hour === 5) throw new TypeError('network down');
      return summaryFor(url);
    });
    vi.stubGlobal('fetch', fetchMock);
    const p = await fetchTrafficProfile(points, deps);
    expect(p.status).toBe('partial');
    expect(p.points.map((x) => x.departureUtcMs)).toEqual([deps[0], deps[2], deps[5]]);
    expect(p.note).toMatch(/^Checked 3 departure times\. 3 failed \(.+\)\.$/);

    // Failures are not cached: only the three that failed are retried.
    fetchMock.mockClear();
    fetchMock.mockImplementation(async (url: string) => summaryFor(url));
    const again = await fetchTrafficProfile(points, deps);
    expect(again.status).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('paces request starts and retries 429s, honouring Retry-After', async () => {
    // Virtual time: setTimeout and performance.now() are faked and advanced in 50 ms steps, so the
    // assertions are on scheduled times and cannot be disturbed by a busy machine.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
    vi.setSystemTime(NOW);
    setTrafficPacing({ minIntervalMs: 300, retryBaseMs: 1000, maxRetryWaitMs: 5000 });
    const drive = async <T>(promise: Promise<T>): Promise<T> => {
      let settled = false;
      promise.then(
        () => (settled = true),
        () => (settled = true),
      );
      for (let i = 0; i < 2000 && !settled; i++) {
        await vi.advanceTimersByTimeAsync(50);
        await new Promise((r) => realSetTimeout(r, 0)); // let response bodies and other real async work finish
      }
      return promise;
    };

    const t0 = performance.now();
    const starts: number[] = [];
    const byHour = new Map<number, number[]>();
    const fetchMock = vi.fn(async (url: string) => {
      const at = performance.now() - t0;
      starts.push(at);
      const hour = (Date.parse(new URL(url, 'http://localhost').searchParams.get('departAt')!) - NOW) / HOUR;
      const mine = byHour.get(hour) ?? [];
      mine.push(at);
      byHour.set(hour, mine);
      const n = mine.length;
      // Hour 2 succeeds on its 3rd try, hour 3 on its 2nd (with Retry-After: 2 s), hour 4 never.
      if ((hour === 2 && n < 3) || hour === 4) return new Response('Too Many Requests', { status: 429 });
      if (hour === 3 && n < 2) return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '2' } });
      return summaryFor(url);
    });
    vi.stubGlobal('fetch', fetchMock);

    const p = await drive(fetchTrafficProfile(points, deps));
    expect(p.status).toBe('partial');
    expect(p.points.map((x) => x.departureUtcMs)).toEqual([deps[0], deps[1], deps[2], deps[4], deps[5]]);
    expect(p.note).toBe('Checked 5 departure times. 1 failed (TomTom returned HTTP 429 (rate limited)).');
    // 6 first tries + 2 retries (hour 2) + 1 (hour 3) + 2 (hour 4, then given up).
    expect(fetchMock).toHaveBeenCalledTimes(11);
    expect(byHour.get(2)).toHaveLength(3);
    expect(byHour.get(3)).toHaveLength(2);
    expect(byHour.get(4)).toHaveLength(3);

    // No two requests start closer together than the pacing interval, whatever the concurrency.
    const sorted = [...starts].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i] - sorted[i - 1]).toBeGreaterThanOrEqual(300);
    // Backoff: Retry-After (2 s) is honoured; without it the waits are at least 1 s, then 2 s.
    expect(byHour.get(3)![1] - byHour.get(3)![0]).toBeGreaterThanOrEqual(2000);
    expect(byHour.get(2)![1] - byHour.get(2)![0]).toBeGreaterThanOrEqual(1000);
    expect(byHour.get(2)![2] - byHour.get(2)![1]).toBeGreaterThanOrEqual(2000);
    expect(byHour.get(4)![2] - byHour.get(4)![1]).toBeGreaterThanOrEqual(2000);
    // And the whole thing is bounded: nothing waits longer than the retry cap allows.
    expect(sorted[sorted.length - 1]).toBeLessThan(20_000);

    // The departure that never got through is not cached: the next run asks only for it.
    fetchMock.mockClear();
    fetchMock.mockImplementation(async (url: string) => summaryFor(url));
    expect((await drive(fetchTrafficProfile(points, deps))).status).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('everything failing is unavailable, not a throw', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
    const p = await fetchTrafficProfile(points, deps);
    expect(p).toMatchObject({ status: 'unavailable', points: [] });
    expect(p.note).toBe('All TomTom requests failed (TomTom returned HTTP 500).');
  });

  it('proxy without a key: unavailable, and stops asking', async () => {
    const fetchMock = vi.fn(async () => json({ error: 'tomtom_not_configured' }, 503));
    vi.stubGlobal('fetch', fetchMock);
    const p = await fetchTrafficProfile(points, [...deps, ...deps.map((d) => d + 12 * HOUR)]);
    expect(p).toMatchObject({ status: 'unavailable', points: [] });
    expect(p.note).toBe('No TomTom key on the server.');
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(4); // only the first wave
  });

  it('OSRM provider: unavailable without any request', async () => {
    vi.stubEnv('VITE_TRAFFIC_ROUTING', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(trafficProfileAvailable()).toBe(false);
    const p = await fetchTrafficProfile(points, deps);
    expect(p).toMatchObject({ status: 'unavailable', points: [] });
    expect(p.note).toBe('No traffic data without TomTom.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips departures in the past', async () => {
    const fetchMock = vi.fn(async (url: string) => summaryFor(url));
    vi.stubGlobal('fetch', fetchMock);
    const p = await fetchTrafficProfile(points, [NOW - 2 * HOUR, NOW - HOUR, NOW, deps[0], deps[1]]);
    expect(p.status).toBe('ok');
    expect(p.points.map((x) => x.departureUtcMs)).toEqual([deps[0], deps[1]]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(p.note).toBe('Checked 2 departure times. 3 in the past skipped.');

    const allPast = await fetchTrafficProfile(points, [NOW - 2 * HOUR, NOW - HOUR]);
    expect(allPast.status).toBe('unavailable');
    expect(allPast.note).toBe('All departure times are in the past.');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('repeat calls hit the cache; a different route does not', async () => {
    const fetchMock = vi.fn(async (url: string) => summaryFor(url));
    vi.stubGlobal('fetch', fetchMock);
    const a = await fetchTrafficProfile(points, deps);
    const b = await fetchTrafficProfile(points, [...deps, NOW + 7 * HOUR]);
    expect(fetchMock).toHaveBeenCalledTimes(7);
    expect(b.points.slice(0, 6)).toEqual(a.points);
    await fetchTrafficProfile([points[0], { label: 'Weed', lat: 41.4226, lng: -122.3861 }], deps.slice(0, 2));
    expect(fetchMock).toHaveBeenCalledTimes(9);
  });

  it('an abort rejects with AbortError', async () => {
    const ac = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal!.reason))),
      ),
    );
    const pending = fetchTrafficProfile(points, deps, ac.signal);
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await expect(fetchTrafficProfile(points, deps, ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});
