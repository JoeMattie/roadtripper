/**
 * Place search for the trip form.
 *
 * - With traffic routing enabled (VITE_TRAFFIC_ROUTING === 'tomtom'): TomTom fuzzy search through the
 *   same-origin proxy /api/tomtom (the key stays server-side). It understands street addresses,
 *   cities and points of interest. One request per call. Typed text is sent to TomTom.
 * - Otherwise, or when TomTom fails or finds nothing: the keyless Open-Meteo geocoding API (GeoNames
 *   data), which only knows place names but returns IANA time zones.
 *
 * TomTom results carry no time zone. Call resolvePlaceTimezone() on the place the user PICKS (not
 * on every suggestion) before using it as a trip origin.
 */
import type { Place } from '../types';

const OPEN_METEO_GEOCODE_URL = 'https://geocoding-api.open-meteo.com/v1/search';
const TOMTOM_SEARCH_BASE = '/api/tomtom/search/2/search';
export const GEOCODE_ATTRIBUTION = 'Place search: TomTom Search API when traffic routing is enabled; otherwise Open-Meteo Geocoding API (GeoNames).';

const MAX_RESULTS = 6;
/** TomTom is asked for a few more than we show, because near-duplicates are folded together. */
const TOMTOM_LIMIT = 10;
/** The app plans North American road trips; without this, short queries match places worldwide. */
const TOMTOM_COUNTRY_SET = 'US,CA,MX';
const TOMTOM_MIN_CHARS = 3;
const TOMTOM_BACKOFF_MS = 2 * 60_000;

const cache = new Map<string, Place[]>();
/** Town and state of TomTom results, kept aside as a last-resort hint for the time zone lookup. */
const localityOf = new Map<string, { name: string; state: string | null }>();
const placeKey = (p: { lat: number; lng: number }): string => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;

let tomtomOffUntilMs = 0;

function tomtomEnabled(): boolean {
  return import.meta.env.VITE_TRAFFIC_ROUTING === 'tomtom' && Date.now() >= tomtomOffUntilMs;
}

function isAbort(err: unknown, signal?: AbortSignal): boolean {
  return !!signal?.aborted || (err instanceof DOMException && err.name === 'AbortError');
}

/* ----------------------------------------------------------------- TomTom */

interface TomTomResult {
  type?: string; // "Point Address" | "Address Range" | "Street" | "Cross Street" | "Geography" | "POI"
  entityType?: string; // for Geography: "Municipality" | "PostalCodeArea" | "CountrySubdivision" | ...
  poi?: { name?: string };
  address?: {
    freeformAddress?: string;
    municipality?: string;
    countrySubdivision?: string;
    countrySubdivisionName?: string;
    countryCode?: string;
  };
  position?: { lat?: number; lon?: number };
}

export function tomtomSearchUrl(query: string): string {
  const params = new URLSearchParams({ limit: String(TOMTOM_LIMIT), typeahead: 'true', countrySet: TOMTOM_COUNTRY_SET });
  return `${TOMTOM_SEARCH_BASE}/${encodeURIComponent(query)}.json?${params}`;
}

const DEPARTMENT = new Set(['pharmacy', 'optical', 'food', 'court', 'gas', 'gasoline', 'fuel', 'tire', 'tires', 'photo', 'bakery', 'atm', 'hearing', 'parking', 'deli', 'cafe']);
const words = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/**
 * Map a TomTom fuzzy-search response to places:
 *  - label: the free-form address; a POI gets its name in front ("Costco Wholesale, 1300 Dana Drive, ...");
 *    places outside the US get their country code appended;
 *  - several POIs at one address (a store, its pharmacy, its food court) collapse to the one whose
 *    name fits the query best; a postal-code area is dropped when its town is already listed.
 */
export function parseTomTomSearch(json: unknown, query: string): Place[] {
  const results = (json as { results?: TomTomResult[] } | null)?.results;
  if (!Array.isArray(results)) return [];
  const qWords = new Set(words(query));

  interface Cand {
    place: Place;
    addressKey: string;
    isPoi: boolean;
    fit: number;
    name: string;
    town: string;
    state: string | null;
    entity: string;
  }
  const cands: Cand[] = [];
  for (const r of results) {
    const lat = r?.position?.lat;
    const lng = r?.position?.lon;
    const address = r?.address?.freeformAddress?.trim();
    if (typeof lat !== 'number' || typeof lng !== 'number' || !address) continue;
    const name = r.type === 'POI' ? (r.poi?.name?.trim() ?? '') : '';
    const country = r.address?.countryCode && r.address.countryCode !== 'US' ? `, ${r.address.countryCode}` : '';
    const base = `${address}${country}`;
    const label = name && !`${address.toLowerCase()},`.startsWith(`${name.toLowerCase()},`) ? `${name}, ${base}` : base;
    const nameWords = words(name);
    cands.push({
      place: { label, lat, lng },
      addressKey: address.toLowerCase(),
      isPoi: r.type === 'POI',
      // Share of the POI name that the user actually typed: "Costco Wholesale" beats "Costco Food Court".
      // A department inside a store (pharmacy, food court, ...) loses a tie to the store itself.
      fit:
        (nameWords.length ? nameWords.filter((w) => qWords.has(w)).length / nameWords.length : 0) -
        (nameWords.some((w) => DEPARTMENT.has(w) && !qWords.has(w)) ? 0.25 : 0),
      name,
      town: r.address?.municipality?.split(',')[0]?.trim() ?? '',
      state: r.address?.countrySubdivisionName ?? r.address?.countrySubdivision ?? null,
      entity: r.type === 'Geography' ? (r.entityType ?? '') : '',
    });
  }

  const towns = new Set(cands.filter((c) => c.entity === 'Municipality').map((c) => `${c.town}|${c.state}`));
  const kept: Cand[] = [];
  for (const c of cands) {
    if (c.entity === 'PostalCodeArea' && towns.has(`${c.town}|${c.state}`)) continue;
    const dup = kept.findIndex(
      (k) =>
        k.place.label === c.place.label ||
        (k.isPoi && c.isPoi && k.addressKey === c.addressKey) ||
        (Math.abs(k.place.lat - c.place.lat) < 0.0003 && Math.abs(k.place.lng - c.place.lng) < 0.0003 && k.isPoi === c.isPoi),
    );
    if (dup < 0) kept.push(c);
    else if (c.isPoi && kept[dup].isPoi && c.fit > kept[dup].fit) kept[dup] = c; // same spot, better-fitting name; keeps the rank
  }

  const out = kept.slice(0, MAX_RESULTS);
  for (const c of out) if (c.town) localityOf.set(placeKey(c.place), { name: c.town, state: c.state });
  return out.map((c) => c.place);
}

class NotConfigured extends Error {}

async function searchTomTom(query: string, signal?: AbortSignal): Promise<Place[]> {
  const res = await fetch(tomtomSearchUrl(query), { signal });
  if (res.status === 503) {
    let code: unknown;
    try {
      code = ((await res.json()) as { error?: unknown }).error;
    } catch {
      /* not JSON */
    }
    if (code === 'tomtom_not_configured') throw new NotConfigured();
  }
  if (!res.ok) throw new Error(`TomTom search failed (HTTP ${res.status})`);
  return parseTomTomSearch(await res.json(), query);
}

/* ------------------------------------------------------------- Open-Meteo */

interface GeoResult {
  name?: string;
  latitude?: number;
  longitude?: number;
  timezone?: string;
  country_code?: string;
  country?: string;
  admin1?: string;
}

/** "Weed, California, US". Skips the region when it just repeats the name. */
function labelFor(r: GeoResult): string {
  const parts = [r.name];
  if (r.admin1 && r.admin1 !== r.name) parts.push(r.admin1);
  parts.push(r.country_code || r.country);
  return parts.filter(Boolean).join(', ');
}

async function openMeteoResults(name: string, count: number, signal?: AbortSignal): Promise<GeoResult[]> {
  const url = `${OPEN_METEO_GEOCODE_URL}?name=${encodeURIComponent(name)}&count=${count}&language=en&format=json`;
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Place search failed (HTTP ${res.status})`);
  const json = (await res.json()) as { results?: GeoResult[] };
  // No matches comes back as a body with no `results` key at all.
  return (json.results ?? []).filter((r) => typeof r.latitude === 'number' && typeof r.longitude === 'number' && r.name);
}

async function searchOpenMeteo(q: string, signal?: AbortSignal): Promise<Place[]> {
  // The API matches on the place name only, so "Weed, CA" must be sent as "Weed"; the rest of the
  // query is used to rank results whose region/country matches.
  const [name, ...rest] = q.split(',').map((s) => s.trim()).filter(Boolean);
  if (!name || name.length < 2) return [];
  const hints = rest.map((s) => s.toLowerCase());

  let results = await openMeteoResults(name, hints.length ? 20 : MAX_RESULTS, signal);
  if (hints.length) {
    const score = (r: GeoResult): number => {
      const fields = [r.admin1, r.country, r.country_code].map((f) => (f ?? '').toLowerCase());
      const abbrev = r.country_code === 'US' && r.admin1 ? US_STATE_ABBREV[r.admin1] : undefined;
      return hints.filter((h) => fields.some((f) => f === h || (h.length > 2 && f.startsWith(h))) || abbrev === h).length;
    };
    // Stable sort: keeps the API's relevance order within equal scores.
    results = results
      .map((r, i) => ({ r, i, s: score(r) }))
      .sort((a, b) => b.s - a.s || a.i - b.i)
      .map((x) => x.r);
  }
  return results.slice(0, MAX_RESULTS).map((r) => ({
    label: labelFor(r),
    lat: r.latitude!,
    lng: r.longitude!,
    ...(r.timezone ? { timezone: r.timezone } : {}),
  }));
}

/* ------------------------------------------------------------------ public */

/**
 * Suggestions for what the user has typed so far. Returns [] for input that is too short (under 3
 * characters with TomTom, under 2 without). Rejects only on abort or when the last-resort
 * Open-Meteo search itself fails.
 */
export async function searchPlaces(query: string, signal?: AbortSignal): Promise<Place[]> {
  const q = query.trim().replace(/\s+/g, ' ');
  const useTomTom = tomtomEnabled();
  if (q.length < (useTomTom ? TOMTOM_MIN_CHARS : 2)) return [];
  const cacheKey = `${useTomTom ? 't' : 'o'}|${q.toLowerCase()}`;
  const hit = cache.get(cacheKey);
  if (hit) return hit;

  if (useTomTom) {
    try {
      const places = await searchTomTom(q, signal);
      if (places.length > 0) {
        cache.set(cacheKey, places);
        return places;
      }
      // Nothing from TomTom: let the place-name search have a go, so city queries never regress.
    } catch (err) {
      if (isAbort(err, signal)) throw err;
      // No key on the server will not fix itself; other failures get a short pause.
      tomtomOffUntilMs = Date.now() + (err instanceof NotConfigured ? 30 * 60_000 : TOMTOM_BACKOFF_MS);
    }
  }

  const places = await searchOpenMeteo(q, signal);
  // Only remember a fallback answer under the fallback's own key, so TomTom is asked again next time.
  if (!useTomTom) cache.set(cacheKey, places);
  return places;
}

const zoneCache = new Map<string, string | null>();

async function jsonOrNull(url: string, signal?: AbortSignal, headers?: Record<string, string>): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(url, { signal, headers });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  } catch (err) {
    if (isAbort(err, signal)) throw err;
    return null;
  }
}

const isZone = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z_]+\/[A-Za-z0-9_+\-/]+$/.test(v);

/**
 * Fill in `timezone` for a place the user picked (departure is entered in the origin's wall time).
 * Returns the same place untouched if it already has one. Tries, in order:
 *  1. NWS `/api/nws/points/{lat},{lng}` (`properties.timeZone`): US only, free, no quota to speak of;
 *  2. Open-Meteo forecast with `timezone=auto` via `/api/openmeteo` (works worldwide, shares the
 *     forecast quota);
 *  3. Open-Meteo geocoding of the result's town name, taking the nearest match within 150 km.
 * If all fail the place is returned without a zone and the app's default applies. Cached per place.
 * Rejects only on abort.
 */
export async function resolvePlaceTimezone(place: Place, signal?: AbortSignal): Promise<Place> {
  if (place.timezone) return place;
  const key = placeKey(place);
  if (!zoneCache.has(key)) {
    let zone: string | null = null;

    const nws = await jsonOrNull(`/api/nws/points/${place.lat.toFixed(4)},${place.lng.toFixed(4)}`, signal, {
      Accept: 'application/geo+json',
    });
    const fromNws = (nws?.properties as Record<string, unknown> | undefined)?.timeZone;
    if (isZone(fromNws)) zone = fromNws;

    if (!zone) {
      const om = await jsonOrNull(
        `/api/openmeteo/v1/forecast?latitude=${place.lat.toFixed(4)}&longitude=${place.lng.toFixed(4)}&hourly=temperature_2m&forecast_days=1&timezone=auto`,
        signal,
      );
      if (isZone(om?.timezone)) zone = om.timezone;
    }

    const town = localityOf.get(key);
    if (!zone && town) {
      try {
        const cosLat = Math.cos((place.lat * Math.PI) / 180);
        let bestKm = 150;
        for (const r of await openMeteoResults(town.name, 10, signal)) {
          const km = Math.hypot((r.latitude! - place.lat) * 111, (r.longitude! - place.lng) * 111 * cosLat);
          if (km < bestKm && isZone(r.timezone)) {
            bestKm = km;
            zone = r.timezone;
          }
        }
      } catch (err) {
        if (isAbort(err, signal)) throw err;
      }
    }
    // A failed lookup is not remembered, so the next pick tries again.
    if (!zone) return place;
    zoneCache.set(key, zone);
  }
  const zone = zoneCache.get(key);
  return zone ? { ...place, timezone: zone } : place;
}

/** Test hook. */
export function clearGeocodeCache(): void {
  cache.clear();
  zoneCache.clear();
  localityOf.clear();
  tomtomOffUntilMs = 0;
}

const US_STATE_ABBREV: Record<string, string> = {
  Alabama: 'al', Alaska: 'ak', Arizona: 'az', Arkansas: 'ar', California: 'ca', Colorado: 'co',
  Connecticut: 'ct', Delaware: 'de', Florida: 'fl', Georgia: 'ga', Hawaii: 'hi', Idaho: 'id',
  Illinois: 'il', Indiana: 'in', Iowa: 'ia', Kansas: 'ks', Kentucky: 'ky', Louisiana: 'la',
  Maine: 'me', Maryland: 'md', Massachusetts: 'ma', Michigan: 'mi', Minnesota: 'mn',
  Mississippi: 'ms', Missouri: 'mo', Montana: 'mt', Nebraska: 'ne', Nevada: 'nv',
  'New Hampshire': 'nh', 'New Jersey': 'nj', 'New Mexico': 'nm', 'New York': 'ny',
  'North Carolina': 'nc', 'North Dakota': 'nd', Ohio: 'oh', Oklahoma: 'ok', Oregon: 'or',
  Pennsylvania: 'pa', 'Rhode Island': 'ri', 'South Carolina': 'sc', 'South Dakota': 'sd',
  Tennessee: 'tn', Texas: 'tx', Utah: 'ut', Vermont: 'vt', Virginia: 'va', Washington: 'wa',
  'West Virginia': 'wv', Wisconsin: 'wi', Wyoming: 'wy', 'District of Columbia': 'dc',
};
