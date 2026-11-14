import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

// The TomTom key is server-side only. It has no VITE_ prefix, so Vite never inlines it into the
// bundle. In dev this proxy plays the role of worker/index.ts: /api/tomtom/* -> api.tomtom.com + key.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '') // '' = also read non-VITE_ vars (kept out of the client)
  const tomtomKey = env.TOMTOM_API_KEY || ''
  const odotKey = env.ODOT_API_KEY || ''
  const hrrrToken = env.HRRR_TOKEN || ''
  const hrrrOrigin = (env.HRRR_ORIGIN || '').replace(/\/+$/, '')
  // Traffic routing is on when explicitly requested, or automatically in dev when a key is present.
  const traffic = env.VITE_TRAFFIC_ROUTING || (tomtomKey ? 'tomtom' : '')

  return {
    plugins: [react()],
    define: {
      'import.meta.env.VITE_TRAFFIC_ROUTING': JSON.stringify(traffic),
    },
    server: {
      proxy: {
        '/api/tomtom': {
          target: 'https://api.tomtom.com',
          changeOrigin: true,
          rewrite: (path) => {
            const url = new URL(path.replace(/^\/api\/tomtom/, ''), 'https://api.tomtom.com')
            url.searchParams.delete('key')
            if (tomtomKey) url.searchParams.set('key', tomtomKey)
            return url.pathname + url.search
          },
          bypass: (_req, res) => {
            if (tomtomKey || !res) return undefined
            res.statusCode = 503
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify({ error: 'tomtom_not_configured' }))
            return false
          },
        },
        // Caltrans CWWP2 feeds: keyless; proxied to mirror production (edge compression + cache).
        '/api/roads/caltrans': {
          target: 'https://cwwp2.dot.ca.gov',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api\/roads\/caltrans/, '/data'),
        },
        // Open-Meteo forecast API. Mirrors the Worker's cached /api/openmeteo.
        '/api/openmeteo': {
          target: 'https://api.open-meteo.com',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api\/openmeteo/, ''),
        },
        // HRRR/GFS grid service on Modal: needs the shared HRRR_TOKEN header.
        '/api/hrrr': {
          target: hrrrOrigin || 'http://127.0.0.1:9',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api\/hrrr/, ''),
          headers: hrrrToken ? { 'x-roadtripper-key': hrrrToken } : {},
          proxyTimeout: 90_000,
          timeout: 90_000,
          bypass: (_req, res) => {
            if ((hrrrToken && hrrrOrigin) || !res) return undefined
            res.statusCode = 503
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify({ error: 'hrrr_not_configured' }))
            return false
          },
        },
        // National Weather Service API. Mirrors the Worker's cached /api/nws.
        '/api/nws': {
          target: 'https://api.weather.gov',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api\/nws/, ''),
          headers: { 'user-agent': 'roadtripper (local development)' },
        },
        // NCEP NOMADS GRIB filter (GFS subsets): keyless, no CORS. Mirrors the Worker's /api/noaa.
        '/api/noaa': {
          target: 'https://nomads.ncep.noaa.gov',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api\/noaa/, '/cgi-bin'),
        },
        // ODOT TripCheck API: needs a free subscription key (ODOT_API_KEY), added here as a header.
        '/api/roads/odot': {
          target: 'https://api.odot.state.or.us',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api\/roads\/odot/, '/tripcheck'),
          headers: odotKey ? { 'Ocp-Apim-Subscription-Key': odotKey } : {},
          bypass: (_req, res) => {
            if (odotKey || !res) return undefined
            res.statusCode = 503
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify({ error: 'odot_not_configured' }))
            return false
          },
        },
      },
    },
  }
})
