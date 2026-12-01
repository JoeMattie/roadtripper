import { describe, expect, it } from 'vitest';
import type { LngLat } from '../types';
import { matchTowns } from './towns';

// A straight road north along 122 W from 40 N, a point every 500 m for 100 km.
const coords: LngLat[] = [];
const distM: number[] = [];
for (let i = 0; i <= 200; i++) {
  coords.push([-122, 40 + (i * 500) / 111_195]);
  distM.push(i * 500);
}

describe('matchTowns', () => {
  it('keeps towns near the road, measured along it, in order', () => {
    const towns = matchTowns(
      [
        { name: 'Later', population: 3000, lat: 40.7, lng: -122.02 }, // about 78 km along, 1.7 km off
        { name: 'Sooner', population: 900, lat: 40.1, lng: -121.99 }, // about 11 km along, under 1 km off
        { name: 'Far off', population: 50000, lat: 40.5, lng: -121.8 }, // 17 km east
        { name: 'Elsewhere', population: 1000, lat: 34, lng: -118 },
      ],
      { coords, distM },
    );
    expect(towns.map((t) => t.name)).toEqual(['Sooner', 'Later']);
    expect(towns[0].distM).toBeCloseTo(11_000, -3);
    expect(towns[1].distM).toBeCloseTo(78_000, -3);
    expect(towns[1].offRouteM).toBeGreaterThan(1500);
    expect(towns[1].offRouteM).toBeLessThan(2000);
    expect(towns[0].population).toBe(900);
  });

  it('returns nothing for an empty route', () => {
    expect(matchTowns([{ name: 'A', population: 1, lat: 40, lng: -122 }], { coords: [], distM: [] })).toEqual([]);
  });
});
