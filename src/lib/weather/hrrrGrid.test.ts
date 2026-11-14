import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RouteSample, TripTimeline } from '../../types';
import { sampleGrid } from './grid';
import { decodeHrrrGrid, fetchHrrrWeatherGrid, hrrrGridUrl, planHrrrRequest, setHrrrBaseUrl } from './hrrrGrid';
import {
  HRRR_GFS_SHASTA,
  HRRR_GFS_SHASTA_URL,
  HRRR_SHASTA,
  HRRR_SHASTA_URL,
  hrrrFixtureBytes,
} from './__fixtures__/hrrrFixtures';

const TOKEN = '2026111404-2026111400-2026111400';

/** I-5 past Weed CA, south to north: a short trip whose 15 km corridor stays inside 41..42 N, 123..122 W. */
function timeline(departUtcMs: number, arriveUtcMs: number): TripTimeline {
  const pts: [number, number][] = [
    [41.35, -122.3],
    [41.42, -122.39],
    [41.5, -122.4],
    [41.65, -122.45],
  ];
  const samples: RouteSample[] = pts.map(([lat, lng], index) => ({
    index,
    lat,
    lng,
    distM: index * 12_000,
    etaUtcMs: departUtcMs + ((arriveUtcMs - departUtcMs) * index) / (pts.length - 1),
    legIndex: 0,
  }));
  return {
    samples,
    departUtcMs,
    arriveUtcMs,
    path: { coords: pts.map(([lat, lng]) => [lng, lat]), distM: samples.map((s) => s.distM), tMs: samples.map((s) => s.etaUtcMs) },
    stops: [],
    totalDistM: 36_000,
    driveDurationS: (arriveUtcMs - departUtcMs) / 1000,
    stopDurationS: 0,
  } as unknown as TripTimeline;
}

interface Call {
  url: string;
}

function latestBody(startUtc: string, endUtc: string) {
  return { token: TOKEN, coverage: { startUtc, endUtc, hrrrEndUtc: '2026-11-16T00:00:00Z' } };
}

/** Stub fetch: /latest answers `latest`, /grid answers `grid` (bytes, or a Response factory). */
function stubFetch(latest: unknown, grid: Uint8Array | (() => Response)): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push({ url });
      if (url.includes('/latest')) return new Response(JSON.stringify(latest), { status: 200 });
      if (typeof grid === 'function') return grid();
      return new Response(grid as BodyInit, { status: 200 });
    }),
  );
  return calls;
}

beforeEach(() => setHrrrBaseUrl('/api/hrrr'));
afterEach(() => vi.unstubAllGlobals());

describe('decodeHrrrGrid', () => {
  it('decodes a recorded response: axes, times, sources, values', async () => {
    const g = await decodeHrrrGrid(hrrrFixtureBytes(HRRR_SHASTA));
    expect(g.lats.length).toBe(21);
    expect(g.lngs.length).toBe(21);
    expect(g.lats[0]).toBe(41);
    expect(g.lats[20]).toBe(42);
    expect(g.lngs[0]).toBe(-123);
    expect(g.lngs[20]).toBe(-122);
    expect(g.timesUtcMs).toEqual([Date.UTC(2026, 10, 14, 21), Date.UTC(2026, 10, 14, 22), Date.UTC(2026, 10, 14, 23)]);
    expect(g.header.sources.map((s) => `${s.model} ${s.run}`)).toEqual(['hrrr 2026111404', 'hrrr 2026111400']);
    expect(g.header.frameSource).toEqual([0, 0, 1]);
    expect(g.header.frameForecastHour).toEqual([17, 18, 23]);

    // Values decoded from the same bytes by an independent Python decoder (numpy + zlib).
    const at = (name: string, t: number, lat: number, lng: number) =>
      g.fields[name][(t * 21 + Math.round((lat - 41) / 0.05)) * 21 + Math.round((lng + 123) / 0.05)];
    const weed = [41.4, -122.4] as const;
    expect([0, 1, 2].map((t) => at('windU', t, ...weed))).toEqual([-12, -13, -15]);
    expect([0, 1, 2].map((t) => at('windV', t, ...weed))).toEqual([30, 31, 30]);
    expect([0, 1, 2].map((t) => at('gustKph', t, ...weed))).toEqual([61, 62, 62]);
    expect([0, 1, 2].map((t) => at('tempC', t, ...weed))).toEqual([5, 5.5, 5.5]);
    expect(at('precipMm', 0, ...weed)).toBeCloseTo(0.1, 5);
    expect(at('precipMm', 1, ...weed)).toBeCloseTo(0.05, 5);
    expect(at('precipMm', 0, 41.25, -122.3)).toBeCloseTo(0.6, 5);
    expect([0, 1, 2].map((t) => at('tempC', t, 41.7, -122.6))).toEqual([10.25, 9.5, 9]);
    expect([0, 1, 2].map((t) => at('gustKph', t, 41.7, -122.6))).toEqual([26, 35, 33]);

    // Against the raw HRRR file read with ecCodes (nearest grid point, 1.2 km and 0.2 km from the nodes):
    // gust 60.6 km/h and 5.56 C at (41.4, -122.4); gust 26.4 km/h and 10.12 C at (41.7, -122.6).
    expect(Math.abs(at('gustKph', 0, ...weed) - 60.6)).toBeLessThan(3);
    expect(Math.abs(at('tempC', 0, ...weed) - 5.56)).toBeLessThan(1);
    expect(Math.abs(at('gustKph', 0, 41.7, -122.6) - 26.4)).toBeLessThan(1);
    expect(Math.abs(at('tempC', 0, 41.7, -122.6) - 10.12)).toBeLessThan(0.3);
  });

  it('puts a known feature in the right place: Mt Shasta (41.41 N, 122.19 W) is the coldest node', async () => {
    const g = await decodeHrrrGrid(hrrrFixtureBytes(HRRR_SHASTA));
    for (let t = 0; t < 3; t++) {
      let best = 0;
      for (let i = 1; i < 441; i++) if (g.fields.tempC[t * 441 + i] < g.fields.tempC[t * 441 + best]) best = i;
      expect(g.lats[Math.floor(best / 21)]).toBe(41.4);
      expect(g.lngs[best % 21]).toBe(-122.2);
      // The summit node is well below freezing while the box averages about +5 C.
      expect(g.fields.tempC[t * 441 + best]).toBeLessThan(-5);
    }
  });

  it('rejects damaged responses with a clear message', async () => {
    const good = hrrrFixtureBytes(HRRR_SHASTA);
    await expect(decodeHrrrGrid(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]))).rejects.toThrow(/not in RTG1 format/);
    await expect(decodeHrrrGrid(good.slice(0, good.length - 100))).rejects.toThrow(/truncated/);
    const bad = good.slice();
    for (let i = bad.length - 600; i < bad.length - 500; i++) bad[i] ^= 0xff;
    await expect(decodeHrrrGrid(bad)).rejects.toThrow(/HRRR grid/);
  });
});

describe('fetchHrrrWeatherGrid', () => {
  it('requests the canonical URL and builds a WeatherGrid masked to the corridor', async () => {
    const calls = stubFetch(latestBody('2026-11-14T21:00:00Z', '2026-11-14T23:00:00Z'), hrrrFixtureBytes(HRRR_SHASTA));
    const progress: [number, number][] = [];
    const tl = timeline(Date.UTC(2026, 10, 14, 21, 10), Date.UTC(2026, 10, 14, 21, 50));
    const grid = await fetchHrrrWeatherGrid(tl, { stepDeg: 0.05, corridorKm: 15 }, undefined, (d, n) => progress.push([d, n]));

    expect(calls.map((c) => c.url)).toEqual(['/api/hrrr/latest', `/api/hrrr${HRRR_SHASTA_URL}`]);
    expect(progress[0]).toEqual([0, 3]);
    expect(progress[progress.length - 1]).toEqual([3, 3]);

    expect(grid.stepDeg).toBe(0.05);
    expect(grid.timesUtcMs).toEqual([Date.UTC(2026, 10, 14, 21), Date.UTC(2026, 10, 14, 22), Date.UTC(2026, 10, 14, 23)]);
    expect(grid.lats[0]).toBeGreaterThanOrEqual(41);
    expect(grid.lats[grid.lats.length - 1]).toBeLessThanOrEqual(42);
    for (let i = 1; i < grid.lats.length; i++) expect(grid.lats[i]).toBeGreaterThan(grid.lats[i - 1]);
    for (let j = 1; j < grid.lngs.length; j++) expect(grid.lngs[j]).toBeGreaterThan(grid.lngs[j - 1]);
    const n = grid.timesUtcMs.length * grid.lats.length * grid.lngs.length;
    for (const f of [grid.windU, grid.windV, grid.windKph, grid.gustKph, grid.precipMm, grid.tempC]) expect(f.length).toBe(n);

    // Weed (41.4, -122.4) is on the route: wind from the SSE at 21Z, 12 km/h westward and 30 km/h northward.
    const a = grid.lats.indexOf(41.4);
    const b = grid.lngs.indexOf(-122.4);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(b).toBeGreaterThanOrEqual(0);
    const idx = a * grid.lngs.length + b;
    expect(grid.windU[idx]).toBe(-12);
    expect(grid.windV[idx]).toBe(30);
    expect(grid.windKph[idx]).toBeCloseTo(Math.hypot(12, 30), 4);
    expect(grid.gustKph[idx]).toBe(61);
    expect(grid.tempC[idx]).toBe(5);
    expect(grid.precipMm[idx]).toBeCloseTo(0.1, 5);
    // Second frame, same node.
    expect(grid.gustKph[grid.lats.length * grid.lngs.length + idx]).toBe(62);
    // sampleGrid (the map layer's reader) agrees, and blends in time.
    expect(sampleGrid(grid, 'gustKph', 41.4, -122.4, Date.UTC(2026, 10, 14, 21))).toBeCloseTo(61, 4);
    expect(sampleGrid(grid, 'gustKph', 41.4, -122.4, Date.UTC(2026, 10, 14, 21, 30))).toBeCloseTo(61.5, 4);

    // Corridor mask: 15 km from the route. The node 30 km west of Weed is blank; cellCount counts the rest.
    const far = a * grid.lngs.length + grid.lngs.indexOf(-122.6);
    expect(grid.lngs.indexOf(-122.6)).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(grid.gustKph[far])).toBe(true);
    expect(Number.isNaN(grid.windU[far])).toBe(true);
    let filled = 0;
    for (let i = 0; i < grid.lats.length * grid.lngs.length; i++) if (!Number.isNaN(grid.tempC[i])) filled++;
    expect(filled).toBe(grid.cellCount);
    expect(filled).toBeGreaterThan(20);
    expect(filled).toBeLessThan(grid.lats.length * grid.lngs.length);

    expect(grid.meta.source).toMatch(
      /^NOAA HRRR 3 km, run Nov 14 04Z to \+18 h, then 00Z to \+23 h, 0\.05° grid$/,
    );
    expect(grid.meta.modelRunUtcMs).toBe(Date.UTC(2026, 10, 14, 4));
    expect(grid.meta.attribution).toBe('NOAA HRRR / GFS via NOAA Open Data');
    expect(grid.meta.coverageStartUtcMs).toBe(Date.UTC(2026, 10, 14, 21));
    expect(grid.meta.coverageEndUtcMs).toBe(Date.UTC(2026, 10, 14, 23));
    expect(grid.frameSource).toEqual([0, 0, 1]);
    expect(grid.sources.map((s) => s.model)).toEqual(['hrrr', 'hrrr']);
    expect(grid.runToken).toBe(TOKEN);
  });

  it('describes runs newest first even when the window starts before the newest run (older run feeds frame 0)', async () => {
    // Re-head the recorded body the way the service encoded it before it ordered sources by preference:
    // sources listed by first frame, so the older 00Z run is index 0.
    const body = hrrrFixtureBytes(HRRR_SHASTA);
    const len = new DataView(body.buffer).getUint32(4, true);
    const header = JSON.parse(new TextDecoder().decode(body.subarray(8, 8 + len)));
    header.sources.reverse();
    header.frameSource = [0, 1, 1]; // 21Z from run 00Z, then two frames from run 04Z
    header.frameForecastHour = [21, 18, 19];
    let hj = new TextEncoder().encode(JSON.stringify(header));
    const padded = new Uint8Array(hj.length + ((4 - (hj.length % 4)) % 4)).fill(32);
    padded.set(hj);
    hj = padded;
    const out = new Uint8Array(8 + hj.length + body.length - 8 - len);
    out.set(body.subarray(0, 4));
    new DataView(out.buffer).setUint32(4, hj.length, true);
    out.set(hj, 8);
    out.set(body.subarray(8 + len), 8 + hj.length);
    stubFetch(latestBody('2026-11-14T21:00:00Z', '2026-11-14T23:00:00Z'), out);
    const tl = timeline(Date.UTC(2026, 10, 14, 21, 10), Date.UTC(2026, 10, 14, 21, 50));
    const grid = await fetchHrrrWeatherGrid(tl, { stepDeg: 0.05, corridorKm: 15 });
    expect(grid.meta.source).toBe('NOAA HRRR 3 km, run Nov 14 04Z to +19 h, then 00Z to +21 h, 0.05° grid');
    expect(grid.meta.modelRunUtcMs).toBe(Date.UTC(2026, 10, 14, 4));
    expect(grid.frameSource).toEqual([0, 1, 1]);
    expect(grid.sources.map((x) => x.run)).toEqual(['2026111400', '2026111404']);
  });

  it('by default keeps every node of the box: no corridor mask', async () => {
    const calls = stubFetch(latestBody('2026-11-14T21:00:00Z', '2026-11-14T23:00:00Z'), hrrrFixtureBytes(HRRR_SHASTA));
    const tl = timeline(Date.UTC(2026, 10, 14, 21, 10), Date.UTC(2026, 10, 14, 21, 50));
    const grid = await fetchHrrrWeatherGrid(tl, { stepDeg: 0.05 });
    // Route 41.35..41.65 N, 122.45..122.3 W padded by 150 km (1.35 deg of latitude, 1.8 of longitude).
    expect(calls[1].url).toBe(`/api/hrrr/grid?south=40&west=-125&north=43&east=-120&start=2026111421&end=2026111423&step=0.05&run=${TOKEN}`);
    // The stub answers with the recorded 41..42 N, 123..122 W box; the grid is that whole lattice.
    expect(grid.lats.length).toBe(21);
    expect(grid.lngs.length).toBe(21);
    expect(grid.lats[0]).toBe(41);
    expect(grid.lngs[20]).toBe(-122);
    expect(grid.cellCount).toBe(441);
    for (const f of [grid.windU, grid.windV, grid.windKph, grid.gustKph, grid.precipMm, grid.tempC]) {
      expect(f.length).toBe(3 * 441);
      expect(f.some((x) => Number.isNaN(x))).toBe(false);
    }
    const at = (lat: number, lng: number) => Math.round((lat - 41) / 0.05) * 21 + Math.round((lng + 123) / 0.05);
    expect(grid.gustKph[at(41.4, -122.4)]).toBe(61);
    expect(grid.windKph[at(41.4, -122.4)]).toBeCloseTo(Math.hypot(12, 30), 4);
    // 30 km and 60 km off the route: blank with corridorKm: 15, filled now.
    expect(grid.gustKph[at(41.7, -122.6)]).toBe(26);
    expect(grid.tempC[at(41.4, -122.2)]).toBe(-6.25); // Mt Shasta
    expect(grid.gustKph[441 + at(41.7, -122.6)]).toBe(35);
    expect(grid.meta.source).toBe('NOAA HRRR 3 km, run Nov 14 04Z to +18 h, then 00Z to +23 h, 0.05° grid');
  });

  describe('planHrrrRequest', () => {
    const H = 3_600_000;
    const dep = Date.UTC(2026, 10, 14, 12, 20);
    const trip = (pts: [number, number][], hours = 17) =>
      ({
        samples: pts.map(([lat, lng], index) => ({ index, lat, lng, distM: 0, etaUtcMs: 0, legIndex: 0 })),
        path: { coords: [] },
        departUtcMs: dep,
        arriveUtcMs: dep + hours * H,
      }) as unknown as TripTimeline;
    const sdPdx = trip([[32.72, -117.16], [45.52, -122.68]]);

    it('route-derived box: 150 km margin, whole degrees, 0.1 degree, 6 h padding', () => {
      // 12:20 + 17 h = 05:20 -> window 06Z .. 12Z next day = 31 frames.
      expect(planHrrrRequest(sdPdx)).toEqual({
        box: { south: 31, west: -125, north: 47, east: -115 },
        stepDeg: 0.1,
        startUtcMs: Date.UTC(2026, 10, 14, 6),
        endUtcMs: Date.UTC(2026, 10, 15, 12),
        nodes: 161 * 101,
        frames: 31,
      });
      expect(planHrrrRequest(trip([]))).toBeNull();
    });

    it('explicit box: snapped outward, clamped, step by size', () => {
      // City scale: the finest step.
      const city = planHrrrRequest(sdPdx, { box: { south: 33.2, west: -118.9, north: 34.9, east: -117.1 } })!;
      expect(city.box).toEqual({ south: 33, west: -119, north: 35, east: -117 });
      expect(city.stepDeg).toBe(0.05);
      expect(city.nodes).toBe(41 * 41);
      expect(city.frames).toBe(31);
      // State scale, 10 x 10 degrees: 0.05 is 1.2 M node-frames, 0.1 is 316 k.
      const state = planHrrrRequest(sdPdx, { box: { south: 32, west: -125, north: 42, east: -115 } })!;
      expect(state.stepDeg).toBe(0.1);
      expect(state.nodes).toBe(101 * 101);
      // In between: 6 x 8 degrees fits at 0.05 (121 x 161 x 31 = 604 k).
      expect(planHrrrRequest(sdPdx, { box: { south: 36, west: -124, north: 42, east: -116 } })!.stepDeg).toBe(0.05);
      // 18 x 20 degrees: 0.125 (145 x 161 x 31 = 724 k) is over, 0.2 fits.
      expect(planHrrrRequest(sdPdx, { box: { south: 30, west: -125, north: 48, east: -105 } })!.stepDeg).toBe(0.2);
      // stepDeg is a floor on fineness.
      expect(planHrrrRequest(sdPdx, { box: { south: 33, west: -119, north: 35, east: -117 }, stepDeg: 0.2 })!.stepDeg).toBe(0.2);
      // Outside the service area: clamped, never inverted.
      const far = planHrrrRequest(sdPdx, { box: { south: 10, west: -170, north: 15, east: -150 } })!;
      expect(far.box).toEqual({ south: 20, west: -135, north: 21, east: -134 });
      const big = planHrrrRequest(sdPdx, { box: { south: -10, west: -179, north: 80, east: 10 } })!;
      expect(big.box).toEqual({ south: 20, west: -135, north: 55, east: -59 });
    });

    it('a box too big for 0.25 degrees keeps the step and shortens the window around the trip', () => {
      // Lower 48: 105 x 237 = 24,885 nodes -> 28 frames allowed; the trip (12Z to 06Z) needs 19, leaving 4 h before and 5 h after.
      const conus = planHrrrRequest(sdPdx, { box: { south: 24, west: -125, north: 50, east: -66 } })!;
      expect(conus.stepDeg).toBe(0.25);
      expect(conus.frames).toBe(28);
      expect(conus.nodes * conus.frames).toBeLessThanOrEqual(700_000);
      expect(conus.startUtcMs).toBe(Date.UTC(2026, 10, 14, 8));
      expect(conus.endUtcMs).toBe(Date.UTC(2026, 10, 15, 11));
      // Whole service area: 141 x 305 = 43,005 nodes -> 16 frames, fewer than the trip: from departure on.
      const all = planHrrrRequest(sdPdx, { box: { south: 20, west: -135, north: 55, east: -59 } })!;
      expect(all.stepDeg).toBe(0.25);
      expect(all.frames).toBe(16);
      expect(all.startUtcMs).toBe(Date.UTC(2026, 10, 14, 12));
      expect(all.endUtcMs).toBe(Date.UTC(2026, 10, 15, 3));
      // A three-day trip in a state-size box: step coarsens before the window is touched.
      const long = planHrrrRequest(trip([[32.72, -117.16], [45.52, -122.68]], 72), { box: { south: 32, west: -125, north: 42, east: -115 } })!;
      expect(long.frames).toBe(86);
      expect(long.stepDeg).toBe(0.125);
    });

    it('corridor mode reports the corridor box at the requested step', () => {
      const p = planHrrrRequest(timeline(dep, dep + H), { stepDeg: 0.05, corridorKm: 15 })!;
      expect(p.box).toEqual({ south: 41, west: -123, north: 42, east: -122 });
      expect(p.stepDeg).toBe(0.05);
    });
  });

  it('opts.box: requests that box at the planned step and returns it on the grid, unmasked', async () => {
    const calls = stubFetch(latestBody('2026-11-14T21:00:00Z', '2026-11-14T23:00:00Z'), hrrrFixtureBytes(HRRR_SHASTA));
    const tl = timeline(Date.UTC(2026, 10, 14, 21, 10), Date.UTC(2026, 10, 14, 21, 50));
    const opts = { box: { south: 41.2, west: -122.9, north: 41.8, east: -122.1 } };
    const plan = planHrrrRequest(tl, opts)!;
    const grid = await fetchHrrrWeatherGrid(tl, opts);
    expect(calls[1].url).toBe(`/api/hrrr${HRRR_SHASTA_URL}`);
    expect(grid.box).toEqual({ south: 41, west: -123, north: 42, east: -122 });
    expect(grid.box).toEqual(plan.box);
    expect(grid.stepDeg).toBe(0.05);
    expect(grid.stepDeg).toBe(plan.stepDeg);
    expect(grid.lats[0]).toBe(41);
    expect(grid.lats[grid.lats.length - 1]).toBe(42);
    expect(grid.lngs[0]).toBe(-123);
    expect(grid.lngs[grid.lngs.length - 1]).toBe(-122);
    expect(grid.cellCount).toBe(441);
    expect(grid.gustKph.some((x) => Number.isNaN(x))).toBe(false);
    expect(grid.tempC[Math.round(0.4 / 0.05) * 21 + Math.round(0.8 / 0.05)]).toBe(-6.25); // Mt Shasta
  });

  it('labels frames that come from GFS', async () => {
    const calls = stubFetch(latestBody('2026-11-15T23:00:00Z', '2026-11-16T01:00:00Z'), hrrrFixtureBytes(HRRR_GFS_SHASTA));
    const tl = timeline(Date.UTC(2026, 10, 15, 23, 30), Date.UTC(2026, 10, 16, 0, 20));
    const grid = await fetchHrrrWeatherGrid(tl, { stepDeg: 0.05, corridorKm: 15 });
    expect(calls[1].url).toBe(`/api/hrrr${HRRR_GFS_SHASTA_URL}`);
    expect(grid.meta.source).toMatch(
      /^NOAA HRRR 3 km, run Nov 14 00Z to \+48 h, then GFS 00Z to \+49 h, 0\.05° grid$/,
    );
    expect(grid.sources.map((s) => s.model)).toEqual(['hrrr', 'gfs']);
    expect(grid.frameSource).toEqual([0, 0, 1]);
    const idx = grid.lats.indexOf(41.4) * grid.lngs.length + grid.lngs.indexOf(-122.4);
    const frame = grid.lats.length * grid.lngs.length;
    expect([0, 1, 2].map((t) => grid.gustKph[t * frame + idx])).toEqual([26, 23, 11]);
    expect([0, 1, 2].map((t) => grid.tempC[t * frame + idx])).toEqual([5, 4.75, 3]);
    expect(grid.precipMm[idx]).toBeCloseTo(1.1, 5);
  });

  it('pads the window by 6 h and clamps it to the model coverage; default step is 0.1', async () => {
    const calls = stubFetch(latestBody('2026-11-14T05:00:00Z', '2026-11-19T00:00:00Z'), () => new Response('nope', { status: 500 }));
    const tl = timeline(Date.UTC(2026, 10, 14, 8, 10), Date.UTC(2026, 10, 14, 20, 40));
    await expect(fetchHrrrWeatherGrid(tl, { corridorKm: 15 })).rejects.toThrow(/HRRR grid download failed \(HTTP 500\)/);
    // depart 08:10 - 6 h = 02:00, clamped to coverage start 05:00; arrive 20:40 -> 21:00 + 6 h = 03:00 next day.
    expect(calls[1].url).toBe(
      `/api/hrrr/grid?south=41&west=-123&north=42&east=-122&start=2026111405&end=2026111503&step=0.1&run=${TOKEN}`,
    );
    expect(hrrrGridUrl({ south: 32, west: -125, north: 46, east: -116, startUtcMs: Date.UTC(2026, 10, 14, 6), endUtcMs: Date.UTC(2026, 10, 15, 12), stepDeg: 0.1, token: TOKEN })).toBe(
      `/api/hrrr/grid?south=32&west=-125&north=46&east=-116&start=2026111406&end=2026111512&step=0.1&run=${TOKEN}`,
    );
  });

  it('rejects with the service error message, and when the trip is outside the forecast range', async () => {
    stubFetch(
      latestBody('2026-11-14T05:00:00Z', '2026-11-19T00:00:00Z'),
      () => new Response(JSON.stringify({ error: { code: 'run_expired', message: 'run 2026111404 is too old to serve' } }), { status: 410 }),
    );
    const tl = timeline(Date.UTC(2026, 10, 14, 8), Date.UTC(2026, 10, 14, 9));
    await expect(fetchHrrrWeatherGrid(tl, { corridorKm: 15 })).rejects.toThrow(/HTTP 410\): run 2026111404 is too old/);

    const calls = stubFetch(latestBody('2026-11-14T05:00:00Z', '2026-11-19T00:00:00Z'), hrrrFixtureBytes(HRRR_SHASTA));
    const late = timeline(Date.UTC(2026, 10, 25, 8), Date.UTC(2026, 10, 25, 9));
    await expect(fetchHrrrWeatherGrid(late, { corridorKm: 15 })).rejects.toThrow(/outside the forecast range/);
    expect(calls.length).toBe(1);
  });

  it('rejects when the run lookup fails or is not JSON', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>', { status: 200 })));
    const tl = timeline(Date.UTC(2026, 10, 14, 8), Date.UTC(2026, 10, 14, 9));
    await expect(fetchHrrrWeatherGrid(tl)).rejects.toThrow(/run lookup failed: response is not JSON/);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'missing or wrong x-roadtripper-key header' } }), { status: 401 })));
    await expect(fetchHrrrWeatherGrid(tl)).rejects.toThrow(/HTTP 401\): missing or wrong/);
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))));
    await expect(fetchHrrrWeatherGrid(tl)).rejects.toThrow(/HRRR run lookup failed: Failed to fetch/);
  });

  it('rejects with AbortError when the caller aborts', async () => {
    const ctl = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
          }),
      ),
    );
    const tl = timeline(Date.UTC(2026, 10, 14, 8), Date.UTC(2026, 10, 14, 9));
    const p = fetchHrrrWeatherGrid(tl, undefined, ctl.signal);
    ctl.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    const pre = new AbortController();
    pre.abort();
    await expect(fetchHrrrWeatherGrid(tl, undefined, pre.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});
