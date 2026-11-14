/** "Use my location" for the trip's starting point: device position -> Place, with a best-effort place name. */
import type { Place } from '../types';

export type LocateFailure = 'denied' | 'unavailable' | 'timeout' | 'unsupported';

export class LocateError extends Error {
  reason: LocateFailure;
  constructor(reason: LocateFailure) {
    super(reason);
    this.name = 'LocateError';
    this.reason = reason;
  }
}

/** Geolocation needs a secure context (https or localhost); without one the control is hidden. */
export function canLocate(): boolean {
  return typeof navigator !== 'undefined' && 'geolocation' in navigator && typeof window !== 'undefined' && window.isSecureContext;
}

const REVERSE_TIMEOUT_MS = 5000;

/**
 * Name the spot through the NWS points lookup (US only). Returns null on any failure, timeout, or a
 * location outside the US: the caller then labels the place by its coordinates.
 */
async function reverseLookup(lat: number, lng: number): Promise<{ near: string; timezone: string | null } | null> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), REVERSE_TIMEOUT_MS);
  try {
    const res = await fetch(`/api/nws/points/${lat.toFixed(4)},${lng.toFixed(4)}`, { signal: ctl.signal });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      properties?: { timeZone?: unknown; relativeLocation?: { properties?: { city?: unknown; state?: unknown } } };
    };
    const rel = body.properties?.relativeLocation?.properties;
    const city = typeof rel?.city === 'string' ? rel.city.trim() : '';
    const state = typeof rel?.state === 'string' ? rel.state.trim() : '';
    if (!city) return null;
    const tz = body.properties?.timeZone;
    return { near: state ? `${city}, ${state}` : city, timezone: typeof tz === 'string' && tz ? tz : null };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ask the device where it is. Call this directly from a tap/click handler: `getCurrentPosition` runs
 * synchronously inside, which is what lets iOS Safari show its permission prompt.
 * Rejects with a LocateError; resolves with a Place whose label is "Current location (near City, ST)"
 * or, when the name lookup fails, "Current location (41.4226, -122.3861)".
 */
export function currentLocationPlace(): Promise<Place> {
  return new Promise<GeolocationPosition>((resolve, reject) => {
    if (!canLocate()) {
      reject(new LocateError('unsupported'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      resolve,
      (err) =>
        reject(
          new LocateError(
            err.code === err.PERMISSION_DENIED ? 'denied' : err.code === err.TIMEOUT ? 'timeout' : 'unavailable',
          ),
        ),
      { enableHighAccuracy: false, timeout: 15_000, maximumAge: 120_000 },
    );
  }).then(async (pos) => {
    const lat = Math.round(pos.coords.latitude * 1e5) / 1e5;
    const lng = Math.round(pos.coords.longitude * 1e5) / 1e5;
    // The device is at this spot, so its own zone is right; the NWS answer is preferred when we get one.
    let timezone: string | undefined;
    try {
      timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
    } catch {
      timezone = undefined;
    }
    const named = await reverseLookup(lat, lng);
    return {
      label: named ? `Current location (near ${named.near})` : `Current location (${lat.toFixed(4)}, ${lng.toFixed(4)})`,
      lat,
      lng,
      timezone: named?.timezone ?? timezone,
    };
  });
}

/** Plain-words message for each failure. */
export const LOCATE_MESSAGE: Record<LocateFailure, string> = {
  denied: 'Location permission was denied. Allow location for this site in your browser settings, or type a place.',
  unavailable: "Your device couldn't work out where it is. Try again in a moment, or type a place.",
  timeout: 'Finding your location took too long. Try again, or type a place.',
  unsupported: 'This browser cannot share your location here. Type a place instead.',
};
