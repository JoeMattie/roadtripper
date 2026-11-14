import { describe, expect, it } from 'vitest';
import { ECCODES_DERIVED, GFS_F039_SHASTA, fixtureBytes } from './__fixtures__/gribFixtures';
import { GribError, type GribMessage, decodeGrib2 } from './grib2';

/**
 * Expected numbers in this file come from ECMWF ecCodes 2.50.0 reading the same bytes (float64),
 * not from this decoder. Our values are float32, hence the tolerances.
 */

const at = (m: GribMessage, lat: number, lng: number): number => {
  const r = m.lats.indexOf(lat);
  const c = m.lngs.indexOf(lng);
  if (r < 0 || c < 0) throw new Error(`no grid point at ${lat}, ${lng}`);
  return m.values[r * m.nx + c];
};
// Grid points near places on the I-5 corridor (0.25 degree grid).
const WEED = [41.5, -122.5] as const;
const REDDING = [40.5, -122.5] as const;
const ASHLAND = [42.25, -122.75] as const;
const SW = [40.5, -123.5] as const;
const NE = [42.5, -121.5] as const;
const NW = [42.5, -123.5] as const;
const SE = [40.5, -121.5] as const;

const REF_TIME = Date.UTC(2026, 10, 14, 0);
const QUARTERS = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i * 0.25);

describe('real NOMADS GFS subregion file (9 messages, simple packing)', () => {
  const msgs = decodeGrib2(fixtureBytes(GFS_F039_SHASTA));

  it('finds every message with the right product metadata', () => {
    expect(
      msgs.map((m) => [m.name, m.levelType, m.levelValue, m.intervalStartHours, m.forecastHours, m.statisticalProcess]),
    ).toEqual([
      ['GUST', 1, 0, null, 39, null],
      ['TMP', 1, 0, null, 39, null],
      ['TMP', 103, 2, null, 39, null],
      ['UGRD', 103, 10, null, 39, null],
      ['VGRD', 103, 10, null, 39, null],
      ['PRATE', 1, 0, null, 39, null], // instantaneous rate
      ['PRATE', 1, 0, 36, 39, 0], // average over 36-39 h
      ['APCP', 1, 0, 36, 39, 1], // accumulation over 36-39 h
      ['APCP', 1, 0, 0, 39, 1], // accumulation since the start of the run
    ]);
    for (const m of msgs) {
      expect(m.discipline).toBe(0);
      expect(m.refTimeUtcMs).toBe(REF_TIME);
      expect(m.validUtcMs).toBe(REF_TIME + 39 * 3_600_000);
      expect(new Date(m.validUtcMs).toISOString()).toBe('2026-11-15T15:00:00.000Z');
      expect(m.dataTemplate).toBe(0);
    }
    expect(msgs[0]).toMatchObject({ category: 2, parameter: 22, productTemplate: 0 });
    expect(msgs[3]).toMatchObject({ category: 2, parameter: 2 });
    expect(msgs[8]).toMatchObject({ category: 1, parameter: 8, productTemplate: 8 });
    // Aliases for code written against the earlier field names.
    expect(msgs[8]).toMatchObject({ number: 8, ni: 9, nj: 9, stat: { process: 1, lengthHours: 39 } });
    expect(msgs[0].stat).toBeNull();
  });

  it('normalises the axes: south to north, and 236.5..238.5 E becomes -123.5..-121.5', () => {
    for (const m of msgs) {
      expect([m.nx, m.ny]).toEqual([9, 9]);
      expect(m.lats).toEqual(QUARTERS(40.5, 9));
      expect(m.lngs).toEqual(QUARTERS(-123.5, 9));
      expect(m.values).toHaveLength(81);
      expect(m.values.every((v) => Number.isFinite(v))).toBe(true);
    }
  });

  it('matches ecCodes at named grid points', () => {
    const [gust, tsfc, t2m, u10, v10, prate, prateAvg, apcp3, apcp39] = msgs;
    // 10 m gust, m/s
    expect(at(gust, ...WEED)).toBeCloseTo(2.913072681427002, 5);
    expect(at(gust, ...REDDING)).toBeCloseTo(1.413072681427002, 5);
    expect(at(gust, ...ASHLAND)).toBeCloseTo(2.313072681427002, 5);
    // All four corners differ, so a flipped or transposed axis cannot pass.
    expect(at(gust, ...SW)).toBeCloseTo(1.113072681427002, 5);
    expect(at(gust, ...NE)).toBeCloseTo(11.413072681427003, 5);
    expect(at(gust, ...NW)).toBeCloseTo(2.113072681427002, 5);
    expect(at(gust, ...SE)).toBeCloseTo(10.113072681427003, 5);
    expect(gust.values[0]).toBe(at(gust, ...SW)); // index 0 is the south-west corner
    expect(gust.values[8]).toBe(at(gust, ...SE));
    expect(gust.values[80]).toBe(at(gust, ...NE));
    // temperatures, K
    expect(at(tsfc, ...WEED)).toBeCloseTo(276.5294189453125, 3);
    expect(at(tsfc, ...SE)).toBeCloseTo(273.1294189453125, 3);
    expect(at(t2m, ...WEED)).toBeCloseTo(277.18458984375, 3);
    expect(at(t2m, ...REDDING)).toBeCloseTo(282.11458984375, 3);
    expect(at(t2m, ...NW)).toBeCloseTo(280.31458984375, 3);
    // 10 m wind components, m/s (negative values exercise the sign of the reference value)
    expect(at(u10, ...WEED)).toBeCloseTo(0.9087939453125, 6);
    expect(at(u10, ...REDDING)).toBeCloseTo(-0.9412060546875, 6);
    expect(at(u10, ...NE)).toBeCloseTo(-2.4712060546875, 6);
    expect(at(v10, ...WEED)).toBeCloseTo(1.5237451171875, 6);
    expect(at(v10, ...REDDING)).toBeCloseTo(-0.1562548828125, 6);
    expect(at(v10, ...NE)).toBeCloseTo(4.4437451171875, 6);
    // precipitation rate, kg m-2 s-1 (decimal scale factor in play)
    expect(at(prate, ...WEED)).toBeCloseTo(0.0001744, 9);
    expect(at(prate, ...REDDING)).toBeCloseTo(0.0008208, 9);
    expect(at(prate, ...NE)).toBeCloseTo(4e-7, 10);
    expect(at(prateAvg, ...WEED)).toBeCloseTo(0.0002376, 9);
    expect(at(prateAvg, ...SW)).toBeCloseTo(0.000686, 9);
    // accumulated precipitation, kg m-2 (binary scale factor in play; exactly representable)
    expect(at(apcp3, ...WEED)).toBe(2.5625);
    expect(at(apcp3, ...REDDING)).toBe(5.9375);
    expect(at(apcp3, ...SW)).toBe(7.4375);
    expect(at(apcp39, ...WEED)).toBe(5.125);
    expect(at(apcp39, ...NW)).toBe(26.875);
    expect(at(apcp39, ...NE)).toBe(0.625);
  });

  it('accepts an ArrayBuffer as well as a Uint8Array view with an offset', () => {
    const bytes = fixtureBytes(GFS_F039_SHASTA);
    const padded = new Uint8Array(bytes.length + 7);
    padded.set(bytes, 7);
    const viaView = decodeGrib2(padded.subarray(7));
    const viaBuffer = decodeGrib2(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    expect(viaView).toHaveLength(9);
    expect(viaBuffer).toHaveLength(9);
    expect(Array.from(viaView[4].values)).toEqual(Array.from(msgs[4].values));
    expect(Array.from(viaBuffer[4].values)).toEqual(Array.from(msgs[4].values));
  });

  it('decodes a 9-message file fast', () => {
    const bytes = fixtureBytes(GFS_F039_SHASTA);
    decodeGrib2(bytes);
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) decodeGrib2(bytes);
    expect((performance.now() - t0) / 50).toBeLessThan(5);
  });
});

describe('ecCodes-encoded variants: complex packing, row order, bitmaps', () => {
  const real = decodeGrib2(fixtureBytes(GFS_F039_SHASTA));
  const msgs = decodeGrib2(fixtureBytes(ECCODES_DERIVED));
  const [gust53, t2m53, u52, vNorthSouth, gustBitmap, apcpBitmap] = msgs;

  it('reads the six messages and their templates', () => {
    expect(msgs.map((m) => [m.name, m.levelValue, m.dataTemplate])).toEqual([
      ['GUST', 0, 3],
      ['TMP', 2, 3],
      ['UGRD', 10, 2],
      ['VGRD', 10, 0],
      ['GUST', 0, 3],
      ['APCP', 0, 0],
    ]);
    for (const m of msgs) {
      expect(m.lats).toEqual(QUARTERS(40.5, 9));
      expect(m.lngs).toEqual(QUARTERS(-123.5, 9));
    }
  });

  it('5.3 complex packing with 2nd order spatial differencing', () => {
    expect(at(gust53, ...WEED)).toBeCloseTo(2.963072657585144, 5);
    expect(at(gust53, ...REDDING)).toBeCloseTo(1.463072657585144, 5);
    expect(at(gust53, ...ASHLAND)).toBeCloseTo(2.338072657585144, 5);
    expect(at(gust53, ...SW)).toBeCloseTo(1.088072657585144, 5);
    expect(at(gust53, ...NE)).toBeCloseTo(11.463072657585144, 5);
    expect(at(gust53, ...NW)).toBeCloseTo(2.088072657585144, 5);
    expect(at(gust53, ...SE)).toBeCloseTo(10.088072657585144, 5);
    // ecCodes re-quantised the field when repacking; every point stays within that step of the original.
    gust53.values.forEach((v, i) => expect(Math.abs(v - real[0].values[i])).toBeLessThan(0.06));
  });

  it('5.3 with 1st order spatial differencing', () => {
    expect(at(t2m53, ...WEED)).toBeCloseTo(277.13458251953125, 3);
    expect(at(t2m53, ...REDDING)).toBeCloseTo(282.13458251953125, 3);
    expect(at(t2m53, ...NE)).toBeCloseTo(275.88458251953125, 3);
    expect(at(t2m53, ...NW)).toBeCloseTo(280.38458251953125, 3);
    t2m53.values.forEach((v, i) => expect(Math.abs(v - real[2].values[i])).toBeLessThan(0.13));
  });

  it('5.2 complex packing without differencing', () => {
    expect(at(u52, ...WEED)).toBeCloseTo(0.9116065502166748, 6);
    expect(at(u52, ...REDDING)).toBeCloseTo(-0.9399559497833252, 6);
    expect(at(u52, ...NE)).toBeCloseTo(-2.471205949783325, 6);
    expect(at(u52, ...SE)).toBeCloseTo(-0.4633934497833252, 6);
    u52.values.forEach((v, i) => expect(Math.abs(v - real[3].values[i])).toBeLessThan(0.005));
  });

  it('rows stored north to south are flipped to south to north', () => {
    // Same values as the real VGRD message, which was stored south to north.
    expect(Array.from(vNorthSouth.values)).toEqual(Array.from(real[4].values));
    expect(at(vNorthSouth, ...NE)).toBeCloseTo(4.4437451171875, 6);
    expect(at(vNorthSouth, ...SW)).toBeCloseTo(0.5237451171875, 6);
  });

  it('bitmap with complex packing: missing points are NaN, the rest line up', () => {
    const missing: number[] = [];
    gustBitmap.values.forEach((v, i) => {
      if (Number.isNaN(v)) missing.push(i);
    });
    // SW corner, rows 2-3 x cols 3-5, NE corner (row-major from the south-west).
    expect(missing).toEqual([0, 21, 22, 23, 30, 31, 32, 80]);
    expect(at(gustBitmap, ...WEED)).toBeCloseTo(2.963072657585144, 5);
    expect(at(gustBitmap, ...NW)).toBeCloseTo(2.088072657585144, 5);
    expect(at(gustBitmap, ...SE)).toBeCloseTo(10.088072657585144, 5);
    gustBitmap.values.forEach((v, i) => {
      if (!Number.isNaN(v)) expect(v).toBeCloseTo(gust53.values[i], 5);
    });
  });

  it('bitmap with simple packing', () => {
    const missing: number[] = [];
    apcpBitmap.values.forEach((v, i) => {
      if (Number.isNaN(v)) missing.push(i);
    });
    expect(missing).toEqual([36, 37, 38, 39, 40, 41, 42, 43, 44]); // the whole 41.5 N row
    expect(at(apcpBitmap, ...WEED)).toBeNaN();
    expect(at(apcpBitmap, ...REDDING)).toBe(8.5625);
    expect(at(apcpBitmap, ...NW)).toBe(26.875);
    expect(at(apcpBitmap, ...NE)).toBe(0.625);
    expect(apcpBitmap).toMatchObject({ intervalStartHours: 0, forecastHours: 39, statisticalProcess: 1 });
  });
});

/* ------------------------------------------------- hand-built messages */

interface Spec {
  ni: number;
  nj: number;
  la1: number;
  lo1: number;
  la2: number;
  lo2: number;
  scan: number;
  /** Longitude increment in degrees (default 0.25). */
  di?: number;
  /** Packed 8-bit integers in scan order (value = the integer itself). */
  packed: number[];
  bitmap?: number[]; // 1 = present, per grid point in scan order
  /** Override section 5 + 7 (for complex packing). */
  section5?: Uint8Array;
  section7?: Uint8Array;
}

function section(num: number, body: number[] | Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + body.length);
  new DataView(out.buffer).setUint32(0, out.length);
  out[4] = num;
  out.set(body, 5);
  return out;
}
const be = (v: number, octets: number): number[] => {
  const out: number[] = [];
  for (let i = octets - 1; i >= 0; i--) out.push(Math.floor(v / 256 ** i) % 256);
  return out;
};
/** Sign-and-magnitude microdegrees. */
const deg = (v: number): number[] => {
  const mag = be(Math.round(Math.abs(v) * 1e6), 4);
  if (v < 0) mag[0] |= 0x80;
  return mag;
};

function buildGrib(spec: Spec): Uint8Array {
  const n = spec.ni * spec.nj;
  const s1 = section(1, [...be(7, 2), ...be(0, 2), 2, 1, 1, ...be(2026, 2), 11, 14, 0, 0, 0, 0, 1]);
  const s3 = section(3, [
    0, ...be(n, 4), 0, 0, ...be(0, 2), // source, points, no optional list, template 3.0
    6, 0, ...be(0, 4), 0, ...be(0, 4), 0, ...be(0, 4), // earth shape
    ...be(spec.ni, 4), ...be(spec.nj, 4), ...be(0, 4), ...be(0xffffffff, 4),
    ...deg(spec.la1), ...deg(spec.lo1), 48, ...deg(spec.la2), ...deg(spec.lo2),
    ...be(Math.round((spec.di ?? 0.25) * 1e6), 4), ...be(250000, 4), spec.scan,
  ]);
  // PDT 4.0: GUST at the surface, 6 h forecast.
  const s4 = section(4, [...be(0, 2), ...be(0, 2), 2, 22, 2, 0, 81, ...be(0, 2), 0, 1, ...be(6, 4), 1, 0, ...be(0, 4), 255, 0, ...be(0, 4)]);
  const present = spec.bitmap ? spec.bitmap.reduce((a, c) => a + c, 0) : n;
  // DRT 5.0: R = 0, E = 0, D = 0, 8 bits.
  const s5 = spec.section5 ?? section(5, [...be(present, 4), ...be(0, 2), 0, 0, 0, 0, ...be(0, 2), ...be(0, 2), 8, 0]);
  let s6 = section(6, [255]);
  if (spec.bitmap) {
    const bits = new Uint8Array(Math.ceil(n / 8));
    spec.bitmap.forEach((p, i) => {
      if (p) bits[i >> 3] |= 0x80 >> (i & 7);
    });
    s6 = section(6, [0, ...bits]);
  }
  const s7 = spec.section7 ?? section(7, spec.packed);
  const total = 16 + s1.length + s3.length + s4.length + s5.length + s6.length + s7.length + 4;
  const out = new Uint8Array(total);
  out.set([0x47, 0x52, 0x49, 0x42, 0, 0, 0, 2, ...be(0, 4), ...be(total, 4)]);
  let o = 16;
  for (const s of [s1, s3, s4, s5, s6, s7]) {
    out.set(s, o);
    o += s.length;
  }
  out.set([0x37, 0x37, 0x37, 0x37], o);
  return out;
}

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

/** 3 columns x 2 rows, values 10..15 in scan order. */
const small = (over: Partial<Spec> = {}): Uint8Array =>
  buildGrib({ ni: 3, nj: 2, la1: 40, lo1: 237, la2: 40.25, lo2: 237.5, scan: 0x40, packed: [10, 11, 12, 13, 14, 15], ...over });

describe('grid orientation (hand-built messages)', () => {
  it('south-to-north, 0..360 longitudes: already in normalised order', () => {
    const [m] = decodeGrib2(small());
    expect(m).toMatchObject({ name: 'GUST', levelType: 1, levelValue: 0, forecastHours: 6, intervalStartHours: null, nx: 3, ny: 2 });
    expect(m.lats).toEqual([40, 40.25]);
    expect(m.lngs).toEqual([-123, -122.75, -122.5]);
    expect(Array.from(m.values)).toEqual([10, 11, 12, 13, 14, 15]);
    expect(m.validUtcMs).toBe(Date.UTC(2026, 10, 14, 6));
  });

  it('north-to-south rows are flipped', () => {
    const [m] = decodeGrib2(small({ la1: 40.25, la2: 40, scan: 0x00 }));
    expect(m.lats).toEqual([40, 40.25]);
    expect(Array.from(m.values)).toEqual([13, 14, 15, 10, 11, 12]);
  });

  it('east-to-west columns are reversed', () => {
    const [m] = decodeGrib2(small({ lo1: 237.5, lo2: 237, scan: 0xc0 }));
    expect(m.lngs).toEqual([-123, -122.75, -122.5]);
    expect(Array.from(m.values)).toEqual([12, 11, 10, 15, 14, 13]);
  });

  it('a grid that starts at 0 E and wraps past 180 is rotated to -180..180 (like global GFS)', () => {
    // 4 columns at 0, 90, 180, 270 E; one row pair north to south.
    const [m] = decodeGrib2(
      buildGrib({ ni: 4, nj: 2, la1: 10, lo1: 0, la2: 9.75, lo2: 270, di: 90, scan: 0x00, packed: [1, 2, 3, 4, 5, 6, 7, 8] }),
    );
    expect(m.lngs).toEqual([-180, -90, 0, 90]);
    expect(m.lats).toEqual([9.75, 10]);
    // 180 E -> -180, 270 E -> -90, then 0 and 90; southern row (5..8) first.
    expect(Array.from(m.values)).toEqual([7, 8, 5, 6, 3, 4, 1, 2]);
  });

  it('a subregion that crosses the Greenwich meridian (358..1 E) becomes -2..1', () => {
    const [m] = decodeGrib2(
      buildGrib({ ni: 4, nj: 1, la1: 50, lo1: 358, la2: 50, lo2: 1, di: 1, scan: 0x40, packed: [1, 2, 3, 4] }),
    );
    expect(m.lngs).toEqual([-2, -1, 0, 1]);
    expect(Array.from(m.values)).toEqual([1, 2, 3, 4]);
  });

  it('western-hemisphere longitudes written as negative numbers are accepted too', () => {
    const [m] = decodeGrib2(small({ lo1: -123, lo2: -122.5 }));
    expect(m.lngs).toEqual([-123, -122.75, -122.5]);
  });

  it('column-major and boustrophedon scanning', () => {
    // j consecutive: scan order is column by column, each south to north.
    const [cols] = decodeGrib2(small({ scan: 0x60 }));
    expect(Array.from(cols.values)).toEqual([10, 12, 14, 11, 13, 15]);
    // Alternate rows reversed: second row is stored east to west.
    const [bous] = decodeGrib2(small({ scan: 0x50 }));
    expect(Array.from(bous.values)).toEqual([10, 11, 12, 15, 14, 13]);
  });

  it('bitmap: absent points are NaN and present values fill in scan order', () => {
    const [m] = decodeGrib2(small({ la1: 40.25, la2: 40, scan: 0x00, bitmap: [1, 0, 1, 0, 0, 1], packed: [10, 12, 15] }));
    // Scan order (north row first): 10, -, 12 / -, -, 15. Normalised: south row first.
    const v = Array.from(m.values);
    expect(v.map((x) => (Number.isNaN(x) ? null : x))).toEqual([null, null, 15, 10, null, 12]);
    // A bitmap that disagrees with the number of packed values is an error, not a guess.
    const fewer = section(5, [...be(2, 4), ...be(0, 2), 0, 0, 0, 0, ...be(0, 2), ...be(0, 2), 8, 0]);
    expect(() => decodeGrib2(small({ bitmap: [1, 1, 1, 0, 0, 0], packed: [1, 2], section5: fewer }))).toThrow(/bitmap marks more points/);
    const more = section(5, [...be(4, 4), ...be(0, 2), 0, 0, 0, 0, ...be(0, 2), ...be(0, 2), 8, 0]);
    expect(() => decodeGrib2(small({ bitmap: [1, 1, 1, 0, 0, 0], packed: [1, 2, 3, 4], section5: more }))).toThrow(/bitmap marks 3 points present but the data section holds 4/);
    expect(() => decodeGrib2(small({ lo2: 239 }))).toThrow(/longitude increment does not match/);
  });

  it('complex packing (5.2) with missing value management 1 and 2', () => {
    // 6 values in 2 groups, 4-bit references. Group 0: ref 5, width 3, raw [0, 7, 6, 1].
    // Group 1: width 0 and an all-ones reference = the whole group is missing.
    const s5 = (mm: number) =>
      section(5, [
        ...be(6, 4), ...be(2, 2), 0, 0, 0, 0, ...be(0, 2), ...be(0, 2), 4, 0, // R = 0, E = 0, D = 0, 4 bits
        1, mm, ...be(0, 4), ...be(0, 4), ...be(2, 4), 0, 2, ...be(0, 4), 1, ...be(2, 4), 3,
      ]);
    const s7 = section(7, [0x5f, 0xc0, 0x80, 0x1f, 0x10]);
    const grid = { ni: 6, nj: 1, la1: 40, lo1: 237, la2: 40, lo2: 238.25, scan: 0x40, packed: [] };
    const show = (m: GribMessage) => Array.from(m.values).map((x) => (Number.isNaN(x) ? null : x));

    const [none] = decodeGrib2(buildGrib({ ...grid, section5: s5(0), section7: s7 }));
    expect(show(none)).toEqual([5, 12, 11, 6, 15, 15]); // no management: all-ones are ordinary values
    const [primary] = decodeGrib2(buildGrib({ ...grid, section5: s5(1), section7: s7 }));
    expect(show(primary)).toEqual([5, null, 11, 6, null, null]);
    const [both] = decodeGrib2(buildGrib({ ...grid, section5: s5(2), section7: s7 }));
    expect(show(both)).toEqual([5, null, null, 6, null, null]); // all-ones minus one is the secondary missing value
    expect(none.dataTemplate).toBe(2);
  });
});

describe('several messages and bad input', () => {
  it('reads concatenated messages, with padding between them', () => {
    const a = small();
    const b = small({ packed: [20, 21, 22, 23, 24, 25] });
    const msgs = decodeGrib2(concat(a, new Uint8Array(3), b, new Uint8Array([0x0a])));
    expect(msgs).toHaveLength(2);
    expect(msgs[1].values[5]).toBe(25);
    expect(decodeGrib2(concat(fixtureBytes(GFS_F039_SHASTA), fixtureBytes(ECCODES_DERIVED)))).toHaveLength(15);
  });

  const expectGribError = (fn: () => unknown, pattern: RegExp) => {
    let err: unknown;
    try {
      fn();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GribError);
    expect((err as GribError).name).toBe('GribError');
    expect((err as GribError).message).toMatch(pattern);
  };

  it('throws GribError on truncated input, wherever it is cut', () => {
    const bytes = fixtureBytes(GFS_F039_SHASTA);
    expectGribError(() => decodeGrib2(bytes.subarray(0, bytes.length - 1)), /truncated input/);
    expectGribError(() => decodeGrib2(bytes.subarray(0, 300)), /declares \d+ bytes but only \d+ remain/);
    expectGribError(() => decodeGrib2(bytes.subarray(0, 10)), /truncated inside a message header/);
    expectGribError(() => decodeGrib2(new Uint8Array(0)), /no messages/);
    // A data section shorter than its packing parameters need (length fields consistent, values missing).
    expectGribError(() => decodeGrib2(small({ packed: [10, 11, 12] })), /data section is shorter than the packed values/);
    // Every prefix must fail cleanly, never return partial garbage or throw something else.
    for (let cut = 1; cut < 700; cut += 13) {
      const first = bytes.subarray(0, cut);
      try {
        decodeGrib2(first);
        expect(cut).toBeGreaterThanOrEqual(288); // only a complete first message may succeed
      } catch (e) {
        expect(e).toBeInstanceOf(GribError);
      }
    }
  });

  it('throws GribError naming an unsupported template', () => {
    const find = (bytes: Uint8Array, sectionNum: number): number => {
      let s = 16;
      while (bytes[s + 4] !== sectionNum) s += new DataView(bytes.buffer, bytes.byteOffset).getUint32(s);
      return s;
    };
    const patch = (sectionNum: number, offset: number, value: number): Uint8Array => {
      const bytes = small().slice();
      bytes[find(bytes, sectionNum) + offset] = value;
      return bytes;
    };
    expectGribError(() => decodeGrib2(patch(5, 10, 40)), /data representation template 5\.40 \(JPEG 2000\)/);
    expectGribError(() => decodeGrib2(patch(5, 10, 41)), /template 5\.41 \(PNG\)/);
    expectGribError(() => decodeGrib2(patch(3, 13, 30)), /grid definition template 3\.30 \(Lambert conformal\)/);
    expectGribError(() => decodeGrib2(patch(4, 8, 1)), /product definition template 4\.1;/);
    expectGribError(() => decodeGrib2(patch(6, 5, 3)), /predefined bitmaps \(indicator 3\)/);

    const edition1 = small().slice();
    edition1[7] = 1;
    expectGribError(() => decodeGrib2(edition1), /edition 1 is not supported/);
    const html = new TextEncoder().encode('<html><body>Data file is not present</body></html>');
    expectGribError(() => decodeGrib2(html), /expected a message starting with "GRIB".*<html><body>Data file is not present/);
    const no7777 = small().slice();
    no7777[no7777.length - 1] = 0;
    expectGribError(() => decodeGrib2(no7777), /does not end with "7777"/);
  });
});
