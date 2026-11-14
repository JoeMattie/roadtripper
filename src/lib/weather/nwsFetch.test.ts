import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RouteSample, TripTimeline } from '../../types';
import { fetchAlerts, setAlertsBudgetMs } from './alerts';
import { fetchNwsPointForecasts, nwsGetJson, nwsProxyIsDown, setNwsBudgetMs, setNwsProxyBase } from './nws';
import { clearWeatherCache, fetchPointForecasts, openMeteoProxyIsDown, progressReporter, setOpenMeteoProxyBase } from './openMeteo';

const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 14, 6);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/geo+json' } });
const html = (status = 200) => new Response('<!doctype html><title>app</title>', { status, headers: { 'content-type': 'text/html' } });

/** A fake NWS: every point i (lat 40 + i / 10) is in cell TST/i,1 and zone forecast/CAZ00i. */
function upstream(path: string): Response {
  let m = /^\/points\/([\d.]+),(-?[\d.]+)$/.exec(path);
  if (m) {
    if (Number(m[1]) > 48) return json({ title: 'Data Unavailable For Requested Point', status: 404 }, 404);
    const i = Math.round((Number(m[1]) - 40) * 10);
    return json({
      properties: {
        gridId: 'TST', gridX: i, gridY: 1, timeZone: 'America/Los_Angeles',
        forecastGridData: `https://api.weather.gov/gridpoints/TST/${i},1`,
        forecastZone: `https://api.weather.gov/zones/forecast/CAZ00${i}`,
        county: 'https://api.weather.gov/zones/county/CAC093',
        fireWeatherZone: `https://api.weather.gov/zones/fire/CAZ20${i}`,
      },
    });
  }
  m = /^\/gridpoints\/TST\/(\d+),1$/.exec(path);
  if (m) {
    const vt = `${new Date(T0).toISOString().replace('.000Z', '+00:00')}/PT6H`;
    return json({
      geometry: { type: 'Polygon', coordinates: [[[-122.01, 40], [-121.99, 40], [-121.99, 40.02], [-122.01, 40.02], [-122.01, 40]]] },
      properties: {
        updateTime: '2026-11-14T00:16:37+00:00',
        elevation: { unitCode: 'wmoUnit:m', value: 100 },
        temperature: { uom: 'wmoUnit:degC', values: [{ validTime: vt, value: 10 + Number(m[1]) }] },
        windSpeed: { uom: 'wmoUnit:km_h-1', values: [{ validTime: vt, value: 20 }] },
        windGust: { uom: 'wmoUnit:km_h-1', values: [{ validTime: vt, value: 40 }] },
      },
    });
  }
  m = /^\/zones\?point=([\d.]+),/.exec(path);
  if (m) {
    const i = Math.round((Number(m[1]) - 40) * 10);
    return json({ features: [{ id: `https://api.weather.gov/zones/forecast/CAZ00${i}`, properties: {} }] });
  }
  if (path.startsWith('/alerts/active?status=actual&area=CA')) {
    return json({
      features: [
        {
          id: 'https://api.weather.gov/alerts/a1', geometry: null,
          properties: { id: 'a1', event: 'Wind Advisory', severity: 'Moderate', headline: 'h', description: 'd', areaDesc: 'Zone 1', onset: new Date(T0).toISOString(), ends: new Date(T0 + 9 * H).toISOString(), affectedZones: ['https://api.weather.gov/zones/forecast/CAZ001'] },
        },
      ],
    });
  }
  return json({ title: 'Not Found' }, 404);
}

const pts = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ lat: 40 + (from + i) / 10, lng: -122 }));
function timeline(n: number): TripTimeline {
  const samples: RouteSample[] = pts(n).map((p, i) => ({ index: i, ...p, distM: i * 11_000, etaUtcMs: T0 + i * 600_000, legIndex: 0 }));
  return { samples, departUtcMs: T0, arriveUtcMs: T0 + n * 600_000 } as unknown as TripTimeline;
}

describe('NWS transport: proxy first, direct fallback', () => {
  let calls: string[];
  /** How the proxy behaves in a test; null = forward to the fake upstream. */
  let proxy: ((path: string) => Response | Promise<Response>) | null;
  let direct: (path: string) => Response | Promise<Response>;

  beforeEach(() => {
    calls = [];
    proxy = null;
    direct = upstream;
    clearWeatherCache();
    setNwsProxyBase('/api/nws');
    setNwsBudgetMs(75_000);
    setAlertsBudgetMs(60_000);
    vi.stubGlobal('fetch', async (url: string, init?: { signal?: AbortSignal }) => {
      const viaProxy = url.startsWith('/api/nws');
      const path = viaProxy ? url.slice('/api/nws'.length) : url.replace('https://api.weather.gov', '');
      calls.push((viaProxy ? 'proxy ' : 'direct ') + path);
      const res = await (viaProxy ? (proxy ?? upstream)(path) : direct(path));
      if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return res;
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setNwsProxyBase('/api/nws');
    setNwsBudgetMs(75_000);
    setAlertsBudgetMs(60_000);
  });

  it('uses only the proxy while it works, with gridpoint paths built from office and cell', async () => {
    const res = await fetchNwsPointForecasts(pts(3));
    expect(res.status).toBe('ready');
    expect(res.note).toBe('Offices TST');
    expect(res.meta.source).toBe('NWS gridpoint forecast, offices TST');
    expect(res.forecasts.map((f) => f?.series.tempC[0])).toEqual([10, 11, 12]);
    expect(calls.every((c) => c.startsWith('proxy '))).toBe(true);
    expect(calls.filter((c) => c.includes('/gridpoints/')).sort()).toEqual(['proxy /gridpoints/TST/0,1', 'proxy /gridpoints/TST/1,1', 'proxy /gridpoints/TST/2,1']);
    expect(calls).toHaveLength(6);
    expect(nwsProxyIsDown()).toBe(false);
  });

  it('falls back to api.weather.gov when the proxy errors, and stops trying the proxy after three strikes', async () => {
    proxy = () => json({ error: 'upstream_failed' }, 502);
    const res = await fetchNwsPointForecasts(pts(4));
    expect(res.status).toBe('ready');
    expect(res.forecasts.every((f) => f != null)).toBe(true);
    expect(nwsProxyIsDown()).toBe(true);
    // every request was answered by the direct host; the proxy was tried only for the first few
    expect(calls.filter((c) => c.startsWith('direct '))).toHaveLength(8);
    const tried = calls.filter((c) => c.startsWith('proxy ')).length;
    expect(tried).toBeGreaterThanOrEqual(3);
    expect(tried).toBeLessThanOrEqual(6); // up to six were already in flight when the third strike landed
    calls = [];
    await fetchNwsPointForecasts(pts(2, 10));
    expect(calls.every((c) => c.startsWith('direct '))).toBe(true); // remembered for the session
  });

  it('gives up on the proxy at once when it answers with something that is not JSON', async () => {
    proxy = () => html(200); // e.g. a static host serving the app shell for unknown paths
    expect(await nwsGetJson('/zones?point=40,-122')).toEqual({ features: [{ id: 'https://api.weather.gov/zones/forecast/CAZ000', properties: {} }] });
    expect(nwsProxyIsDown()).toBe(true);
    expect(calls).toEqual(['proxy /zones?point=40,-122', 'direct /zones?point=40,-122']);
  });

  it('falls back when the proxy is unreachable, and reports the direct error when both fail', async () => {
    proxy = () => {
      throw new TypeError('Failed to fetch');
    };
    expect(await nwsGetJson('/points/40,-122')).toHaveProperty('properties.gridId', 'TST');
    expect(nwsProxyIsDown()).toBe(false); // one strike only
    direct = () => json({ title: 'boom' }, 503);
    await expect(nwsGetJson('/points/40,-122')).rejects.toMatchObject({ status: 503 });
  });

  it('confirms a proxy 404 at the source without counting it against the proxy', async () => {
    const res = await fetchNwsPointForecasts([{ lat: 49.3, lng: -123.1 }, ...pts(1)]);
    expect(res.status).toBe('partial');
    expect(res.forecasts.map((f) => (f ? 'ok' : 'null'))).toEqual(['null', 'ok']);
    expect(res.note).toBe('1 of 2 points outside NWS coverage.');
    expect(calls).toContain('direct /points/49.3,-123.1');
    expect(nwsProxyIsDown()).toBe(false);
  });

  it('can be told to go direct', async () => {
    setNwsProxyBase(null);
    await fetchNwsPointForecasts(pts(1));
    expect(calls).toEqual(['direct /points/40,-122', 'direct /gridpoints/TST/0,1']);
  });

  it('routes alerts through the same transport and reuses the forecast lookups', async () => {
    const tl = timeline(3);
    const first = await fetchAlerts(tl);
    expect(first.status).toBe('ok');
    expect(first.note).toBe('Active NWS alerts for CA.');
    expect(first.alerts.map((a) => [a.event, a.sampleIndices, a.overlapsTrip])).toEqual([['Wind Advisory', [1], true]]);
    expect(calls).toEqual(['proxy /zones?point=40,-122', 'proxy /zones?point=40.1,-122', 'proxy /zones?point=40.2,-122', 'proxy /alerts/active?status=actual&area=CA']);
    clearWeatherCache();
    await fetchNwsPointForecasts(pts(3));
    calls = [];
    const second = await fetchAlerts(tl);
    expect(calls).toEqual(['proxy /alerts/active?status=actual&area=CA']); // zones came from the /points answers
    expect(second.alerts[0].sampleIndices).toEqual([1]);
  });

  describe('running out of time', () => {
    /** Points 0 and 1 answer at once; everything else hangs until aborted. */
    const slowAfter = (n: number) => (path: string) => {
      const m = /(?:\/points\/|point=)([\d.]+)/.exec(path) ?? /TST\/(\d+),/.exec(path);
      const i = m ? (path.includes('TST/') ? Number(m[1]) : Math.round((Number(m[1]) - 40) * 10)) : -1;
      return i >= 0 && i < n ? upstream(path) : new Promise<Response>(() => {});
    };
    beforeEach(() => {
      vi.stubGlobal('fetch', (url: string, init?: { signal?: AbortSignal }) => {
        const path = url.replace('/api/nws', '').replace('https://api.weather.gov', '');
        calls.push(path);
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
          void Promise.resolve(slowAfter(2)(path)).then(resolve);
        });
      });
    });

    it('returns the forecasts that loaded, as partial, when the budget expires', async () => {
      setNwsBudgetMs(150);
      const t = Date.now();
      const res = await fetchNwsPointForecasts(pts(5));
      expect(Date.now() - t).toBeLessThan(2000);
      expect(res.status).toBe('partial');
      expect(res.forecasts.map((f) => (f ? 'ok' : 'null'))).toEqual(['ok', 'ok', 'null', 'null', 'null']);
      expect(res.note).toBe('2 of 5 points loaded (0.15 s limit).');
      expect(res.meta.modelRunUtcMs).toBe(Date.parse('2026-11-14T00:16:37Z'));
    });

    it('is unavailable, with the reason, when nothing loads in time', async () => {
      setNwsBudgetMs(100);
      const res = await fetchNwsPointForecasts(pts(3, 5));
      expect(res.status).toBe('unavailable');
      expect(res.forecasts).toEqual([null, null, null]);
      expect(res.note).toBe('NWS forecast unavailable: 3 of 3 points failed (0.1 s limit).');
    });

    it('still rejects with AbortError when the caller aborts', async () => {
      const c = new AbortController();
      setTimeout(() => c.abort(), 50);
      await expect(fetchNwsPointForecasts(pts(5), c.signal)).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('alerts: matches against the zones found before the limit', async () => {
      setAlertsBudgetMs(150);
      // zone lookups for samples 0 and 1 answer; 2 and 3 hang; the alerts request itself answers
      vi.stubGlobal('fetch', (url: string, init?: { signal?: AbortSignal }) => {
        const path = url.replace('/api/nws', '');
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
          if (path.startsWith('/alerts/')) resolve(upstream(path));
          else void Promise.resolve(slowAfter(2)(path)).then(resolve);
        });
      });
      const res = await fetchAlerts(timeline(4));
      expect(res.status).toBe('partial');
      expect(res.alerts.map((a) => a.sampleIndices)).toEqual([[1]]);
      expect(res.note).toBe('Active NWS alerts for CA. 2 of 4 points checked (0.15 s limit).');
    });
  });
});

describe('progress reporting', () => {
  beforeEach(() => {
    clearWeatherCache();
    setNwsProxyBase('/api/nws');
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.startsWith('/api/nws')) return upstream(url.slice('/api/nws'.length));
      if (url.includes('/static/meta.json')) return json({ last_run_initialisation_time: 1794592800 });
      const n = new URL(url).searchParams.get('latitude')!.split(',').length;
      const loc = { latitude: 1, longitude: 2, timezone: 'UTC', utc_offset_seconds: 0, hourly: { time: [T0 / 1000], temperature_2m: [5] } };
      return json(n === 1 ? loc : Array.from({ length: n }, () => loc));
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('throttles, never goes backwards, and always ends at total', () => {
    const seen: [number, number][] = [];
    const p = progressReporter((d, t) => seen.push([d, t]), 50);
    for (let i = 0; i < 49; i++) p.add();
    p.finish();
    p.finish();
    expect(seen[0]).toEqual([0, 50]);
    expect(seen[seen.length - 1]).toEqual([50, 50]);
    expect(seen.length).toBeLessThanOrEqual(3); // 49 synchronous steps collapse
    expect(seen.every(([d], i) => i === 0 || d >= seen[i - 1][0])).toBe(true);
    const throwing = progressReporter(() => {
      throw new Error('listener bug');
    }, 2);
    expect(() => throwing.finish()).not.toThrow();
    expect(() => progressReporter(undefined, 3).add()).not.toThrow();
  });

  it('NWS: two units per point, done === total at the end, and immediately when cached', async () => {
    const seen: [number, number][] = [];
    await fetchNwsPointForecasts(pts(4), undefined, (d, t) => seen.push([d, t]));
    expect(seen[0]).toEqual([0, 8]);
    expect(seen[seen.length - 1]).toEqual([8, 8]);
    const again: [number, number][] = [];
    await fetchNwsPointForecasts(pts(4), undefined, (d, t) => again.push([d, t]));
    expect(again[again.length - 1]).toEqual([8, 8]);
    expect(again.length).toBeLessThanOrEqual(2);
  });

  it('Open-Meteo points: counts locations per batch, cached ones at once', async () => {
    const seen: [number, number][] = [];
    await fetchPointForecasts(pts(150), undefined, (d, t) => seen.push([d, t]));
    expect(seen[0]).toEqual([0, 150]);
    expect(seen[seen.length - 1]).toEqual([150, 150]);
    const again: [number, number][] = [];
    await fetchPointForecasts(pts(150), undefined, (d, t) => again.push([d, t]));
    expect(again).toEqual([[150, 150]]);
    const mixed: [number, number][] = [];
    await fetchPointForecasts(pts(160), undefined, (d, t) => mixed.push([d, t]));
    expect(mixed[0]).toEqual([150, 160]);
    expect(mixed[mixed.length - 1]).toEqual([160, 160]);
  });
});

describe('Open-Meteo transport: proxy first, direct fallback', () => {
  let calls: string[];
  let proxy: (n: number) => Response;
  let direct: (n: number) => Response;
  const loc = { latitude: 1, longitude: 2, timezone: 'UTC', utc_offset_seconds: 0, hourly: { time: [T0 / 1000], temperature_2m: [5] } };
  const ok = (n: number) => json(n === 1 ? loc : Array.from({ length: n }, () => loc));
  const limited = () => json({ error: true, reason: 'Minutely API request limit exceeded. Please try again in one minute.' }, 429);

  beforeEach(() => {
    calls = [];
    proxy = ok;
    direct = ok;
    clearWeatherCache();
    setOpenMeteoProxyBase('/api/openmeteo');
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('/static/meta.json')) return json({ last_run_initialisation_time: 1794592800 });
      const viaProxy = url.startsWith('/api/openmeteo');
      const u = new URL(url, 'http://x');
      const n = u.searchParams.get('latitude')!.split(',').length;
      calls.push(`${viaProxy ? 'proxy' : 'direct'} ${u.pathname.replace('/api/openmeteo', '')} ${n} ${[...u.searchParams.keys()].sort().join(',')}`);
      return viaProxy ? proxy(n) : direct(n);
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setOpenMeteoProxyBase('/api/openmeteo');
  });

  it('uses only the proxy while it works, sending only allow-listed parameters', async () => {
    const res = await fetchPointForecasts(pts(150));
    expect(res.forecasts.every((f) => f != null)).toBe(true);
    expect(calls.sort()).toEqual([
      'proxy /v1/forecast 100 forecast_days,hourly,latitude,longitude,timeformat,timezone,wind_speed_unit',
      'proxy /v1/forecast 50 forecast_days,hourly,latitude,longitude,timeformat,timezone,wind_speed_unit',
    ]);
    expect(openMeteoProxyIsDown()).toBe(false);
  });

  it('falls back to the direct host on a proxied 429', async () => {
    proxy = limited;
    const res = await fetchPointForecasts(pts(3));
    expect(res.forecasts.every((f) => f != null)).toBe(true);
    expect(calls.map((c) => c.split(' ')[0])).toEqual(['proxy', 'direct']);
    expect(res.meta.source).not.toContain('failed');
    expect(openMeteoProxyIsDown()).toBe(false); // one strike
  });

  it('stops trying the proxy after three recovered failures, or one non-JSON answer', async () => {
    proxy = () => json({ error: 'upstream' }, 502);
    for (let k = 0; k < 4; k++) await fetchPointForecasts(pts(2, 10 * (k + 1)));
    expect(calls.map((c) => c.split(' ')[0])).toEqual(['proxy', 'direct', 'proxy', 'direct', 'proxy', 'direct', 'direct']);
    expect(openMeteoProxyIsDown()).toBe(true);

    setOpenMeteoProxyBase('/api/openmeteo');
    proxy = () => html(200);
    calls = [];
    await fetchPointForecasts(pts(2, 60));
    await fetchPointForecasts(pts(2, 70));
    expect(calls.map((c) => c.split(' ')[0])).toEqual(['proxy', 'direct', 'direct']);
  });

  it('yields nulls with the direct reason when both are rate-limited', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      proxy = limited;
      direct = limited;
      const p = fetchPointForecasts(pts(2));
      await vi.runAllTimersAsync();
      const res = await p;
      expect(res.forecasts).toEqual([null, null]);
      expect(res.meta.source).toMatch(/^Open-Meteo, GFS run Nov 13 18Z \+ HRRR Nov 13 18Z\. 2 of 2 points failed \(HTTP 429: Minutely API request limit exceeded/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('can be told to go direct', async () => {
    setOpenMeteoProxyBase(null);
    await fetchPointForecasts(pts(1));
    expect(calls.map((c) => c.split(' ')[0])).toEqual(['direct']);
  });
});
