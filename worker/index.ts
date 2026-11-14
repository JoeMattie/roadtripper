/**
 * Cloudflare Worker for trip.joemattie.com.
 *
 * Static assets (the Vite build in ./dist) are served by the platform; only /api/* reaches this
 * code (see `run_worker_first` in wrangler.jsonc). It is a small set of allow-listed GET proxies:
 *
 *   /api/tomtom/...          TomTom routing and address search. Keeps TOMTOM_API_KEY out of the browser.
 *   /api/roads/caltrans/...  Caltrans CWWP2 feeds. Keyless, but the files are large and uncompressed;
 *                            going through the edge compresses and caches them.
 *   /api/roads/odot/...      ODOT TripCheck API. Adds ODOT_API_KEY as the subscription header.
 *   /api/nws/...             National Weather Service API (forecast grid cells, zones, alerts). Keyless and
 *                            CORS-open, but a trip needs about 140 of these; the edge cache makes
 *                            them fast on slow connections and independent of the visitor's network.
 *   /api/openmeteo/...       Open-Meteo forecast API (the alternative source). Cached so repeat loads of
 *                            the same route don't spend its free request allowance again.
 *   /api/hrrr/...            The HRRR/GFS grid service on Modal. Adds HRRR_TOKEN so only this site can
 *                            spend the Modal account's compute; grids for a pinned run are immutable.
 *   /api/noaa/...            NCEP NOMADS GRIB filter (GFS subsets). Keyless but has no CORS; files for
 *                            a given model run are immutable, so they are cached hard at the edge.
 *
 * None of these is a general-purpose proxy: each allows only the paths the app uses.
 */

interface Env {
  TOMTOM_API_KEY?: string;
  ODOT_API_KEY?: string;
  HRRR_TOKEN?: string;
  /** Base URL of the HRRR grid service (modal/hrrr_service.py). Set in wrangler.jsonc `vars`. */
  HRRR_ORIGIN?: string;
  ASSETS: { fetch(request: Request): Promise<Response> };
}
interface Ctx {
  waitUntil(promise: Promise<unknown>): void;
}

interface Upstream {
  /** Request path prefix, e.g. "/api/tomtom". */
  prefix: string;
  origin: string;
  /** Overrides `origin` from configuration when it returns a value. */
  originFrom?: (env: Env) => string | undefined;
  /** Prepended to the remaining path when calling upstream. */
  basePath: string;
  /** The remaining path (after the prefix, with leading slash) must match. */
  allow: RegExp;
  /** Whether to forward the query string. */
  query: boolean;
  /** Edge cache seconds for a given remaining path. */
  cacheSeconds: (path: string) => number;
  /** Returns the secret-bearing parts, or an error code if the server is not configured. */
  auth: (env: Env) => { params?: Record<string, string>; headers?: Record<string, string> } | { error: string };
  timeoutMs: number;
  /** Fallback content type when upstream sends none (default application/json). */
  contentType?: string;
  /** Extra validation of the forwarded query; return false to reject with 400. */
  allowQuery?: (params: URLSearchParams) => boolean;
}

const UPSTREAMS: Upstream[] = [
  {
    prefix: '/api/tomtom',
    origin: 'https://api.tomtom.com',
    basePath: '',
    // Routing, plus address / place search for the trip form.
    allow: /^\/(?:routing\/1\/calculateRoute\/[^/]+\/json|search\/2\/(?:search|geocode)\/[^/]{1,200}\.json)$/,
    query: true,
    // Routes for a given departure are stable for a while; the client rounds departAt to 15 min.
    cacheSeconds: () => 900,
    auth: (env) => (env.TOMTOM_API_KEY ? { params: { key: env.TOMTOM_API_KEY } } : { error: 'tomtom_not_configured' }),
    timeoutMs: 25_000,
  },
  {
    prefix: '/api/roads/caltrans',
    origin: 'https://cwwp2.dot.ca.gov',
    basePath: '/data',
    // d7/lcs/lcsStatusD07.json and the cc / cms / rwis / cctv equivalents, districts 1 to 12.
    allow: /^\/d(?:[1-9]|1[0-2])\/(cc|lcs|cms|rwis|cctv)\/\1StatusD(?:0[1-9]|1[0-2])\.json$/,
    query: false,
    cacheSeconds: () => 120,
    auth: () => ({}),
    timeoutMs: 30_000,
  },
  {
    prefix: '/api/roads/odot',
    origin: 'https://api.odot.state.or.us',
    basePath: '/tripcheck',
    allow: /^\/(?:Incidents|Rw\/Reports|Dms\/Status|Dms\/Inventory|Cctv\/Inventory)$/,
    query: true,
    cacheSeconds: (path) => (/Inventory$|Metadata$/.test(path) ? 86_400 : 120),
    auth: (env) =>
      env.ODOT_API_KEY ? { headers: { 'Ocp-Apim-Subscription-Key': env.ODOT_API_KEY } } : { error: 'odot_not_configured' },
    timeoutMs: 25_000,
  },
  {
    prefix: '/api/nws',
    origin: 'https://api.weather.gov',
    basePath: '',
    // /points/{lat},{lng}  /gridpoints/{WFO}/{x},{y}  /zones  /alerts/active
    allow: /^\/(?:points\/-?\d{1,2}(?:\.\d{1,4})?,-?\d{1,3}(?:\.\d{1,4})?|gridpoints\/[A-Z]{3}\/\d{1,4},\d{1,4}|zones|alerts\/active)$/,
    query: true,
    cacheSeconds: (path) =>
      path.startsWith('/points/') || path === '/zones'
        ? 86_400 // which grid cell / zone a coordinate falls in does not change
        : path.startsWith('/gridpoints/')
          ? 1_800 // offices reissue the grid every few hours
          : 180, // alerts
    auth: () => ({ headers: { 'user-agent': 'roadtripper (https://trip.joemattie.com)' } }),
    timeoutMs: 20_000,
    contentType: 'application/geo+json',
    allowQuery: (params) => {
      for (const [k, v] of params) {
        if (k === 'point') {
          if (!/^-?\d{1,2}(?:\.\d{1,4})?,-?\d{1,3}(?:\.\d{1,4})?$/.test(v)) return false;
        } else if (k === 'area') {
          if (!/^[A-Z]{2}(?:,[A-Z]{2}){0,12}$/.test(v)) return false;
        } else if (k === 'status') {
          if (v !== 'actual') return false;
        } else {
          return false;
        }
      }
      return true;
    },
  },
  {
    prefix: '/api/openmeteo',
    origin: 'https://api.open-meteo.com',
    basePath: '',
    allow: /^\/v1\/forecast$/,
    query: true,
    // Models update hourly at most; the client also keys its own cache on the model run.
    cacheSeconds: () => 1_800,
    auth: () => ({}),
    timeoutMs: 20_000,
    allowQuery: (params) => {
      const list = /^-?\d{1,3}(?:\.\d{1,4})?(?:,-?\d{1,3}(?:\.\d{1,4})?){0,399}$/;
      const rules: Record<string, RegExp> = {
        latitude: list,
        longitude: list,
        hourly: /^[a-z0-9_]+(?:,[a-z0-9_]+){0,19}$/,
        timezone: /^(?:auto|GMT|UTC)$/,
        timeformat: /^unixtime$/,
        wind_speed_unit: /^kmh$/,
        forecast_days: /^(?:[1-9]|1[0-6])$/,
        start_hour: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/,
        end_hour: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/,
      };
      for (const [k, v] of params) {
        const re = rules[k];
        if (!re || !re.test(v)) return false;
      }
      return params.has('latitude') && params.has('longitude');
    },
  },
  {
    prefix: '/api/hrrr',
    // Your own deployment of modal/hrrr_service.py; see HRRR_ORIGIN in wrangler.jsonc.
    origin: '',
    originFrom: (env) => env.HRRR_ORIGIN,
    basePath: '',
    allow: /^\/(?:latest|grid)$/,
    query: true,
    // /latest changes as new runs arrive; a grid for a pinned run token never changes.
    cacheSeconds: (path) => (path === '/latest' ? 120 : 604_800),
    auth: (env) =>
      env.HRRR_TOKEN && env.HRRR_ORIGIN
        ? { headers: { 'x-roadtripper-key': env.HRRR_TOKEN } }
        : { error: 'hrrr_not_configured' },
    // A cache-miss ingest on the service can take about a minute.
    timeoutMs: 90_000,
    contentType: 'application/octet-stream',
    allowQuery: (params) => {
      const rules: Record<string, RegExp> = {
        south: /^-?\d{1,2}$/,
        north: /^-?\d{1,2}$/,
        west: /^-?\d{1,3}$/,
        east: /^-?\d{1,3}$/,
        start: /^\d{10}$/,
        end: /^\d{10}$/,
        step: /^0\.(?:05|1|125|2|25)$/,
        run: /^(?:\d{10}|0)-(?:\d{10}|0)-(?:\d{10}|0)$/, // a part is 0 when that model has no run
      };
      for (const [k, v] of params) {
        const re = rules[k];
        if (!re || !re.test(v)) return false;
      }
      return true;
    },
  },
  {
    prefix: '/api/noaa',
    origin: 'https://nomads.ncep.noaa.gov',
    basePath: '/cgi-bin',
    // The GFS 0.25 degree GRIB filter scripts only.
    allow: /^\/filter_gfs_0p25(?:_1hr)?\.pl$/,
    query: true,
    // A run/forecast-hour/subregion file never changes once published.
    cacheSeconds: () => 21_600,
    auth: () => ({}),
    timeoutMs: 30_000,
    contentType: 'application/octet-stream',
    // Only GFS atmos files, variable/level switches, and subregion bounds may be requested.
    allowQuery: (params) => {
      for (const [k, v] of params) {
        if (k === 'dir') {
          if (!/^\/gfs\.\d{8}\/(?:00|06|12|18)\/atmos$/.test(v)) return false;
        } else if (k === 'file') {
          if (!/^gfs\.t(?:00|06|12|18)z\.pgrb2\.0p25\.(?:f\d{3}|anl)$/.test(v)) return false;
        } else if (/^(?:var|lev)_[A-Za-z0-9_]+$/.test(k)) {
          if (v !== 'on') return false;
        } else if (k === 'subregion') {
          if (v !== '') return false;
        } else if (k === 'toplat' || k === 'bottomlat' || k === 'leftlon' || k === 'rightlon') {
          if (!/^-?\d{1,3}(?:\.\d{1,3})?$/.test(v)) return false;
        } else {
          return false;
        }
      }
      return params.has('dir') && params.has('file');
    },
  },
];

/** Query params a client may never set, because the proxy owns them. */
const RESERVED_PARAMS = ['key', 'subscription-key'];

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

async function proxy(up: Upstream, request: Request, env: Env, ctx: Ctx, url: URL): Promise<Response> {
  if (request.method !== 'GET') return json(405, { error: 'method_not_allowed' }, { allow: 'GET' });

  // Browsers send Sec-Fetch-Site on same-origin fetches. This is a deterrent against other sites
  // spending the quota, not real authentication: a script can forge it.
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return json(403, { error: 'cross_site_forbidden' });

  const path = url.pathname.slice(up.prefix.length);
  if (!up.allow.test(path)) return json(404, { error: 'not_found' });

  const auth = up.auth(env);
  if ('error' in auth) return json(503, { error: auth.error });
  const origin = (up.originFrom?.(env) ?? up.origin).replace(/\/+$/, '');

  const params = new URLSearchParams(up.query ? url.search : '');
  for (const p of RESERVED_PARAMS) params.delete(p); // never honour client-supplied credentials
  if (up.allowQuery && !up.allowQuery(params)) return json(400, { error: 'query_not_allowed' });
  params.sort();
  const qs = params.toString();
  const keyless = `${origin}${up.basePath}${path}${qs ? `?${qs}` : ''}`;

  const cache = (globalThis as unknown as { caches: { default: Cache } }).caches.default;
  const cacheKey = new Request(keyless, { method: 'GET' });
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  for (const [k, v] of Object.entries(auth.params ?? {})) params.set(k, v);
  const full = params.toString();
  let upstream: Response;
  try {
    upstream = await fetch(`${origin}${up.basePath}${path}${full ? `?${full}` : ''}`, {
      headers: { accept: up.contentType ?? 'application/json', ...(auth.headers ?? {}) },
      signal: AbortSignal.timeout(up.timeoutMs),
    });
  } catch {
    return json(502, { error: 'upstream_unreachable' });
  }

  const ttl = up.cacheSeconds(path);
  const res = new Response(upstream.body, {
    status: upstream.status,
    headers: {
      'content-type': upstream.headers.get('content-type') ?? up.contentType ?? 'application/json',
      'cache-control': upstream.ok ? `public, max-age=${ttl}` : 'no-store',
    },
  });
  if (upstream.ok) ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}

export default {
  async fetch(request: Request, env: Env, ctx: Ctx): Promise<Response> {
    const url = new URL(request.url);
    for (const up of UPSTREAMS) {
      if (url.pathname.startsWith(`${up.prefix}/`)) return proxy(up, request, env, ctx, url);
    }
    if (url.pathname.startsWith('/api/')) return json(404, { error: 'not_found' });
    return env.ASSETS.fetch(request);
  },
};
