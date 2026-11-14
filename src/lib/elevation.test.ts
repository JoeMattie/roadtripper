import { describe, expect, it } from 'vitest';
import type { LngLat, RouteResult } from '../types';
import { decodeTerrariumPng, detectGradeSegments, routeGeometryKey, sampleRoute, smoothElevation } from './elevation';

/** Profile from [lengthKm, gradePct] pieces, sampled every 500 m, starting at 300 m elevation. */
function profile(pieces: [number, number][], noise = 0) {
  const distM: number[] = [0];
  const elevM: number[] = [300];
  let seed = 7;
  const rnd = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647 - 0.5;
  };
  for (const [km, pct] of pieces) {
    for (let i = 0; i < km * 2; i++) {
      distM.push(distM[distM.length - 1] + 500);
      elevM.push(elevM[elevM.length - 1] + 500 * (pct / 100));
    }
  }
  const noisy = elevM.map((e) => e + rnd() * 2 * noise);
  const coords: LngLat[] = distM.map((d) => [-122, 35 + d / 111_200]);
  return { distM, elevM: noisy, coords };
}

describe('detectGradeSegments', () => {
  it('finds a sustained climb and descent and reports them in the direction of travel', () => {
    const p = profile([
      [20, 0],
      [8, 6],
      [3, 0],
      [10, -5.5],
      [20, 0],
    ]);
    const segs = detectGradeSegments(p.distM, p.elevM, p.coords);
    expect(segs.map((s) => s.kind)).toEqual(['climb', 'descent']);
    const [up, down] = segs;
    expect(up.startDistM).toBeGreaterThanOrEqual(19_000);
    expect(up.startDistM).toBeLessThanOrEqual(21_500);
    expect(up.endDistM).toBeGreaterThanOrEqual(26_500);
    expect(up.endDistM).toBeLessThanOrEqual(29_000);
    expect(up.avgGradePct).toBeGreaterThan(5);
    expect(up.avgGradePct).toBeLessThanOrEqual(6.05);
    expect(up.maxGradePct).toBeCloseTo(6, 0);
    expect(up.elevChangeM).toBeGreaterThan(350);
    expect(down.avgGradePct).toBeLessThan(-4.5);
    expect(down.elevChangeM).toBeLessThan(-400);
    expect(down.peakElevM).toBeGreaterThan(700);
    expect(down.lat).toBeGreaterThan(35.28); // midpoint position comes from coords
    expect(down.lat).toBeLessThan(35.36);
  });

  it('ignores rolling terrain, gentle long climbs, short pitches and DEM noise', () => {
    const rolling: [number, number][] = [];
    for (let i = 0; i < 20; i++) rolling.push([1.5, i % 2 ? -3.5 : 3.5]);
    expect(detectGradeSegments(...Object.values(profile(rolling)) as [number[], number[], LngLat[]])).toEqual([]);
    const gentle = profile([[10, 0], [40, 3], [10, 0]]);
    expect(detectGradeSegments(gentle.distM, gentle.elevM, gentle.coords)).toEqual([]);
    const pitch = profile([[10, 0], [1, 8], [10, 0]]);
    expect(detectGradeSegments(pitch.distM, pitch.elevM, pitch.coords)).toEqual([]);
    const flatNoisy = profile([[80, 0]], 25); // +/- 25 m scatter, like a canyon wall beside the road
    expect(detectGradeSegments(flatNoisy.distM, flatNoisy.elevM, flatNoisy.coords)).toEqual([]);
  });

  it('still finds a real grade through noise, and merges across a short easing', () => {
    const p = profile([[15, 0], [4, 6], [1, 2.5], [4, 6], [15, 0]], 8);
    const segs = detectGradeSegments(p.distM, p.elevM, p.coords);
    expect(segs).toHaveLength(1);
    expect(segs[0].kind).toBe('climb');
    expect(segs[0].endDistM - segs[0].startDistM).toBeGreaterThan(7000);
  });

  it('does not merge a climb with a descent, and handles degenerate input', () => {
    const p = profile([[10, 0], [5, 6], [5, -6], [10, 0]]);
    expect(detectGradeSegments(p.distM, p.elevM, p.coords).map((s) => s.kind)).toEqual(['climb', 'descent']);
    expect(detectGradeSegments([], [], [])).toEqual([]);
    expect(detectGradeSegments([0, 500], [0, 50], [[0, 0], [0, 0]])).toEqual([]);
  });

  it('smooths with a centred moving average', () => {
    expect(smoothElevation([0, 0, 30, 0, 0], 500, 1000)).toEqual([0, 10, 10, 10, 0]);
    expect(smoothElevation([5, 7], 500, 0)).toEqual([5, 7]);
  });
});

function route(legs: { coords: LngLat[]; cum: number[] }[]): RouteResult {
  const l = legs.map(({ coords, cum }) => ({
    coords,
    cumDistM: cum,
    cumTimeS: cum.map((d) => d / 25),
    distanceM: cum[cum.length - 1],
    durationS: cum[cum.length - 1] / 25,
  }));
  return { legs: l, distanceM: l.reduce((s, x) => s + x.distanceM, 0) } as unknown as RouteResult;
}

describe('sampleRoute', () => {
  it('samples at regular spacing across legs and always includes the end', () => {
    const r = route([
      { coords: [[0, 0], [0, 0.01], [0, 0.02]], cum: [0, 1100, 2200] },
      { coords: [[0, 0.02], [0.01, 0.02]], cum: [0, 1150] },
    ]);
    const s = sampleRoute(r, 500);
    expect(s.distM).toEqual([0, 500, 1000, 1500, 2000, 2500, 3000, 3350]);
    expect(s.coords[0]).toEqual([0, 0]);
    expect(s.coords[1][1]).toBeCloseTo((500 / 1100) * 0.01, 9);
    expect(s.coords[5][0]).toBeCloseTo((300 / 1150) * 0.01, 9); // 2500 m is 300 m into leg 2
    expect(s.coords[5][1]).toBeCloseTo(0.02, 9);
    expect(s.coords[7]).toEqual([0.01, 0.02]);
    expect(sampleRoute(route([{ coords: [], cum: [0] }]), 500).distM).toEqual([]);
  });

  it('keys the cache on geometry only', () => {
    const a = route([{ coords: [[0, 0], [0, 0.01]], cum: [0, 1100] }]);
    const b = { ...a, fetchedAtMs: 99, provider: 'tomtom', durationS: 1 } as RouteResult;
    const c = route([{ coords: [[0, 0], [0, 0.011]], cum: [0, 1100] }]);
    expect(routeGeometryKey(a)).toBe(routeGeometryKey(b));
    expect(routeGeometryKey(a)).not.toBe(routeGeometryKey(c));
  });
});

/* A PNG built by hand, one row per filter type, to exercise the decoder without the network. */
function crcTable(): Uint32Array {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
}
const CRC = crcTable();
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  let c = 0xffffffff;
  for (let i = 4; i < 8 + data.length; i++) c = CRC[(c ^ out[i]) & 255] ^ (c >>> 8);
  dv.setUint32(8 + data.length, (c ^ 0xffffffff) >>> 0);
  return out;
}
async function makePng(width: number, rows: Uint8Array[], filters: number[], bpp: 3 | 4): Promise<ArrayBuffer> {
  const stride = width * bpp;
  const raw = new Uint8Array((stride + 1) * rows.length);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  rows.forEach((row, y) => {
    const prev = y > 0 ? rows[y - 1] : new Uint8Array(stride);
    raw[y * (stride + 1)] = filters[y];
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      const pred = [0, a, b, (a + b) >> 1, paeth(a, b, c)][filters[y]];
      raw[y * (stride + 1) + 1 + i] = (row[i] - pred) & 255;
    }
  });
  const z = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, rows.length);
  ihdr.set([8, bpp === 3 ? 2 : 6, 0, 0, 0], 8);
  // split IDAT in two to check chunk concatenation
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', z.subarray(0, 5)), chunk('IDAT', z.subarray(5)), chunk('IEND', new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out.buffer;
}

describe('decodeTerrariumPng', () => {
  const elevations = [
    [0, 1263.5, -86, 4418.25],
    [12, 13, 14, 15],
    [8848, 8000, 7000, 6000],
    [300.75, 301, 301.25, 301.5],
    [-10.5, 2000, 1999, 1998],
  ];
  const encode = (e: number, bpp: number) => {
    const v = e + 32768;
    const px = [Math.floor(v / 256), Math.floor(v) % 256, Math.round((v - Math.floor(v)) * 256)];
    return bpp === 4 ? [...px, 255] : px;
  };

  it.each([3, 4] as const)('decodes every PNG filter type (%i bytes per pixel)', async (bpp) => {
    const rows = elevations.map((r) => new Uint8Array(r.flatMap((e) => encode(e, bpp))));
    const png = await makePng(4, rows, [0, 1, 2, 3, 4], bpp);
    const out = await decodeTerrariumPng(png);
    expect([out.width, out.height]).toEqual([4, 5]);
    expect(Array.from(out.elevM)).toEqual(elevations.flat());
  });

  it('rejects data that is not a supported PNG', async () => {
    await expect(decodeTerrariumPng(new Uint8Array(64).buffer)).rejects.toThrow(/not a PNG/);
    const png = new Uint8Array(await makePng(4, [new Uint8Array(12)], [0], 3));
    png[24] = 16; // bit depth
    await expect(decodeTerrariumPng(png.buffer)).rejects.toThrow(/unsupported PNG/);
  });
});
