/**
 * Towns along the route, for ending a driving day somewhere with a place to stay.
 *
 * Source: GeoNames' places with 500 or more people (CC BY 4.0), US only, shipped with the app as
 * /data/us-towns.json (see scripts/build-towns.mjs). About 280 KB gzipped, fetched once, and only for
 * trips with driving days. A file of our own rather than a live API: the public Overpass servers were
 * down or slow too often to plan nights on.
 */
import type { LngLat, RouteResult, RouteTown } from '../types';
import { routeGeometryKey, sampleRoute } from './elevation';
import { haversineM } from './timeline';

export const TOWNS_SOURCE = 'GeoNames places of 500+ people (CC BY 4.0)';
export const TOWNS_URL = '/data/us-towns.json';
/** Towns farther than this from the route line are left out. */
export const TOWN_RADIUS_M = 6000;
/** Spacing of the route points towns are matched to. */
const MATCH_SPACING_M = 500;

type Row = [name: string, lat: number, lng: number, population: number];

let places: Promise<Row[]> | null = null;
const cache = new Map<string, RouteTown[]>();

function loadPlaces(signal?: AbortSignal): Promise<Row[]> {
  if (!places) {
    places = fetch(TOWNS_URL, { signal })
      .then((r) => {
        if (!r.ok) throw new Error(`town list answered ${r.status}`);
        return r.json() as Promise<Row[]>;
      })
      .catch((e) => {
        places = null; // let a later trip try again
        throw e;
      });
  }
  return places;
}

/** Match places to the route: nearest route point, distance along it, distance off it. Pure. */
export function matchTowns(
  rows: { name: string; population: number; lat: number; lng: number }[],
  route: { distM: number[]; coords: LngLat[] },
  radiusM: number = TOWN_RADIUS_M,
): RouteTown[] {
  if (route.coords.length === 0) return [];
  // Bounding box of the route, padded by the radius, to skip most of the country quickly.
  let s = Infinity;
  let n = -Infinity;
  let w = Infinity;
  let e = -Infinity;
  for (const [lng, lat] of route.coords) {
    s = Math.min(s, lat);
    n = Math.max(n, lat);
    w = Math.min(w, lng);
    e = Math.max(e, lng);
  }
  const padLat = radiusM / 111_000;
  const padLng = padLat / Math.max(0.2, Math.cos(((s + n) / 2) * (Math.PI / 180)));
  const out: RouteTown[] = [];
  for (const p of rows) {
    if (p.lat < s - padLat || p.lat > n + padLat || p.lng < w - padLng || p.lng > e + padLng) continue;
    let best = -1;
    let bestD = Infinity;
    for (let i = 0; i < route.coords.length; i++) {
      const c = route.coords[i];
      if (Math.abs(c[1] - p.lat) > padLat || Math.abs(c[0] - p.lng) > padLng) continue;
      const d = haversineM(c, [p.lng, p.lat]);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    if (best >= 0 && bestD <= radiusM) out.push({ ...p, distM: route.distM[best], offRouteM: Math.round(bestD) });
  }
  return out.sort((a, b) => a.distM - b.distM);
}

/** Towns within 6 km of the route, ordered by distance along it. Cached per road. */
export async function fetchTownsAlongRoute(route: RouteResult, signal?: AbortSignal): Promise<RouteTown[]> {
  const key = routeGeometryKey(route);
  const hit = cache.get(key);
  if (hit) return hit;
  let rows: Row[];
  try {
    rows = await loadPlaces(signal);
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new Error(`The town list did not load (${e instanceof Error ? e.message : String(e)}).`);
  }
  const towns = matchTowns(
    rows.map(([name, lat, lng, population]) => ({ name, lat, lng, population })),
    sampleRoute(route, MATCH_SPACING_M),
  );
  cache.set(key, towns);
  return towns;
}
