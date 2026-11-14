import { describe, expect, it } from 'vitest';
import { wxAtTime } from './evaluate';
import { assessHazard } from './hazards';
import { nwsWeatherCode, parseIsoDurationMs, parseNwsGridpoint, parseValidTime } from './nws';
import { wmoLabel } from '../format';

const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 13, 18);
const at = (h: number, dur: string) => `${new Date(T0 + h * H).toISOString().replace('.000Z', '+00:00')}/${dur}`;
const item = (coverage: string | null, weather: string | null, intensity: string | null = null) => ({ coverage, weather, intensity, visibility: { unitCode: 'wmoUnit:km', value: null }, attributes: [] });

describe('NWS time parsing', () => {
  it('parses ISO durations and validTime intervals', () => {
    expect(parseIsoDurationMs('PT1H')).toBe(H);
    expect(parseIsoDurationMs('PT6H')).toBe(6 * H);
    expect(parseIsoDurationMs('P1D')).toBe(24 * H);
    expect(parseIsoDurationMs('P7DT7H')).toBe(175 * H);
    expect(parseIsoDurationMs('PT30M')).toBe(H / 2);
    expect(parseIsoDurationMs('P')).toBeNaN();
    expect(parseIsoDurationMs('6 hours')).toBeNaN();
    expect(parseValidTime('2026-11-13T18:00:00+00:00/PT6H')).toEqual([T0, T0 + 6 * H]);
    expect(parseValidTime('2026-11-13T10:00:00-08:00/PT1H')).toEqual([T0, T0 + H]); // offsets honoured
    expect(parseValidTime('garbage')).toBeNull();
    expect(parseValidTime(undefined)).toBeNull();
  });
});

describe('parseNwsGridpoint', () => {
  const props = {
    updateTime: '2026-11-14T00:16:37+00:00',
    temperature: { uom: 'wmoUnit:degC', values: [{ validTime: at(0, 'PT1H'), value: 10.5 }, { validTime: at(1, 'PT2H'), value: 9 }, { validTime: at(3, 'PT1H'), value: null }] },
    windSpeed: { uom: 'wmoUnit:km_h-1', values: [{ validTime: at(0, 'PT1H'), value: 33.336 }, { validTime: at(1, 'PT3H'), value: 40 }] },
    windGust: { uom: 'wmoUnit:m_s-1', values: [{ validTime: at(0, 'PT4H'), value: 20 }] },
    windDirection: { uom: 'wmoUnit:degree_(angle)', values: [{ validTime: at(0, 'PT2H'), value: 160 }] },
    probabilityOfPrecipitation: { uom: 'wmoUnit:percent', values: [{ validTime: at(0, 'PT6H'), value: 96 }] },
    quantitativePrecipitation: { uom: 'wmoUnit:mm', values: [{ validTime: at(0, 'PT6H'), value: 12 }, { validTime: at(6, 'PT6H'), value: 0 }] },
    snowfallAmount: { uom: 'wmoUnit:mm', values: [{ validTime: at(0, 'PT6H'), value: 60 }] },
    visibility: { uom: 'wmoUnit:furlong', values: [{ validTime: at(0, 'PT6H'), value: 5 }] },
    skyCover: { uom: 'wmoUnit:percent', values: [{ validTime: at(0, 'PT3H'), value: 100 }, { validTime: at(3, 'PT9H'), value: 10 }] },
    weather: { values: [{ validTime: at(0, 'PT2H'), value: [item('definite', 'rain', 'moderate')] }, { validTime: at(2, 'PT2H'), value: [item(null, null)] }] },
  };
  const s = parseNwsGridpoint(props)!;

  it('builds an hourly UTC axis over all layers', () => {
    expect(s.timesUtcMs[0]).toBe(T0);
    expect(s.timesUtcMs).toHaveLength(13); // 18:00 .. 06:00, the end of the last 6 h bucket
    expect(s.timesUtcMs[12]).toBe(T0 + 12 * H);
  });

  it('repeats instantaneous values across their interval and leaves gaps null', () => {
    expect(s.tempC.slice(0, 5)).toEqual([10.5, 9, 9, null, null]); // explicit null value and uncovered hours stay null
    expect(s.windKph.slice(0, 5)).toEqual([33.336, 40, 40, 40, null]);
    expect(s.windDirDeg.slice(0, 3)).toEqual([160, 160, null]);
    expect(s.precipProbPct.slice(0, 7)).toEqual([96, 96, 96, 96, 96, 96, null]);
  });

  it('converts units, and nulls a layer whose unit it does not know', () => {
    expect(s.gustKph.slice(0, 5)).toEqual([72, 72, 72, 72, null]); // 20 m/s
    expect(s.visibilityM.every((v) => v === null)).toBe(true);
    const f = parseNwsGridpoint({ temperature: { uom: 'wmoUnit:degF', values: [{ validTime: at(0, 'PT1H'), value: 50 }] } })!;
    expect(f.tempC[0]).toBeCloseTo(10);
    const kt = parseNwsGridpoint({ windSpeed: { uom: 'wmoUnit:kn', values: [{ validTime: at(0, 'PT1H'), value: 10 }] } })!;
    expect(kt.windKph[0]).toBeCloseTo(18.52);
  });

  it('spreads 6 h totals evenly, stored at the end of each hour', () => {
    // 12 mm over 18:00-00:00 -> 2 mm for the hours ending 19:00 .. 00:00; 18:00 itself belongs to the previous bucket
    expect(s.precipMm.slice(0, 8)).toEqual([null, 2, 2, 2, 2, 2, 2, 0]);
    expect(s.precipMm[12]).toBe(0);
    expect(s.precipMm.slice(1, 7).reduce((a, b) => a! + b!, 0)).toBe(12);
    // 60 mm of snow depth = 6 cm over 6 h = 1 cm per hour
    expect(s.snowfallCm.slice(0, 8)).toEqual([null, 1, 1, 1, 1, 1, 1, null]);
  });

  it('derives weather codes from weather, falling back to sky cover', () => {
    expect(s.weatherCode.slice(0, 5)).toEqual([63, 63, 3, 0, 0]); // moderate rain, then overcast, then clear
    expect(s.weatherCode[12]).toBeNull(); // neither weather nor sky cover out here
    expect(wmoLabel(s.weatherCode[0])).toBe('Rain');
  });

  it('works with the pure evaluators and returns null for an empty gridpoint', () => {
    const wx = wxAtTime(s, T0 + 1 * H)!;
    expect(wx).toMatchObject({ tempC: 9, windKph: 40, gustKph: 72, windDirDeg: 160, precipMm: 2, snowfallCm: 1, visibilityM: null });
    expect(assessHazard(wx, null).level).toBe(3); // 45 mph gusts
    expect(wxAtTime(s, T0 + 20 * H)).toBeNull();
    expect(parseNwsGridpoint({})).toBeNull();
    expect(parseNwsGridpoint({ skyCover: { uom: 'wmoUnit:percent', values: [{ validTime: at(0, 'PT1H'), value: 5 }] } })).toBeNull();
  });
});

describe('nwsWeatherCode', () => {
  it('maps expected weather to WMO families the hazard rules understand', () => {
    expect(nwsWeatherCode([item('likely', 'rain', 'light')], 90)).toBe(61);
    expect(nwsWeatherCode([item('definite', 'rain', 'heavy')], 90)).toBe(65);
    expect(nwsWeatherCode([item('likely', 'rain_showers', 'moderate')], 90)).toBe(81);
    expect(nwsWeatherCode([item('likely', 'snow', 'light')], 90)).toBe(71);
    expect(nwsWeatherCode([item('definite', 'snow_showers', 'heavy')], 90)).toBe(86);
    expect(nwsWeatherCode([item('areas', 'fog')], 90)).toBe(45);
    expect(nwsWeatherCode([item('patchy', 'freezing_fog')], 90)).toBe(48);
    expect(nwsWeatherCode([item('likely', 'freezing_rain', 'light')], 90)).toBe(66);
    expect(nwsWeatherCode([item('scattered', 'thunderstorms')], 90)).toBe(95);
    expect(wmoLabel(nwsWeatherCode([item('likely', 'freezing_rain')], null))).toBe('Freezing rain');
    expect(wmoLabel(nwsWeatherCode([item('numerous', 'thunderstorms')], null))).toBe('Thunderstorm');
    expect(wmoLabel(nwsWeatherCode([item('areas', 'fog')], null))).toBe('Fog');
  });

  it('takes the most hazardous of several, and ignores mere chances', () => {
    expect(nwsWeatherCode([item('likely', 'rain', 'light'), item('likely', 'freezing_rain', 'light'), item('areas', 'fog')], 90)).toBe(66);
    expect(nwsWeatherCode([item('likely', 'rain', 'light'), item('likely', 'snow', 'light')], 90)).toBe(71);
    expect(nwsWeatherCode([item('slight_chance', 'freezing_rain', 'light')], 100)).toBe(3);
    expect(nwsWeatherCode([item('chance', 'thunderstorms'), item('likely', 'rain', 'light')], 100)).toBe(61);
    expect(nwsWeatherCode([item('chance', 'snow', 'light')], 30)).toBe(1);
  });

  it('falls back to sky cover, or null when nothing is known', () => {
    expect(nwsWeatherCode([], 10)).toBe(0);
    expect(nwsWeatherCode([item(null, null)], 60)).toBe(2);
    expect(nwsWeatherCode(null, 95)).toBe(3);
    expect(nwsWeatherCode(null, null)).toBeNull();
    expect(nwsWeatherCode([item('chance', 'rain', 'light')], null)).toBeNull();
  });
});
