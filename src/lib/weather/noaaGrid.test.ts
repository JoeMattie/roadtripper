import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RouteSample, TripTimeline, WeatherGrid } from '../../types';
import { decodeGrib2 } from './grib2';
import { sampleGrid } from './grid';
import {
  assembleNoaaGrid,
  candidateRuns,
  clearNoaaGridCache,
  fetchNoaaWeatherGrid,
  gfsHourFromFields,
  gfsQuery,
  isModelStep,
  planFrames,
  planNoaaGrid,
  precipRate,
  setNoaaBaseUrl,
  setNoaaRequestPacing,
} from './noaaGrid';
import type { GfsHour, LatLngBox } from './noaaGrid';

const H = 3_600_000;
/** 2026-11-14 00Z, a GFS run time. */
const RUN = Date.UTC(2026, 10, 14, 0);

/* ---- a tiny GRIB2 writer (regular lat/lon, simple packing, 32 bits) so tests need no network ---- */

interface Msg {
  category: number;
  parameter: number;
  levelType: number;
  level: number;
  /** For an averaged product: bucket start hour; the message is then written with template 4.8. */
  avgFrom?: number;
  value: (latIdx: number, lngIdx: number) => number;
}

function gribMessage(run: number, fh: number, box: LatLngBox, m: Msg): Uint8Array {
  const ni = (box.east - box.west) * 4 + 1;
  const nj = (box.north - box.south) * 4 + 1;
  const vals: number[] = [];
  for (let j = 0; j < nj; j++) for (let i = 0; i < ni; i++) vals.push(m.value(j, i));
  const min = Math.min(...vals);
  const D = 6; // decimal scale: 1e-6 resolution
  const ref = Math.fround(min * 10 ** D);
  const packed = vals.map((v) => Math.round(v * 10 ** D - ref));
  const section = (num: number, body: number[]) => {
    const len = body.length + 5;
    return [(len >>> 24) & 255, (len >>> 16) & 255, (len >>> 8) & 255, len & 255, num, ...body];
  };
  const u16 = (v: number) => [(v >>> 8) & 255, v & 255];
  const u32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  const d = new Date(run);
  const s1 = section(1, [...u16(7), ...u16(0), 2, 1, 1, ...u16(d.getUTCFullYear()), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), 0, 0, 0, 1]);
  const micro = (deg: number) => u32(Math.round((deg < 0 ? deg + 360 : deg) * 1e6));
  const s3 = section(3, [
    0, ...u32(ni * nj), 0, 0, ...u16(0),
    6, 255, ...u32(0xffffffff), 255, ...u32(0xffffffff), 255, ...u32(0xffffffff),
    ...u32(ni), ...u32(nj), ...u32(0), ...u32(0xffffffff),
    ...u32(box.south * 1e6), ...micro(box.west), 48, ...u32(box.north * 1e6), ...micro(box.east),
    ...u32(250000), ...u32(250000), 64, // scan mode 64: rows run south to north
  ]);
  const start = m.avgFrom ?? fh;
  const common = [m.category, m.parameter, 2, 0, 96, ...u16(0), 0, 1, ...u32(start), m.levelType, 0, ...u32(m.level), 255, 0, ...u32(0)];
  const end = new Date(run + fh * H);
  const s4 =
    m.avgFrom == null
      ? section(4, [...u16(0), ...u16(0), ...common])
      : section(4, [
          ...u16(0), ...u16(8), ...common,
          ...u16(end.getUTCFullYear()), end.getUTCMonth() + 1, end.getUTCDate(), end.getUTCHours(), 0, 0,
          1, ...u32(0), 0, 2, 1, ...u32(fh - m.avgFrom), 255, ...u32(0),
        ]);
  const f32 = new DataView(new ArrayBuffer(4));
  f32.setFloat32(0, ref);
  const s5 = section(5, [...u32(vals.length), ...u16(0), f32.getUint8(0), f32.getUint8(1), f32.getUint8(2), f32.getUint8(3), ...u16(0), ...u16(D), 32, 0]);
  const s6 = section(6, [255]);
  const s7 = section(7, packed.flatMap((p) => u32(p)));
  const body = [...s1, ...s3, ...s4, ...s5, ...s6, ...s7];
  const total = 16 + body.length + 4;
  return new Uint8Array([0x47, 0x52, 0x49, 0x42, 0, 0, 0, 2, ...u32(0), ...u32(total), ...body, 0x37, 0x37, 0x37, 0x37]);
}

/**
 * A synthetic forecast hour. Wind blows from the west at (10 + fh) m/s, gusts are 1.5 x that, temperature
 * is 280 K + latitude index / 10, and it rains at a steady 2 mm/h everywhere (so every bucket average is 2 / 3600).
 */
function gribFile(run: number, fh: number, box: LatLngBox): Uint8Array {
  const msgs: Msg[] = [
    { category: 2, parameter: 22, levelType: 1, level: 0, value: () => (10 + fh) * 1.5 },
    { category: 0, parameter: 0, levelType: 1, level: 0, value: () => 300 }, // surface TMP: must be ignored
    { category: 0, parameter: 0, levelType: 103, level: 2, value: (j) => 280 + j / 10 },
    { category: 2, parameter: 2, levelType: 103, level: 10, value: () => 10 + fh },
    { category: 2, parameter: 3, levelType: 103, level: 10, value: () => 0 },
    { category: 1, parameter: 7, levelType: 1, level: 0, value: () => 5 / 3600 }, // instantaneous: a misleading 5 mm/h
  ];
  if (fh > 0) {
    const bucket = Math.floor((fh - 1) / 6) * 6;
    msgs.push({ category: 1, parameter: 7, levelType: 1, level: 0, avgFrom: bucket, value: () => 2 / 3600 });
  }
  const parts = msgs.map((m) => gribMessage(run, fh, box, m));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** North along 122.4 W from 40.2 N: a 4 h drive. Padded by 150 km and snapped: 38..44 N, 125..120 W. */
function timeline(departUtcMs: number, hours = 4): TripTimeline {
  const n = 9;
  const samples: RouteSample[] = Array.from({ length: n }, (_, i) => ({
    index: i,
    lat: 40.2 + i * 0.2,
    lng: -122.4,
    distM: i * 22_240,
    etaUtcMs: departUtcMs + (i / (n - 1)) * hours * H,
    legIndex: 0,
  }));
  return { samples, path: { coords: [], distM: [], tMs: [] }, departUtcMs, arriveUtcMs: departUtcMs + hours * H } as unknown as TripTimeline;
}
const BOX: LatLngBox = { south: 38, north: 44, west: -125, east: -120 };

describe('GFS file naming and run selection', () => {
  it('builds the grib filter query', () => {
    expect(gfsQuery(RUN, 6, { south: 31, north: 47, west: -125, east: -115 })).toBe(
      'dir=%2Fgfs.20261114%2F00%2Fatmos&file=gfs.t00z.pgrb2.0p25.f006&var_GUST=on&var_PRATE=on&var_TMP=on&var_UGRD=on&var_VGRD=on' +
        '&lev_10_m_above_ground=on&lev_2_m_above_ground=on&lev_surface=on&subregion=&toplat=47&leftlon=-125&rightlon=-115&bottomlat=31',
    );
    expect(gfsQuery(RUN + 18 * H, 123, BOX)).toContain('dir=%2Fgfs.20261114%2F18%2Fatmos&file=gfs.t18z.pgrb2.0p25.f123&');
  });

  it('knows which forecast hours exist: hourly to 120, 3-hourly to 384', () => {
    expect([0, 1, 119, 120, 123, 381, 384].every(isModelStep)).toBe(true);
    expect([-1, 121, 122, 385, 387, 1.5].some(isModelStep)).toBe(false);
  });

  it('lists runs old enough to have files, newest first', () => {
    // 05:52Z: the 00Z run is 5.9 h old; 06Z does not exist yet
    expect(candidateRuns(RUN + 5.87 * H)).toEqual([RUN, RUN - 6 * H, RUN - 12 * H]);
    // 04:59Z: 00Z is not yet 5 h old, so everyone is still on the 18Z run
    expect(candidateRuns(RUN + 4.99 * H)[0]).toBe(RUN - 6 * H);
    expect(candidateRuns(RUN + 5 * H)[0]).toBe(RUN);
    expect(candidateRuns(RUN + 10.99 * H)[0]).toBe(RUN);
    expect(candidateRuns(RUN + 11 * H)[0]).toBe(RUN + 6 * H);
  });
});

describe('planFrames', () => {
  const plan = (fromH: number, toH: number) => planFrames(RUN, RUN + fromH * H, RUN + toH * H);
  it('uses the finest step that needs at most 16 files, on multiples of the step', () => {
    expect(plan(4, 19)).toEqual({ stepHours: 1, forecastHours: Array.from({ length: 16 }, (_, i) => i + 4), truncated: false });
    expect(plan(4, 20).stepHours).toBe(2);
    expect(plan(4, 20).forecastHours).toEqual([4, 6, 8, 10, 12, 14, 16, 18, 20]);
    expect(plan(5, 41)).toEqual({ stepHours: 3, forecastHours: [6, 9, 12, 15, 18, 21, 24, 27, 30, 33, 36, 39], truncated: false });
    expect(plan(0, 60).stepHours).toBe(6);
    expect(plan(0, 60).forecastHours).toEqual([0, 6, 12, 18, 24, 30, 36, 42, 48, 54, 60]);
  });
  it('never asks for hours outside the run or for files that do not exist', () => {
    expect(plan(-5, 3).forecastHours).toEqual([0, 1, 2, 3]);
    expect(plan(115, 126)).toEqual({ stepHours: 1, forecastHours: [115, 116, 117, 118, 119, 120, 123, 126], truncated: false });
    // a 2 h step is skipped across f120, where only multiples of 3 exist
    expect(plan(100, 140).stepHours).toBe(3);
    expect(plan(380, 400).forecastHours).toEqual([381, 384]);
    expect(plan(400, 420).forecastHours).toEqual([]);
    expect(plan(-30, -10).forecastHours).toEqual([]);
  });
  it('truncates only when even 12 h frames do not fit', () => {
    const p = plan(0, 384);
    expect(p.stepHours).toBe(12);
    expect(p.forecastHours).toHaveLength(16);
    expect(p.truncated).toBe(true);
  });
});

describe('planNoaaGrid', () => {
  it('snaps the box outward to whole degrees and keeps the model 0.25 degree points', () => {
    const p = planNoaaGrid(timeline(RUN));
    expect(p.box).toEqual(BOX); // route 40.2..41.8 N, 122.4 W, padded by 150 km (1.35 deg lat, 1.79 deg lng)
    expect(p.stride).toBe(1);
    expect(p.stepDeg).toBe(0.25);
    expect(p.lats[0]).toBe(38);
    expect(p.lats[p.lats.length - 1]).toBe(44);
    expect(p.lats).toHaveLength(25);
    expect(p.lngs[0]).toBe(-125);
    expect(p.lngs[p.lngs.length - 1]).toBe(-120);
    expect(p.lngs).toHaveLength(21);
    expect(p.lats[1] - p.lats[0]).toBe(0.25);
  });

  it('keeps every node in the box by default', () => {
    const p = planNoaaGrid(timeline(RUN));
    expect(p.cellCount).toBe(25 * 21);
    expect(p.mask.every((v) => v === 1)).toBe(true);
  });

  it('masks nodes outside a corridor only when one is asked for', () => {
    const p = planNoaaGrid(timeline(RUN), { corridorKm: 120 });
    expect(p.box).toEqual(BOX);
    const at = (lat: number, lng: number) => p.mask[p.lats.indexOf(lat) * p.lngs.length + p.lngs.indexOf(lng)];
    expect(at(41, -122.5)).toBe(1); // on the route
    expect(at(41, -123.5)).toBe(1); // 92 km west
    expect(at(41, -124)).toBe(0); // 134 km west
    expect(at(41, -120.75)).toBe(0); // 138 km east
    expect(at(43, -122.5)).toBe(0); // 133 km beyond the north end
    expect(at(39.25, -122.5)).toBe(1); // 106 km before the south end
    expect(p.cellCount).toBe(p.mask.reduce((n, v) => n + v, 0));
    expect(p.cellCount).toBeGreaterThan(100);
    expect(p.cellCount).toBeLessThan(p.lats.length * p.lngs.length);
  });

  it('thins to every 2nd model point when over the cell budget, and rejects impossible routes', () => {
    const full = planNoaaGrid(timeline(RUN));
    const thin = planNoaaGrid(timeline(RUN), { maxCells: Math.floor(full.cellCount / 2) });
    expect(thin.stride).toBe(2);
    expect(thin.stepDeg).toBe(0.5);
    expect(thin.box).toEqual(full.box);
    expect(thin.cellCount).toBeLessThanOrEqual(full.cellCount / 2);
    expect(thin.lats).toEqual(full.lats.filter((_, i) => i % 2 === 0));
    expect(() => planNoaaGrid({ samples: [], path: { coords: [] } } as unknown as TripTimeline)).toThrow(/no points/);
    const dateline = timeline(RUN);
    dateline.samples.forEach((s, i) => (s.lng = i < 4 ? 179.5 : -179.5));
    expect(() => planNoaaGrid(dateline)).toThrow(/antimeridian/);
  });
});

describe('decoding one forecast hour', () => {
  it('picks the right fields out of a file and ignores surface TMP', () => {
    const hour = gfsHourFromFields(decodeGrib2(gribFile(RUN, 7, BOX)));
    expect(hour.runUtcMs).toBe(RUN);
    expect(hour.forecastHour).toBe(7);
    expect([hour.ni, hour.nj]).toEqual([21, 25]);
    expect(hour.lats[0]).toBe(38);
    expect(hour.lngs[0]).toBe(-125);
    expect(hour.u[0]).toBeCloseTo(17, 4);
    expect(hour.v[0]).toBeCloseTo(0, 4);
    expect(hour.gust[0]).toBeCloseTo(25.5, 4);
    expect(hour.temp[0]).toBeCloseTo(280, 3); // 2 m, not the 300 K surface field
    expect(hour.temp[24 * 21]).toBeCloseTo(282.4, 3); // northern row
    expect(hour.avgStartHour).toBe(6);
    expect(hour.prateAvg![0] * 3600).toBeCloseTo(2, 2);
    expect(hour.prate![0] * 3600).toBeCloseTo(5, 2);
  });

  it('fails loudly when a required field is absent', () => {
    const onlyGust = gribMessage(RUN, 3, BOX, { category: 2, parameter: 22, levelType: 1, level: 0, value: () => 5 });
    expect(() => gfsHourFromFields(decodeGrib2(onlyGust))).toThrow(/missing 10 m UGRD, 10 m VGRD, 2 m TMP/);
  });
});

describe('precipRate', () => {
  /** Hour with a given bucket average (mm/h) since `from`. */
  const hr = (fh: number, from: number, avgMmH: number, instMmH = 9): GfsHour =>
    ({ forecastHour: fh, avgStartHour: from, prateAvg: new Float32Array([avgMmH / 3600]), prate: new Float32Array([instMmH / 3600]) }) as unknown as GfsHour;

  it('recovers the amount in the preceding hour from bucket averages', () => {
    // bucket 6-12: 1 mm in hour 7, 5 mm in hour 8 -> averages 1 (6-7) and 3 (6-8)
    expect(precipRate(hr(7, 6, 1), undefined, 0)).toBeCloseTo(1, 4); // first hour of a bucket needs no previous step
    expect(precipRate(hr(8, 6, 3), hr(7, 6, 1), 0)).toBeCloseTo(5, 4);
    // dry hour after a wet one: the average falls, the hour's amount is 0, never negative
    expect(precipRate(hr(9, 6, 2), hr(8, 6, 3), 0)).toBeCloseTo(0, 4);
    expect(precipRate(hr(9, 6, 1.9), hr(8, 6, 3), 0)).toBe(0);
  });

  it('gives mm per hour over the preceding 3 h beyond f120', () => {
    // bucket 120-126: 6 mm by f123 (avg 2), 15 mm by f126 (avg 2.5) -> 9 mm in 3 h = 3 mm/h
    expect(precipRate(hr(123, 120, 2), undefined, 0)).toBeCloseTo(2, 4);
    expect(precipRate(hr(126, 120, 2.5), hr(123, 120, 2), 0)).toBeCloseTo(3, 4);
  });

  it('averages over the gap to the previous frame when frames are 2 or 3 h apart', () => {
    // bucket 6-12: 1 mm by f007 (avg 1), 6 mm by f009 (avg 2) -> 5 mm in 2 h
    expect(precipRate(hr(9, 6, 2), hr(7, 6, 1), 0)).toBeCloseTo(2.5, 4);
    // f012 after f009 in bucket 6-12: 12 mm by f012 (avg 2), 3 mm by f009 (avg 1) -> 9 mm in 3 h
    expect(precipRate(hr(12, 6, 2), hr(9, 6, 1), 0)).toBeCloseTo(3, 4);
    // previous frame is the bucket start, or in the previous bucket: the bucket average is the answer
    expect(precipRate(hr(9, 6, 2), hr(6, 0, 7), 0)).toBeCloseTo(2, 4);
    expect(precipRate(hr(8, 6, 2), hr(5, 0, 7), 0)).toBeCloseTo(2, 4);
  });

  it('falls back to the bucket average without a previous frame, and to the instantaneous rate at f000', () => {
    expect(precipRate(hr(9, 6, 2), undefined, 0)).toBeCloseTo(2, 4);
    const f0 = { forecastHour: 0, avgStartHour: NaN, prateAvg: null, prate: new Float32Array([4 / 3600]) } as unknown as GfsHour;
    expect(precipRate(f0, undefined, 0)).toBeCloseTo(4, 4);
    expect(precipRate({ ...f0, prate: null } as GfsHour, undefined, 0)).toBeNaN();
  });
});

describe('assembleNoaaGrid', () => {
  const layout = planNoaaGrid(timeline(RUN + 10 * H));
  const load = (fhs: number[]) => new Map(fhs.map((fh) => [fh, gfsHourFromFields(decodeGrib2(gribFile(RUN, fh, BOX)))]));
  const sliceIsNaN = (g: WeatherGrid, t: number) => {
    const n = g.lats.length * g.lngs.length;
    return g.windKph.subarray(t * n, (t + 1) * n).every((v) => v !== v);
  };
  const ON = [41, -122.5] as const; // a corridor node

  it('builds an hourly axis and converts units', () => {
    const g = assembleNoaaGrid(layout, RUN, load([4, 5, 6, 7, 8]), RUN + 4 * H, RUN + 8 * H);
    expect(g.timesUtcMs).toEqual([4, 5, 6, 7, 8].map((h) => RUN + h * H));
    expect(g.stepDeg).toBe(0.25);
    expect(g.cellCount).toBe(layout.cellCount);
    // wind from the west at 16 m/s at f006: u = +57.6 km/h (eastward motion), v = 0
    expect(sampleGrid(g, 'windU', ...ON, RUN + 6 * H)).toBeCloseTo(57.6, 2);
    expect(sampleGrid(g, 'windV', ...ON, RUN + 6 * H)).toBeCloseTo(0, 2);
    expect(sampleGrid(g, 'windKph', ...ON, RUN + 6 * H)).toBeCloseTo(57.6, 2);
    expect(sampleGrid(g, 'gustKph', ...ON, RUN + 6 * H)).toBeCloseTo(86.4, 2);
    expect(sampleGrid(g, 'tempC', ...ON, RUN + 6 * H)).toBeCloseTo(281.2 - 273.15, 2); // lat index 12
    expect(sampleGrid(g, 'precipMm', ...ON, RUN + 6 * H)).toBeCloseTo(2, 2); // from the averages, not the 5 mm/h instantaneous
    expect(sampleGrid(g, 'windKph', ...ON, RUN + 6.5 * H)).toBeCloseTo(59.4, 2); // renderer interpolates between hours
    expect(g.meta.modelRunUtcMs).toBe(RUN);
    expect(g.meta.source).toBe('NOAA GFS 0.25°, run Nov 14 00Z, 1 h frames');
    expect(g.meta.attribution).toBe('NOAA/NCEP GFS');
    expect([g.meta.coverageStartUtcMs, g.meta.coverageEndUtcMs]).toEqual([RUN + 4 * H, RUN + 8 * H]);
  });

  it('fills the whole box, corner to corner', () => {
    const g = assembleNoaaGrid(layout, RUN, load([4, 5]), RUN + 4 * H, RUN + 5 * H);
    expect(g.windKph.every((v) => v === v)).toBe(true);
    expect(g.cellCount).toBe(g.lats.length * g.lngs.length);
    expect(sampleGrid(g, 'gustKph', 38, -125, RUN + 4 * H)).toBeCloseTo(14 * 1.5 * 3.6, 1);
    expect(sampleGrid(g, 'gustKph', 44, -120, RUN + 4 * H)).toBeCloseTo(14 * 1.5 * 3.6, 1);
    expect(sampleGrid(g, 'gustKph', 44.1, -120, RUN + 4 * H)).toBeNaN(); // outside the box
  });

  it('leaves nodes outside the corridor NaN when a corridor is asked for', () => {
    const band = planNoaaGrid(timeline(RUN + 10 * H), { corridorKm: 120 });
    const g = assembleNoaaGrid(band, RUN, load([4, 5]), RUN + 4 * H, RUN + 5 * H);
    const n = g.lats.length * g.lngs.length;
    for (let k = 0; k < n; k++) expect(Number.isNaN(g.windKph[k])).toBe(band.mask[k] === 0);
    expect(sampleGrid(g, 'gustKph', 41, -120.5, RUN + 4 * H)).toBeNaN();
    expect(g.cellCount).toBeLessThan(n);
  });

  it('leaves a missing hour NaN, and hours before the run, without clamping', () => {
    const g = assembleNoaaGrid(layout, RUN, load([0, 1, 2, 4]), RUN - 2 * H, RUN + 5 * H, 1, '1 of 6 frames failed (HTTP 500)');
    expect(g.timesUtcMs).toHaveLength(8);
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((t) => sliceIsNaN(g, t))).toEqual([true, true, false, false, false, true, false, true]);
    expect(g.meta.coverageStartUtcMs).toBe(RUN);
    expect(g.meta.coverageEndUtcMs).toBe(RUN + 4 * H);
    expect(g.meta.source).toBe('NOAA GFS 0.25°, run Nov 14 00Z, 1 h frames. 1 of 6 frames failed (HTTP 500)');
    // f004 without f003: precipitation falls back to the bucket average, still 2 mm/h here
    expect(sampleGrid(g, 'precipMm', ...ON, RUN + 4 * H)).toBeCloseTo(2, 2);
    // f000 has only the instantaneous rate
    expect(sampleGrid(g, 'precipMm', ...ON, RUN)).toBeCloseTo(5, 2);
  });

  it('fills the two hours between 3-hourly steps beyond f120 by interpolation, but not across a missing step', () => {
    const g = assembleNoaaGrid(layout, RUN, load([119, 120, 123, 126, 132]), RUN + 119 * H, RUN + 132 * H);
    const wind = (fh: number) => sampleGrid(g, 'windU', ...ON, RUN + fh * H);
    expect(wind(120)).toBeCloseTo(130 * 3.6, 1);
    expect(wind(123)).toBeCloseTo(133 * 3.6, 1);
    expect(wind(121)).toBeCloseTo(131 * 3.6, 1);
    expect(wind(122)).toBeCloseTo(132 * 3.6, 1);
    expect(wind(125)).toBeCloseTo(135 * 3.6, 1);
    expect(sampleGrid(g, 'precipMm', ...ON, RUN + 121 * H)).toBeCloseTo(2, 2);
    // f129 is missing: 127..131 stay empty
    expect([127, 128, 129, 130, 131].every((fh) => sliceIsNaN(g, fh - 119))).toBe(true);
    expect(sliceIsNaN(g, 132 - 119)).toBe(false);
  });

  it('builds a coarser regular axis on multiples of the step, with precipitation averaged since the previous frame', () => {
    // window 04:00 .. 17:00 at a 3 h step: frames f006, f009, f012, f015 (f004 and f017 are not multiples of 3)
    const g = assembleNoaaGrid(layout, RUN, load([6, 9, 15]), RUN + 4 * H, RUN + 17 * H, 3);
    expect(g.timesUtcMs).toEqual([6, 9, 12, 15].map((h) => RUN + h * H));
    expect(sampleGrid(g, 'windU', ...ON, RUN + 9 * H)).toBeCloseTo(19 * 3.6, 1);
    expect(sampleGrid(g, 'windU', ...ON, RUN + 7.5 * H)).toBeCloseTo(17.5 * 3.6, 1); // sampler interpolates between frames
    expect(sampleGrid(g, 'precipMm', ...ON, RUN + 8 * H)).toBeCloseTo(2, 2);
    expect(sampleGrid(g, 'windU', ...ON, RUN + 12 * H)).toBeNaN(); // the f012 frame did not load
    expect(sampleGrid(g, 'windU', ...ON, RUN + 5 * H)).toBeNaN(); // before the first frame
    expect(g.meta.source).toBe('NOAA GFS 0.25°, run Nov 14 00Z, 3 h frames. 1 of 4 frames missing');
  });

  it('thins with the layout stride', () => {
    const thin = planNoaaGrid(timeline(RUN + 10 * H), { maxCells: Math.floor(layout.cellCount / 2) });
    const g = assembleNoaaGrid(thin, RUN, load([4]), RUN + 4 * H, RUN + 4 * H);
    expect(g.stepDeg).toBe(0.5);
    expect(sampleGrid(g, 'tempC', 41, -122.5, RUN + 4 * H)).toBeCloseTo(281.2 - 273.15, 2); // same model point as before
    expect(g.meta.source).toBe('NOAA GFS 0.25° thinned to 0.5°, run Nov 14 00Z, 1 h frames');
  });
});

describe('fetchNoaaWeatherGrid', () => {
  let calls: { run: string; fh: number }[];
  /** Which files "exist": by default every model step of the runs in `published`. */
  let published: Set<string>;
  let failing: Set<number>;

  beforeEach(() => {
    calls = [];
    failing = new Set();
    published = new Set(['20261114/00', '20261113/18']);
    clearNoaaGridCache();
    setNoaaBaseUrl('/api/noaa');
    setNoaaRequestPacing(0, 0);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(RUN + 5 * H); // 05:00Z: the 00Z run is the newest candidate
    vi.stubGlobal('fetch', async (url: string) => {
      const q = new URL(url, 'http://x').searchParams;
      const m = /gfs\.(\d{8})\/(\d\d)\/atmos/.exec(q.get('dir') ?? '')!;
      const fh = Number(/\.f(\d{3})$/.exec(q.get('file') ?? '')![1]);
      const run = `${m[1]}/${m[2]}`;
      calls.push({ run, fh });
      if (!published.has(run)) return new Response('not found', { status: 404 });
      if (failing.has(fh)) return new Response('oops', { status: 500 });
      const runMs = Date.UTC(+m[1].slice(0, 4), +m[1].slice(4, 6) - 1, +m[1].slice(6), +m[2]);
      const box = { south: +q.get('bottomlat')!, north: +q.get('toplat')!, west: +q.get('leftlon')!, east: +q.get('rightlon')! };
      return new Response(gribFile(runMs, fh, box) as BodyInit, { status: 200 });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('loads hourly frames from the newest run when the window fits in 16 files', async () => {
    const tl = timeline(RUN + 10 * H, 2); // window 04:00 .. 18:00Z = f004 .. f018, 15 files
    const g = await fetchNoaaWeatherGrid(tl);
    expect(g.timesUtcMs[0]).toBe(RUN + 4 * H);
    expect(g.timesUtcMs).toHaveLength(15);
    expect(calls.every((c) => c.run === '20261114/00')).toBe(true);
    expect(calls.map((c) => c.fh)).toEqual([18, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]); // the probe is the last frame
    expect(g.meta.modelRunUtcMs).toBe(RUN);
    expect(g.windKph.some((v) => v === v)).toBe(true);
    expect(g.meta.source).toBe('NOAA GFS 0.25°, run Nov 14 00Z, 1 h frames');
    // a second call, departure moved by an hour, reuses the decoded files
    calls = [];
    const g2 = await fetchNoaaWeatherGrid(timeline(RUN + 11 * H, 2));
    expect(calls.map((c) => c.fh)).toEqual([19]);
    expect(g2.timesUtcMs[0]).toBe(RUN + 5 * H);
  });

  it('reports progress per file, and all at once when the files are already decoded', async () => {
    const seen: [number, number][] = [];
    await fetchNoaaWeatherGrid(timeline(RUN + 10 * H, 2), undefined, undefined, (d, t) => seen.push([d, t]));
    expect(seen[0]).toEqual([1, 15]); // the probe frame is already in hand when the plan is known
    expect(seen[seen.length - 1]).toEqual([15, 15]);
    expect(seen.every(([d], i) => i === 0 || d >= seen[i - 1][0])).toBe(true);
    const again: [number, number][] = [];
    await fetchNoaaWeatherGrid(timeline(RUN + 10 * H, 2), undefined, undefined, (d, t) => again.push([d, t]));
    expect(again).toEqual([[15, 15]]);
  });

  it('widens the frame step to stay within 16 files', async () => {
    const day = await fetchNoaaWeatherGrid(timeline(RUN + 10 * H, 24)); // f004 .. f040: 37 hourly files
    expect(calls.map((c) => c.fh).sort((a, b) => a - b)).toEqual([6, 9, 12, 15, 18, 21, 24, 27, 30, 33, 36, 39]);
    expect(day.timesUtcMs).toEqual([6, 9, 12, 15, 18, 21, 24, 27, 30, 33, 36, 39].map((h) => RUN + h * H));
    expect(day.meta.source).toContain('3 h frames');
    calls = [];
    clearNoaaGridCache();
    const short = await fetchNoaaWeatherGrid(timeline(RUN + 10 * H, 4)); // f004 .. f020: 17 hourly files
    expect(calls.map((c) => c.fh).sort((a, b) => a - b)).toEqual([4, 6, 8, 10, 12, 14, 16, 18, 20]);
    expect(short.meta.source).toContain('2 h frames');
  });

  it('falls back to the previous run when the newest is not published yet', async () => {
    published = new Set(['20261113/18']);
    const g = await fetchNoaaWeatherGrid(timeline(RUN + 10 * H, 2));
    expect(calls[0]).toEqual({ run: '20261114/00', fh: 18 });
    expect(calls[1]).toEqual({ run: '20261113/18', fh: 24 }); // same valid time, 6 h older run
    expect(calls.slice(1).every((c) => c.run === '20261113/18')).toBe(true);
    expect(g.meta.modelRunUtcMs).toBe(RUN - 6 * H);
    expect(g.meta.source).toContain('run Nov 13 18Z');
    expect(g.windKph.some((v) => v === v)).toBe(true);
  });

  const emptyFrames = (g: WeatherGrid) => {
    const n = g.lats.length * g.lngs.length;
    return g.timesUtcMs.map((t, i) => (g.windKph.subarray(i * n, (i + 1) * n).every((v) => v !== v) ? (t - RUN) / H : -1)).filter((x) => x >= 0);
  };

  it('retries a failed frame once, then carries on without it', async () => {
    failing = new Set([7]);
    const g = await fetchNoaaWeatherGrid(timeline(RUN + 10 * H, 2));
    expect(calls.filter((c) => c.fh === 7)).toHaveLength(2);
    expect(emptyFrames(g)).toEqual([7]);
    expect(g.meta.source).toContain('1 of 15 frames failed (HTTP 500)');
    expect(calls).toHaveLength(16);
  });

  it('stops asking when NOMADS keeps refusing, and returns what it has', async () => {
    failing = new Set([6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
    const g = await fetchNoaaWeatherGrid(timeline(RUN + 10 * H, 2));
    expect(emptyFrames(g)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect(g.meta.source).toContain('12 of 15 frames failed (stopped: HTTP 500)');
    // probe + f004, f005, then two refused frames with one retry each (a third may already be in flight)
    expect(calls.length).toBeLessThanOrEqual(9);
    expect(calls.some((c) => c.fh >= 10 && c.fh <= 17)).toBe(false);
  });

  it('rejects clearly when nothing can be loaded, and with AbortError on abort', async () => {
    published = new Set();
    await expect(fetchNoaaWeatherGrid(timeline(RUN + 10 * H, 2))).rejects.toThrow(/NOAA GFS grid unavailable: run 20261113 12Z is not published that far yet/);
    expect(calls).toHaveLength(3); // three runs probed once each: a 404 is not retried

    published = new Set(['20261114/00']);
    failing = new Set([18]);
    clearNoaaGridCache();
    calls = [];
    await expect(fetchNoaaWeatherGrid(timeline(RUN + 10 * H, 2))).rejects.toThrow(/NOAA GFS grid unavailable: NOMADS did not answer \(HTTP 500\)/);
    expect(calls).toHaveLength(2); // one retry, and a failing host is not asked for older runs

    await expect(fetchNoaaWeatherGrid(timeline(RUN + 30 * 24 * H))).rejects.toThrow(/outside the 16-day GFS forecast range/);

    const c = new AbortController();
    c.abort();
    await expect(fetchNoaaWeatherGrid(timeline(RUN + 10 * H), undefined, c.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});
