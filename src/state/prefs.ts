import { useCallback, useState } from 'react';

/**
 * Preferences that survive a reload, kept in localStorage under one prefix.
 * Every read and write is guarded: storage can be unavailable (private mode, blocked site data)
 * or hold something from an older version, and the app must still start with defaults.
 */
const PREFIX = 'roadtripper.pref.';

export function readPref<T>(key: string, fallback: T, valid?: (v: unknown) => v is T): T {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (raw == null) return fallback;
    const v: unknown = JSON.parse(raw);
    if (valid ? valid(v) : typeof v === typeof fallback) return v as T;
  } catch {
    /* fall through */
  }
  return fallback;
}

export function writePref(key: string, value: unknown): void {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    /* storage full or blocked: the preference just won't persist */
  }
}

/** useState that starts from, and writes through to, a stored preference. */
export function usePref<T>(key: string, fallback: T, valid?: (v: unknown) => v is T): [T, (next: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => readPref(key, fallback, valid));
  const set = useCallback(
    (next: T | ((prev: T) => T)) => {
      setValue((prev) => {
        const v = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        writePref(key, v);
        return v;
      });
    },
    [key],
  );
  return [value, set];
}
