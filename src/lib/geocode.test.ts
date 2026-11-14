import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TOMTOM_SEARCH_ADDRESS,
  TOMTOM_SEARCH_AIRPORT,
  TOMTOM_SEARCH_CITY,
  TOMTOM_SEARCH_EMPTY,
  TOMTOM_SEARCH_POI,
} from './__fixtures__/tomtomSearch';
import { clearGeocodeCache, parseTomTomSearch, resolvePlaceTimezone, searchPlaces, tomtomSearchUrl } from './geocode';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const OPEN_METEO_WEED = {
  results: [
    { name: 'Weed', latitude: 41.42265, longitude: -122.38613, timezone: 'America/Los_Angeles', country_code: 'US', country: 'United States', admin1: 'California' },
    { name: 'Weed', latitude: 32.8026, longitude: -105.51748, timezone: 'America/Denver', country_code: 'US', country: 'United States', admin1: 'New Mexico' },
  ],
};

describe('parseTomTomSearch (real responses)', () => {
  it('street address: the typed partial address is the first result', () => {
    const places = parseTomTomSearch(TOMTOM_SEARCH_ADDRESS, '1600 pacific hwy san diego');
    expect(places[0]).toEqual({ label: '1600 Pacific Highway, San Diego, CA 92101', lat: 32.721947, lng: -117.17217 });
    expect(places.map((p) => p.label)).toEqual([
      '1600 Pacific Highway, San Diego, CA 92101',
      'Pacific Highway Frontage Road, San Diego, CA',
      'Port of San Diego, 3165 Pacific Highway, San Diego, CA 92101',
      // Five offices and events share the building's address: one entry.
      'San Diego County Clerk, 1600 Pacific Highway, San Diego, CA 92101',
      'Pacific Coast Highway, 11480 North Torrey Pines Road, La Jolla, CA 92037',
      'Pacific Coast Highway, 12600 North Torrey Pines Road, San Diego, CA 92121',
    ]);
  });

  it('city: the town first, its postal-code twin dropped, POIs named', () => {
    const places = parseTomTomSearch(TOMTOM_SEARCH_CITY, 'weed ca');
    expect(places.map((p) => p.label)).toEqual([
      'Weed, CA',
      'Weed Airport, Weed Airport Rd, Weed, CA 96094',
      'Statue of Abner Weed, City Hall, Weed, CA 96094',
      'Tumble Weed Avenue, Rosamond, CA 93560',
      'Tumble Weed Lane, Watsonville, CA',
    ]);
    expect(places[0].lat).toBeCloseTo(41.4269, 3);
    expect(places[0].lng).toBeCloseTo(-122.3843, 3);
    expect(places.every((p) => p.timezone === undefined)).toBe(true); // TomTom gives no zone
  });

  it('POI: a store, its pharmacy and its food court at one address collapse to the best-fitting name', () => {
    expect(parseTomTomSearch(TOMTOM_SEARCH_POI, 'costco redding').map((p) => p.label)).toEqual([
      'Costco Wholesale, 1300 Dana Drive, Redding, CA 96003',
      'Costco Wholesale, 4805 Bechelli Lane, Redding, CA 96002',
      'Christensen Orthopedic Supply Company /Costco.Net, 3207 Sunglow Drive, Redding, CA 96001',
    ]);
    const airport = parseTomTomSearch(TOMTOM_SEARCH_AIRPORT, 'pdx airport');
    expect(airport[0]).toEqual({ label: 'Portland International Airport, 7000 Ne Airport Way, Portland, OR 97218', lat: 45.589192, lng: -122.593408 });
    expect(airport.length).toBeLessThanOrEqual(6);
  });

  it('nothing found, or not a search response', () => {
    expect(parseTomTomSearch(TOMTOM_SEARCH_EMPTY, 'zzqqxxyy')).toEqual([]);
    expect(parseTomTomSearch({ error: 'tomtom_not_configured' }, 'x')).toEqual([]);
    expect(parseTomTomSearch(null, 'x')).toEqual([]);
    expect(parseTomTomSearch({ results: [{ type: 'POI' }, { position: { lat: 1 } }, null] }, 'x')).toEqual([]);
  });

  it('places outside the US get their country code', () => {
    const r = { results: [{ type: 'Geography', entityType: 'Municipality', address: { freeformAddress: 'Vancouver, BC', municipality: 'Vancouver', countryCode: 'CA' }, position: { lat: 49.28, lon: -123.12 } }] };
    expect(parseTomTomSearch(r, 'vancouver')[0].label).toBe('Vancouver, BC, CA');
  });

  it('builds the proxied URL with the query encoded in the path and no key', () => {
    expect(tomtomSearchUrl('1600 pacific hwy san diego')).toBe(
      '/api/tomtom/search/2/search/1600%20pacific%20hwy%20san%20diego.json?limit=10&typeahead=true&countrySet=US%2CCA%2CMX',
    );
    expect(tomtomSearchUrl('a/b?c#d')).toMatch(/^\/api\/tomtom\/search\/2\/search\/a%2Fb%3Fc%23d\.json\?/);
  });
});

describe('searchPlaces', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_TRAFFIC_ROUTING', 'tomtom');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    clearGeocodeCache();
  });

  it('uses TomTom for addresses, one request per query, cached on repeat', async () => {
    const fetchMock = vi.fn(async (_url: string) => json(TOMTOM_SEARCH_ADDRESS));
    vi.stubGlobal('fetch', fetchMock);
    const places = await searchPlaces('  1600 pacific   hwy san diego ');
    expect(places[0].label).toBe('1600 Pacific Highway, San Diego, CA 92101');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toMatch(/^\/api\/tomtom\/search\/2\/search\/1600%20pacific%20hwy%20san%20diego\.json/);
    await searchPlaces('1600 Pacific Hwy San Diego');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks nothing for very short input', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await searchPlaces('')).toEqual([]);
    expect(await searchPlaces('sa')).toEqual([]); // under 3 characters with TomTom
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('falls back to Open-Meteo when TomTom finds nothing, and asks TomTom again next time', async () => {
    const fetchMock = vi.fn(async (url: string) => (url.startsWith('/api/tomtom/') ? json(TOMTOM_SEARCH_EMPTY) : json(OPEN_METEO_WEED)));
    vi.stubGlobal('fetch', fetchMock);
    const places = await searchPlaces('Weed, CA');
    expect(places[0]).toEqual({ label: 'Weed, California, US', lat: 41.42265, lng: -122.38613, timezone: 'America/Los_Angeles' });
    expect(fetchMock.mock.calls.map((c) => c[0].split('?')[0])).toEqual([
      '/api/tomtom/search/2/search/Weed%2C%20CA.json',
      'https://geocoding-api.open-meteo.com/v1/search',
    ]);
    await searchPlaces('Weed, CA');
    expect(fetchMock.mock.calls.filter((c) => c[0].startsWith('/api/tomtom/'))).toHaveLength(2);
  });

  it('falls back when TomTom fails or the server has no key, then leaves TomTom alone for a while', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.startsWith('/api/tomtom/') ? json({ error: 'tomtom_not_configured' }, 503) : json(OPEN_METEO_WEED),
    );
    vi.stubGlobal('fetch', fetchMock);
    expect((await searchPlaces('weed'))[0].label).toBe('Weed, California, US');
    expect((await searchPlaces('weed, nm'))[0].label).toBe('Weed, New Mexico, US');
    expect(fetchMock.mock.calls.filter((c) => c[0].startsWith('/api/tomtom/'))).toHaveLength(1);

    clearGeocodeCache();
    fetchMock.mockClear();
    fetchMock.mockImplementation(async (url: string) => (url.startsWith('/api/tomtom/') ? new Response('Too Many Requests', { status: 429 }) : json(OPEN_METEO_WEED)));
    expect((await searchPlaces('weed'))[0].label).toBe('Weed, California, US');
  });

  it('without traffic routing: Open-Meteo only, from 2 characters', async () => {
    vi.stubEnv('VITE_TRAFFIC_ROUTING', '');
    const fetchMock = vi.fn(async (_url: string) => json(OPEN_METEO_WEED));
    vi.stubGlobal('fetch', fetchMock);
    expect(await searchPlaces('w')).toEqual([]);
    expect((await searchPlaces('we')).length).toBe(2);
    expect(fetchMock.mock.calls.every((c) => c[0].startsWith('https://geocoding-api.open-meteo.com/'))).toBe(true);
    // A nonsense query comes back as a body with no `results` key.
    fetchMock.mockImplementation(async () => json({ generationtime_ms: 0.1 }));
    expect(await searchPlaces('zzqq')).toEqual([]);
  });

  it('an abort rejects and does not trigger the fallback', async () => {
    const ac = new AbortController();
    const fetchMock = vi.fn((_u: string, init?: RequestInit) => new Promise<Response>((_res, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal!.reason))));
    vi.stubGlobal('fetch', fetchMock);
    const pending = searchPlaces('1600 pacific', ac.signal);
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('resolvePlaceTimezone', () => {
  const place = { label: '1600 Pacific Highway, San Diego, CA 92101', lat: 32.721947, lng: -117.17217 };
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    clearGeocodeCache();
  });

  it('leaves a place that already has a zone alone', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const p = { ...place, timezone: 'America/Denver' };
    expect(await resolvePlaceTimezone(p)).toBe(p);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('US: one NWS points lookup, cached', async () => {
    const fetchMock = vi.fn(async (_url: string) => json({ properties: { timeZone: 'America/Los_Angeles' } }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await resolvePlaceTimezone(place)).toEqual({ ...place, timezone: 'America/Los_Angeles' });
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['/api/nws/points/32.7219,-117.1722']);
    await resolvePlaceTimezone({ ...place });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('outside NWS coverage: Open-Meteo timezone=auto', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.startsWith('/api/nws/') ? json({ title: 'Data Unavailable For Requested Point' }, 404) : json({ timezone: 'America/Vancouver', hourly: {} }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const p = await resolvePlaceTimezone({ label: 'Vancouver, BC, CA', lat: 49.28, lng: -123.12 });
    expect(p.timezone).toBe('America/Vancouver');
    expect(fetchMock.mock.calls[1][0]).toBe('/api/openmeteo/v1/forecast?latitude=49.2800&longitude=-123.1200&hourly=temperature_2m&forecast_days=1&timezone=auto');
  });

  it('both lookups down: the town from the search result, nearest match only', async () => {
    vi.stubEnv('VITE_TRAFFIC_ROUTING', 'tomtom');
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/tomtom/')) return json(TOMTOM_SEARCH_CITY);
      if (url.startsWith('https://geocoding-api.open-meteo.com/')) return json(OPEN_METEO_WEED);
      if (url.startsWith('/api/openmeteo/')) return json({ error: true, reason: 'Daily API request limit exceeded. Please try again tomorrow.' }, 429);
      return new Response('Service Unavailable', { status: 503 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const [weed] = await searchPlaces('weed ca');
    expect(weed.timezone).toBeUndefined();
    // Weed, California is 5 km from the search result; Weed, New Mexico is 1,700 km away.
    expect((await resolvePlaceTimezone(weed)).timezone).toBe('America/Los_Angeles');
  });

  it('everything down: the place comes back without a zone, and the next pick tries again', async () => {
    const fetchMock = vi.fn(async (_url: string) => new Response('nope', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await resolvePlaceTimezone(place)).toBe(place);
    const calls = fetchMock.mock.calls.length;
    await resolvePlaceTimezone(place);
    expect(fetchMock.mock.calls.length).toBe(calls * 2);
  });
});
