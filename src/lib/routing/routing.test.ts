import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RouteLeg, RouteRequest } from '../../types';
import { clearRouteCache, fetchRoute, getRouteProvider, routeCacheKey } from './index';
import { limitVertices, osrmProvider, osrmUrl, parseOsrmResponse, thinLeg } from './osrm';
import { createTomTomProvider, parseTomTomResponse, toDepartAt, tomtomUrl } from './tomtom';

const req: RouteRequest = {
  points: [
    { label: 'San Diego', lat: 32.7157, lng: -117.1611 },
    { label: 'Portland', lat: 45.5152, lng: -122.6784 },
  ],
  departureUtcMs: Date.UTC(2026, 10, 14, 6, 0),
};

/** Same shape as the live demo server: one route-wide geometry, per-leg per-segment annotations. */
const osrmFixture = {
  code: 'Ok',
  routes: [
    {
      distance: 600,
      duration: 66,
      geometry: {
        type: 'LineString',
        coordinates: [
          [-117.1611, 32.7157],
          [-117.1611, 32.7166],
          [-117.1611, 32.7175],
          [-117.1611, 32.7193],
          [-117.1611, 32.7211],
        ],
      },
      legs: [
        // Annotation durations sum to 20 but the leg says 22 (turn costs): times are scaled to 22.
        { distance: 200, duration: 22, annotation: { duration: [10, 10], distance: [100, 100] } },
        { distance: 400, duration: 44, annotation: { duration: [20, 24], distance: [200, 200] } },
      ],
    },
  ],
  waypoints: [],
};

describe('OSRM parser', () => {
  it('splits the route geometry into legs using per-segment annotations', () => {
    const r = parseOsrmResponse(osrmFixture, 1234);
    expect(r.provider).toBe('osrm');
    expect(r.trafficAware).toBe(false);
    expect(r.timePrecision).toBe('segment');
    expect(r.note).toBe('Free-flow estimate (OSRM). No traffic.');
    expect(r.attribution).toMatch(/OSRM/);
    expect(r.attribution).toMatch(/OpenStreetMap contributors/);
    expect(r.fetchedAtMs).toBe(1234);
    expect(r.computedForDepartureUtcMs).toBeUndefined();
    expect(r.legs).toHaveLength(2);

    const [a, b] = r.legs;
    expect(a.coords).toHaveLength(3);
    expect(b.coords).toHaveLength(3);
    expect(b.coords[0]).toEqual(a.coords[2]); // legs share the waypoint vertex
    expect(a.cumDistM).toEqual([0, 100, 200]);
    expect(a.cumTimeS).toEqual([0, 11, 22]);
    expect(b.cumDistM).toEqual([0, 200, 400]);
    expect(b.cumTimeS).toEqual([0, 20, 44]);
    expect([a.distanceM, a.durationS, b.distanceM, b.durationS]).toEqual([200, 22, 400, 44]);
    expect(r.distanceM).toBe(600);
    expect(r.durationS).toBe(66);
  });

  it('rejects error and malformed responses', () => {
    expect(() => parseOsrmResponse({ code: 'NoRoute', message: 'Impossible route between points' })).toThrow(
      /Impossible route/,
    );
    expect(() => parseOsrmResponse(null)).toThrow(/OSRM/);
    const noAnnotations = structuredClone(osrmFixture) as any;
    delete noAnnotations.routes[0].legs[0].annotation;
    expect(() => parseOsrmResponse(noAnnotations)).toThrow(/annotations/);
    const tooLong = structuredClone(osrmFixture) as any;
    tooLong.routes[0].legs[1].annotation = { duration: [1, 1, 1, 1], distance: [1, 1, 1, 1] };
    expect(() => parseOsrmResponse(tooLong)).toThrow(/line up/);
  });

  it('builds the demo-server URL in lng,lat order', () => {
    expect(osrmUrl(req)).toBe(
      'https://router.project-osrm.org/route/v1/driving/-117.16110,32.71570;-122.67840,45.51520?overview=full&geometries=geojson&annotations=duration,distance&steps=true',
    );
  });
});

describe('vertex thinning', () => {
  // 10 km straight north in 10 m steps, with one right-angle jog in the middle.
  const n = 1000;
  const leg: RouteLeg = {
    coords: Array.from({ length: n + 1 }, (_, i) => [i > 500 ? -121.999 : -122, 40 + i * 0.00009]),
    cumDistM: Array.from({ length: n + 1 }, (_, i) => i * 10),
    cumTimeS: Array.from({ length: n + 1 }, (_, i) => i * 0.4),
    distanceM: n * 10,
    durationS: n * 0.4,
  };

  it('keeps endpoints and exact cumulative values at kept vertices', () => {
    const t = thinLeg(leg, 150);
    expect(t.coords.length).toBeLessThan(80);
    expect(t.coords.length).toBeGreaterThan(60);
    expect(t.coords[0]).toEqual(leg.coords[0]);
    expect(t.coords[t.coords.length - 1]).toEqual(leg.coords[n]);
    expect(t.cumDistM[t.cumDistM.length - 1]).toBe(leg.distanceM);
    expect(t.cumTimeS[t.cumTimeS.length - 1]).toBe(leg.durationS);
    expect(t.distanceM).toBe(leg.distanceM);
    t.coords.forEach((c, k) => {
      const i = leg.coords.indexOf(c);
      expect(t.cumDistM[k]).toBe(leg.cumDistM[i]);
      expect(t.cumTimeS[k]).toBe(leg.cumTimeS[i]);
      if (k > 0) expect(t.cumDistM[k]).toBeGreaterThan(t.cumDistM[k - 1]);
    });
    // The jog is preserved even though it is closer than the spacing to its neighbours.
    expect(t.coords).toContain(leg.coords[500]);
    expect(t.coords).toContain(leg.coords[501]);
  });

  it('limitVertices leaves small routes alone and caps big ones', () => {
    expect(limitVertices([leg])).toEqual([leg]);
    const capped = limitVertices([leg, leg], 300);
    expect(capped.reduce((s, l) => s + l.coords.length, 0)).toBeLessThanOrEqual(300);
    expect(capped[0].durationS).toBe(leg.durationS);
  });
});

/** Shape per TomTom Routing API v1 calculateRoute docs with computeTravelTimeFor=all. */
const tomtomFixture = {
  formatVersion: '0.0.12',
  routes: [
    {
      summary: {
        lengthInMeters: 3000,
        travelTimeInSeconds: 300,
        trafficDelayInSeconds: 45,
        trafficLengthInMeters: 800,
        departureTime: '2026-11-13T22:00:00-08:00',
        arrivalTime: '2026-11-13T22:05:00-08:00',
        noTrafficTravelTimeInSeconds: 240,
        historicTrafficTravelTimeInSeconds: 280,
        liveTrafficIncidentsTravelTimeInSeconds: 300,
      },
      legs: [
        {
          summary: {
            lengthInMeters: 1000,
            travelTimeInSeconds: 200,
            trafficDelayInSeconds: 45,
            noTrafficTravelTimeInSeconds: 140,
          },
          points: [
            { latitude: 32.7157, longitude: -117.1611 },
            { latitude: 32.7175, longitude: -117.1611 },
            { latitude: 32.7247, longitude: -117.1611 },
          ],
        },
        {
          summary: {
            lengthInMeters: 2000,
            travelTimeInSeconds: 100,
            trafficDelayInSeconds: 0,
            noTrafficTravelTimeInSeconds: 100,
          },
          points: [
            { latitude: 32.7247, longitude: -117.1611 },
            { latitude: 32.7337, longitude: -117.1611 },
            { latitude: 32.7427, longitude: -117.1611 },
          ],
        },
      ],
      sections: [],
    },
  ],
};

describe('TomTom parser', () => {
  it('uses real leg totals and spreads time within a leg by distance only', () => {
    const r = parseTomTomResponse(tomtomFixture, req.departureUtcMs, 99);
    expect(r.provider).toBe('tomtom');
    expect(r.trafficAware).toBe(true);
    expect(r.timePrecision).toBe('leg');
    expect(r.fetchedAtMs).toBe(99);
    expect(r.computedForDepartureUtcMs).toBe(req.departureUtcMs); // 22:00 -08:00 == 06:00Z
    expect(r.noTrafficDurationS).toBe(240);
    expect(r.trafficDelayS).toBe(60); // predicted 300 s minus free-flow 240 s, not TomTom's incident-only 45
    expect(r.distanceM).toBe(3000);
    expect(r.durationS).toBe(300);
    expect(r.attribution).toMatch(/TomTom/);

    const [a, b] = r.legs;
    expect(a.coords[0]).toEqual([-117.1611, 32.7157]); // [lng, lat]
    expect([a.distanceM, a.durationS, b.distanceM, b.durationS]).toEqual([1000, 200, 2000, 100]);
    // Leg 1 geometry splits 20% / 80% by distance, so time does too: the leg's 45 s delay is NOT
    // assigned to any particular segment.
    expect(a.cumDistM).toEqual([0, 200, 1000]);
    expect(a.cumTimeS).toEqual([0, 40, 200]);
    expect(b.cumDistM).toEqual([0, 1000, 2000]);
    expect(b.cumTimeS).toEqual([0, 50, 100]);
    // The slow leg and the fast leg keep their own totals (no route-wide smearing).
    expect(a.durationS / a.distanceM).toBeCloseTo(4 * (b.durationS / b.distanceM), 6);

    expect(r.note).toMatch(/^TomTom traffic for a Fri,? 10:00 PM PST departure: \+1 min over free flow\. Times within each leg are estimated\.$/);
  });

  it('falls back to summing leg summaries and flags a departure it could not honour', () => {
    const f = structuredClone(tomtomFixture) as any;
    delete f.routes[0].summary.noTrafficTravelTimeInSeconds;
    delete f.routes[0].summary.trafficDelayInSeconds;
    f.routes[0].summary.departureTime = '2026-11-14T01:30:00-08:00';
    const r = parseTomTomResponse(f, req.departureUtcMs);
    expect(r.noTrafficDurationS).toBe(240);
    expect(r.trafficDelayS).toBe(60);
    expect(r.computedForDepartureUtcMs).toBe(Date.UTC(2026, 10, 14, 9, 30));
    expect(r.note).toMatch(/^TomTom traffic for a Sat,? 1:30 AM PST departure: \+1 min over free flow\. Times within each leg are estimated\. Planned departure Fri,? 10:00 PM PST is in the past\.$/);
  });

  it('anchors times on TomTom progress points when present (segment precision)', () => {
    const f = structuredClone(tomtomFixture) as any;
    // pointIndex counts across both legs (the waypoint appears twice: indices 2 and 3).
    f.routes[0].progress = [
      { pointIndex: 0, travelTimeInSeconds: 0, distanceInMeters: 0 },
      { pointIndex: 1, travelTimeInSeconds: 120, distanceInMeters: 200 }, // slow first 200 m
      { pointIndex: 2, travelTimeInSeconds: 200, distanceInMeters: 1000 },
      { pointIndex: 5, travelTimeInSeconds: 300, distanceInMeters: 3000 },
    ];
    const r = parseTomTomResponse(f, req.departureUtcMs);
    expect(r.timePrecision).toBe('segment');
    expect(r.legs[0].cumTimeS).toEqual([0, 120, 200]); // provider anchors, not 20% / 80%
    expect(r.legs[1].cumTimeS).toEqual([0, 50, 100]); // no anchor mid-leg: distance-proportional
    expect(r.durationS).toBe(300);
    expect(r.note).toMatch(/^TomTom traffic for a Fri,? 10:00 PM PST departure: \+1 min over free flow\.$/);

    // Progress that does not line up with the geometry or the leg totals is ignored.
    for (const bad of [
      [{ pointIndex: 0, travelTimeInSeconds: 0 }, { pointIndex: 2, travelTimeInSeconds: 200 }, { pointIndex: 4, travelTimeInSeconds: 300 }],
      [{ pointIndex: 0, travelTimeInSeconds: 0 }, { pointIndex: 2, travelTimeInSeconds: 100 }, { pointIndex: 5, travelTimeInSeconds: 300 }],
    ]) {
      f.routes[0].progress = bad;
      const fallback = parseTomTomResponse(f, req.departureUtcMs);
      expect(fallback.timePrecision).toBe('leg');
      expect(fallback.legs[0].cumTimeS).toEqual([0, 40, 200]);
      expect(fallback.note).toMatch(/Times within each leg are estimated\.$/);
    }
  });

  it('rejects error responses', () => {
    expect(() =>
      parseTomTomResponse({ detailedError: { code: 'NO_ROUTE_FOUND', message: 'No route found' } }, 0),
    ).toThrow(/No route found/);
    expect(() => parseTomTomResponse({ routes: [] }, 0)).toThrow(/no route/);
  });

  it('builds the calculateRoute URL in lat,lng order with departAt and traffic params', () => {
    expect(toDepartAt(req.departureUtcMs)).toBe('2026-11-14T06:00:00+00:00');
    const raw = tomtomUrl(req, req.departureUtcMs - 3_600_000);
    // Same-origin proxy path, locations unencoded, and no key anywhere.
    expect(raw).toBe(
      '/api/tomtom/routing/1/calculateRoute/32.71570,-117.16110:45.51520,-122.67840/json' +
        '?traffic=true&travelMode=car&routeType=fastest&computeTravelTimeFor=all&routeRepresentation=polyline' +
        '&instructionsType=text&language=en-US' +
        '&extendedRouteRepresentation=travelTime&extendedRouteRepresentation=distance' +
        '&departAt=2026-11-14T06%3A00%3A00%2B00%3A00',
    );
    const url = new URL(raw, 'http://localhost');
    expect(url.searchParams.has('key')).toBe(false);
    expect(tomtomUrl(req, req.departureUtcMs - 3_600_000, 'https://example.test/tt/')).toMatch(
      /^https:\/\/example\.test\/tt\/routing\/1\/calculateRoute\//,
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      traffic: 'true',
      travelMode: 'car',
      routeType: 'fastest',
      computeTravelTimeFor: 'all',
      routeRepresentation: 'polyline',
      instructionsType: 'text',
      language: 'en-US',
      departAt: '2026-11-14T06:00:00+00:00',
      extendedRouteRepresentation: 'distance',
    });
    expect(url.searchParams.getAll('extendedRouteRepresentation')).toEqual(['travelTime', 'distance']);
    // A departure that is already in the past is sent as "now" (no departAt).
    expect(tomtomUrl(req, req.departureUtcMs + 1)).not.toMatch(/departAt/);
  });
});

describe('fetchRoute', () => {
  // OSRM by default, whatever flags the developer's env files set.
  beforeEach(() => {
    vi.stubEnv('VITE_TRAFFIC_ROUTING', '');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    clearRouteCache();
  });

  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('uses OSRM without a key, caches, and ignores departure time in the cache key', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(osrmFixture));
    vi.stubGlobal('fetch', fetchMock);
    expect(getRouteProvider().id).toBe('osrm');
    expect(getRouteProvider().departureSensitive).toBe(false);

    const a = await fetchRoute(req);
    const b = await fetchRoute({ ...req, departureUtcMs: req.departureUtcMs + 3_600_000 });
    expect(a.provider).toBe('osrm');
    expect(b).toBe(a);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await fetchRoute({ ...req, points: [req.points[0], { label: 'Weed', lat: 41.4226, lng: -122.3861 }] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not cache failures', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('Too Many Requests', { status: 429 }))
      .mockResolvedValueOnce(jsonResponse(osrmFixture));
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchRoute(req)).rejects.toThrow(/HTTP 429/);
    expect((await fetchRoute(req)).distanceM).toBe(600);
  });

  it('cache key includes departure (15 min buckets) only for departure-sensitive providers', () => {
    const tt = createTomTomProvider();
    const plus = (min: number) => ({ ...req, departureUtcMs: req.departureUtcMs + min * 60_000 });
    expect(routeCacheKey(osrmProvider, req)).toBe(routeCacheKey(osrmProvider, plus(60)));
    expect(routeCacheKey(tt, req)).toBe(routeCacheKey(tt, plus(5)));
    expect(routeCacheKey(tt, req)).not.toBe(routeCacheKey(tt, plus(60)));
    expect(routeCacheKey(tt, req)).not.toBe(routeCacheKey(osrmProvider, req));
  });

  it('TomTom enabled: falls back to OSRM with an explanatory note when TomTom fails', async () => {
    vi.stubEnv('VITE_TRAFFIC_ROUTING', 'tomtom');
    expect(getRouteProvider().id).toBe('tomtom');
    expect(getRouteProvider().departureSensitive).toBe(true);

    const fetchMock = vi.fn(async (url: string) =>
      String(url).startsWith('/api/tomtom/')
        ? new Response('<h1>Developer Inactive</h1>', { status: 403 })
        : jsonResponse(osrmFixture),
    );
    vi.stubGlobal('fetch', fetchMock);

    const r = await fetchRoute(req);
    expect(r.provider).toBe('osrm');
    expect(r.trafficAware).toBe(false);
    expect(r.timePrecision).toBe('segment');
    expect(r.note).toBe('TomTom unavailable (TomTom returned HTTP 403 (key rejected or quota exceeded)); using OSRM free-flow.');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Backoff: the next call does not hammer TomTom again and reuses the cached baseline.
    await fetchRoute({ ...req, departureUtcMs: req.departureUtcMs + 3_600_000 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('TomTom enabled but the proxy has no key: falls back and says so', async () => {
    vi.stubEnv('VITE_TRAFFIC_ROUTING', 'tomtom');
    const fetchMock = vi.fn(async (url: string) =>
      String(url).startsWith('/api/tomtom/')
        ? jsonResponse({ error: 'tomtom_not_configured' }, 503)
        : jsonResponse(osrmFixture),
    );
    vi.stubGlobal('fetch', fetchMock);
    const r = await fetchRoute(req);
    expect(r.provider).toBe('osrm');
    expect(r.trafficAware).toBe(false);
    expect(r.note).toBe('TomTom unavailable (no TomTom key on the server); using OSRM free-flow.');
    await fetchRoute({ ...req, departureUtcMs: req.departureUtcMs + 3_600_000 });
    expect(fetchMock).toHaveBeenCalledTimes(2); // proxy is not asked again
  });

  it('TomTom enabled and healthy: returns the traffic-aware result via the proxy', async () => {
    vi.stubEnv('VITE_TRAFFIC_ROUTING', 'tomtom');
    const fetchMock = vi.fn(async (_url: string) => jsonResponse(tomtomFixture));
    vi.stubGlobal('fetch', fetchMock);
    const r = await fetchRoute(req);
    expect(r.provider).toBe('tomtom');
    expect(r.trafficAware).toBe(true);
    await fetchRoute({ ...req, departureUtcMs: req.departureUtcMs + 3_600_000 });
    expect(fetchMock).toHaveBeenCalledTimes(2); // different departure bucket -> refetch
    for (const [url] of fetchMock.mock.calls) {
      expect(url).toMatch(/^\/api\/tomtom\/routing\/1\/calculateRoute\//);
      expect(url).not.toMatch(/[?&]key=/);
    }
  });
});
