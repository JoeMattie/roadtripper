// Builds public/data/us-towns.json from GeoNames' cities500.txt (places with 500+ people).
//
//   curl -O https://download.geonames.org/export/dump/cities500.zip && unzip cities500.zip
//   node scripts/build-towns.mjs path/to/cities500.txt
//
// Output: [[name, lat, lng, population], ...] for US populated places, sorted by longitude.
// GeoNames data is CC BY 4.0 (https://www.geonames.org/).
import { readFileSync, writeFileSync } from 'node:fs';

const src = process.argv[2];
if (!src) {
  console.error('usage: node scripts/build-towns.mjs cities500.txt');
  process.exit(1);
}
// Populated places, without sections of a city (PPLX), historical, abandoned or destroyed ones.
const SKIP = new Set(['PPLX', 'PPLH', 'PPLQ', 'PPLW', 'PPLCH']);
const rows = [];
for (const line of readFileSync(src, 'utf8').split('\n')) {
  const f = line.split('\t');
  if (f.length < 15 || f[8] !== 'US' || f[6] !== 'P' || SKIP.has(f[7])) continue;
  const pop = Number(f[14]);
  if (!Number.isFinite(pop)) continue;
  rows.push([f[1], Number(Number(f[4]).toFixed(3)), Number(Number(f[5]).toFixed(3)), pop]);
}
rows.sort((a, b) => a[2] - b[2]);
writeFileSync(new URL('../public/data/us-towns.json', import.meta.url), JSON.stringify(rows));
console.log(`${rows.length} places`);
