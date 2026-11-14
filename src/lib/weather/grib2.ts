/**
 * Minimal GRIB edition 2 decoder. Pure TypeScript, no dependencies, runs in the browser and Node.
 *
 * Scope (what NOAA NOMADS serves for GFS 0.25 degree surface fields, checked against real files):
 *  - several concatenated messages per file, and repeated sections 3 to 7 inside one message
 *  - grid definition template 3.0 (regular lat/lon), all four scanning-mode flags
 *  - product definition templates 4.0 (instantaneous) and 4.8 (accumulated / averaged)
 *  - bitmap section (indicator 0 = present, 254 = reuse previous, 255 = none)
 *  - data representation templates
 *      5.0  simple packing            (what the GRIB filter sends for a SUBREGION request)
 *      5.2  complex packing           (not sent by NOMADS for these fields; checked on ecCodes-encoded data)
 *      5.3  complex packing + spatial differencing, orders 1 and 2, missing-value management 0/1/2
 *           (what full-globe GFS files use)
 * Anything else (JPEG 2000 5.40, PNG 5.41, Lambert grids 3.30, ensemble templates, ...) throws a
 * GribError that names the template. Nothing is silently approximated.
 *
 * Every value of every message was compared with ECMWF ecCodes on real NOMADS files (two subregion
 * files and one full-globe file); see grib2.test.ts for the fixture assertions.
 */

export interface GribMessage {
  discipline: number; // section 0
  category: number; // section 4 parameter category
  parameter: number; // section 4 parameter number
  /** Short name when recognised: 'UGRD' | 'VGRD' | 'GUST' | 'PRATE' | 'APCP' | 'TMP' | ..., else `${discipline}.${category}.${parameter}`. */
  name: string;
  levelType: number; // first fixed surface type (1 = surface, 103 = height above ground)
  levelValue: number; // scaled value, e.g. 10 for 10 m, 2 for 2 m
  refTimeUtcMs: number; // model run / reference time
  /** Forecast time in hours (end of interval for accumulated/averaged products). */
  forecastHours: number;
  /** For statistically processed products (PDT 4.8): interval start in forecast hours; otherwise null. */
  intervalStartHours: number | null;
  validUtcMs: number; // refTime + forecastHours
  nx: number;
  ny: number;
  /** Normalised axes: ascending latitude (south to north) and ascending longitude in -180..180. */
  lats: number[]; // length ny
  lngs: number[]; // length nx
  /** Row-major on the normalised axes: values[latIdx * nx + lngIdx]. NaN where the bitmap marks missing. Native units as encoded (m/s, K, kg m-2 s-1, kg m-2). */
  values: Float32Array;

  /* Optional additions (not part of the original contract). */
  /** PDT 4.8 only: code table 4.10 statistical process (0 = average, 1 = accumulation, 2 = maximum, ...). */
  statisticalProcess?: number | null;
  /** Product definition template number (0 or 8). */
  productTemplate?: number;
  /** Data representation template number the values were packed with (0, 2 or 3). */
  dataTemplate?: number;
  /** Aliases: `number` = parameter, `ni` = nx, `nj` = ny. */
  number?: number;
  ni?: number;
  nj?: number;
  /** PDT 4.8 only: statistical process and interval length (forecastHours - intervalStartHours). */
  stat?: { process: number; lengthHours: number } | null;
}

/** Alias kept for code written against the earlier name. NOTE: forecastHours is the END of an interval. */
export type GribField = GribMessage;

export class GribError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GribError';
  }
}

/* ------------------------------------------------------------- byte helpers */

const u16 = (b: Uint8Array, o: number): number => (b[o] << 8) | b[o + 1];
const u32 = (b: Uint8Array, o: number): number => b[o] * 0x1000000 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);

/** GRIB2 signed integers are sign-and-magnitude: the top bit is the sign. */
function signMag(b: Uint8Array, o: number, octets: number): number {
  let v = b[o] & 0x7f;
  for (let i = 1; i < octets; i++) v = v * 256 + b[o + i];
  return b[o] & 0x80 ? -v : v;
}

/** Unsigned big-endian integer of `n` bits (0..32) starting at absolute bit position `pos`. */
function readBits(b: Uint8Array, pos: number, n: number): number {
  let v = 0;
  let p = pos;
  let rem = n;
  while (rem > 0) {
    const off = p & 7;
    const take = rem < 8 - off ? rem : 8 - off;
    v = v * (1 << take) + ((b[p >>> 3] >>> (8 - off - take)) & ((1 << take) - 1));
    p += take;
    rem -= take;
  }
  return v;
}

/* ------------------------------------------------------------------ tables */

const NAMES: Record<string, string> = {
  '0.0.0': 'TMP',
  '0.0.4': 'TMAX',
  '0.0.5': 'TMIN',
  '0.0.6': 'DPT',
  '0.1.0': 'SPFH',
  '0.1.1': 'RH',
  '0.1.7': 'PRATE',
  '0.1.8': 'APCP',
  '0.1.10': 'ACPCP',
  '0.1.11': 'SNOD',
  '0.1.13': 'WEASD',
  '0.1.29': 'ASNOW',
  '0.1.192': 'CRAIN',
  '0.1.193': 'CFRZR',
  '0.1.194': 'CICEP',
  '0.1.195': 'CSNOW',
  '0.1.196': 'CPRAT',
  '0.2.0': 'WDIR',
  '0.2.1': 'WIND',
  '0.2.2': 'UGRD',
  '0.2.3': 'VGRD',
  '0.2.22': 'GUST',
  '0.3.0': 'PRES',
  '0.3.1': 'PRMSL',
  '0.3.5': 'HGT',
  '0.6.1': 'TCDC',
  '0.7.6': 'CAPE',
  '0.16.196': 'REFC',
  '0.19.0': 'VIS',
};

/** Code table 4.4: indicator of unit of time range -> hours. */
function unitHours(unit: number): number {
  switch (unit) {
    case 0:
      return 1 / 60;
    case 1:
      return 1;
    case 2:
      return 24;
    case 10:
      return 3;
    case 11:
      return 6;
    case 12:
      return 12;
    case 13:
      return 1 / 3600;
    default:
      throw new GribError(`GRIB2: unsupported time unit (code table 4.4 value ${unit})`);
  }
}

/* --------------------------------------------------------------- sections */

interface Grid {
  nx: number;
  ny: number;
  npts: number;
  lats: number[];
  lngs: number[];
  /** For each normalised row / column, the index of that row / column in scan order. */
  rowSrc: Int32Array;
  colSrc: Int32Array;
  /** Bit 3 of the scanning mode: adjacent points in the j direction are consecutive. */
  jConsecutive: boolean;
  /** Bit 4: adjacent rows scan in opposite directions. */
  boustrophedon: boolean;
  /** True when scan order already equals the normalised order. */
  identity: boolean;
}

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

function parseGrid(b: Uint8Array, s: number, len: number): Grid {
  const template = u16(b, s + 12);
  if (b[s + 10] !== 0) throw new GribError('GRIB2: quasi-regular (reduced) grids are not supported');
  if (template !== 0) {
    throw new GribError(
      `GRIB2: unsupported grid definition template 3.${template}${template === 30 ? ' (Lambert conformal)' : ''}; only 3.0 (regular lat/lon) is supported`,
    );
  }
  if (len < 72) throw new GribError('GRIB2: grid definition section is too short for template 3.0');
  const npts = u32(b, s + 6);
  const nx = u32(b, s + 30);
  const ny = u32(b, s + 34);
  if (nx < 1 || ny < 1 || nx * ny !== npts) throw new GribError(`GRIB2: grid is ${nx} x ${ny} but declares ${npts} points`);

  const basicAngle = u32(b, s + 38);
  const subdivisions = u32(b, s + 42);
  const unit =
    basicAngle !== 0 && basicAngle !== 0xffffffff && subdivisions !== 0 && subdivisions !== 0xffffffff
      ? basicAngle / subdivisions
      : 1e-6;
  const la1 = signMag(b, s + 46, 4) * unit;
  const lo1 = signMag(b, s + 50, 4) * unit;
  const la2 = signMag(b, s + 55, 4) * unit;
  const lo2 = signMag(b, s + 59, 4) * unit;
  const di = u32(b, s + 63) * unit;
  const dj = u32(b, s + 67) * unit;
  const scan = b[s + 71];
  const iNegative = (scan & 0x80) !== 0;
  const jPositive = (scan & 0x40) !== 0;

  // Latitude of scan row j. The end points are more precise than Dj, so prefer them.
  const dLat = ny > 1 ? (la2 - la1) / (ny - 1) : 0;
  if (ny > 1 && dLat === 0) throw new GribError('GRIB2: first and last latitude are equal');
  if (ny > 1 && dj > 0 && Math.abs(Math.abs(dLat) - dj) > dj * 0.01) {
    throw new GribError('GRIB2: latitude increment does not match the first and last latitude');
  }
  if (ny > 1 && dLat > 0 !== jPositive) throw new GribError('GRIB2: scanning mode disagrees with the latitude order');

  // Longitude of scan column i. Longitudes are 0..360 and may wrap through 0 going east.
  let span = iNegative ? lo1 - lo2 : lo2 - lo1;
  span = ((span % 360) + 360) % 360;
  let dLon = nx > 1 ? span / (nx - 1) : 0;
  if (nx > 1 && span === 0 && di > 0) dLon = di; // first == last: trust the increment
  if (nx > 1 && dLon === 0) throw new GribError('GRIB2: first and last longitude are equal');
  if (nx > 1 && di > 0 && Math.abs(dLon - di) > di * 0.01) {
    throw new GribError('GRIB2: longitude increment does not match the first and last longitude');
  }
  if (iNegative) dLon = -dLon;

  const scanLats = new Array<number>(ny);
  for (let j = 0; j < ny; j++) scanLats[j] = round6(la1 + j * dLat);
  const scanLngs = new Array<number>(nx);
  for (let i = 0; i < nx; i++) {
    const lng = lo1 + i * dLon;
    scanLngs[i] = round6(((((lng + 180) % 360) + 360) % 360) - 180); // -180 <= lng < 180
  }

  const rowSrc = new Int32Array(ny);
  const latAscending = ny < 2 || scanLats[1] > scanLats[0];
  for (let j = 0; j < ny; j++) rowSrc[j] = latAscending ? j : ny - 1 - j;

  // After normalising 0..360 to -180..180 the columns may need rotating (global grids) or reversing.
  const colSrc = new Int32Array(nx);
  for (let i = 0; i < nx; i++) colSrc[i] = i;
  let lngSorted = true;
  for (let i = 1; i < nx; i++) if (scanLngs[i] <= scanLngs[i - 1]) lngSorted = false;
  if (!lngSorted) colSrc.sort((a, c) => scanLngs[a] - scanLngs[c]);

  const lats = new Array<number>(ny);
  for (let j = 0; j < ny; j++) lats[j] = scanLats[rowSrc[j]];
  const lngs = new Array<number>(nx);
  for (let i = 0; i < nx; i++) lngs[i] = scanLngs[colSrc[i]];

  const jConsecutive = (scan & 0x20) !== 0;
  const boustrophedon = (scan & 0x10) !== 0;
  return {
    nx,
    ny,
    npts,
    lats,
    lngs,
    rowSrc,
    colSrc,
    jConsecutive,
    boustrophedon,
    identity: latAscending && lngSorted && !jConsecutive && !boustrophedon,
  };
}

interface Product {
  template: number;
  category: number;
  parameter: number;
  levelType: number;
  levelValue: number;
  /** PDT 4.0: forecast hours. PDT 4.8: start of the interval in forecast hours. */
  startHours: number;
  /** PDT 4.8: end of the overall interval as UTC ms. */
  endUtcMs: number | null;
  /** PDT 4.8: total length in hours from the first time range specification. */
  rangeHours: number | null;
  statisticalProcess: number | null;
}

function parseProduct(b: Uint8Array, s: number, len: number): Product {
  const template = u16(b, s + 7);
  if (template !== 0 && template !== 8) {
    throw new GribError(`GRIB2: unsupported product definition template 4.${template}; only 4.0 and 4.8 are supported`);
  }
  if (len < (template === 8 ? 58 : 34)) {
    throw new GribError(`GRIB2: product definition section is too short for template 4.${template}`);
  }
  const scale = b[s + 23] === 0xff ? 0 : signMag(b, s + 23, 1);
  const scaled = u32(b, s + 24) === 0xffffffff ? 0 : signMag(b, s + 24, 4);
  const product: Product = {
    template,
    category: b[s + 9],
    parameter: b[s + 10],
    levelType: b[s + 22],
    levelValue: scaled / 10 ** scale,
    startHours: signMag(b, s + 18, 4) * unitHours(b[s + 17]),
    endUtcMs: null,
    rangeHours: null,
    statisticalProcess: null,
  };
  if (template === 8) {
    product.endUtcMs = Date.UTC(u16(b, s + 34), b[s + 36] - 1, b[s + 37], b[s + 38], b[s + 39], b[s + 40]);
    const nRanges = b[s + 41];
    if (nRanges < 1 || len < 46 + nRanges * 12) throw new GribError('GRIB2: template 4.8 has no time range specification');
    product.statisticalProcess = b[s + 46];
    // The first specification is the outermost range; its length is the length of the whole interval.
    product.rangeHours = u32(b, s + 49) * unitHours(b[s + 48]);
  }
  return product;
}

interface Packing {
  template: number;
  nValues: number;
  reference: number;
  binaryScale: number; // 2^E
  decimalScale: number; // 10^-D
  nbits: number;
  /* complex packing (5.2 / 5.3) */
  missingMgmt: number;
  nGroups: number;
  widthRef: number;
  widthBits: number;
  lengthRef: number;
  lengthInc: number;
  lastLength: number;
  lengthBits: number;
  order: number;
  extraOctets: number;
}

function parsePacking(b: Uint8Array, s: number, len: number): Packing {
  const template = u16(b, s + 9);
  if (template !== 0 && template !== 2 && template !== 3) {
    const what = template === 40 ? ' (JPEG 2000)' : template === 41 ? ' (PNG)' : template === 42 ? ' (CCSDS)' : '';
    throw new GribError(
      `GRIB2: unsupported data representation template 5.${template}${what}; supported: 5.0 simple, 5.2 complex, 5.3 complex with spatial differencing`,
    );
  }
  const need = template === 0 ? 20 : template === 2 ? 47 : 49;
  if (len < need) throw new GribError(`GRIB2: data representation section is too short for template 5.${template}`);
  const p: Packing = {
    template,
    nValues: u32(b, s + 5),
    reference: new DataView(b.buffer, b.byteOffset + s + 11, 4).getFloat32(0, false),
    binaryScale: 2 ** signMag(b, s + 15, 2),
    decimalScale: 10 ** -signMag(b, s + 17, 2),
    nbits: b[s + 19],
    missingMgmt: 0,
    nGroups: 0,
    widthRef: 0,
    widthBits: 0,
    lengthRef: 0,
    lengthInc: 0,
    lastLength: 0,
    lengthBits: 0,
    order: 0,
    extraOctets: 0,
  };
  if (p.nbits > 32) throw new GribError(`GRIB2: ${p.nbits}-bit packed values are not supported`);
  if (template !== 0) {
    p.missingMgmt = b[s + 22];
    if (p.missingMgmt > 2) {
      throw new GribError(`GRIB2: unsupported missing value management ${p.missingMgmt} in template 5.${template}`);
    }
    p.nGroups = u32(b, s + 31);
    p.widthRef = b[s + 35];
    p.widthBits = b[s + 36];
    p.lengthRef = u32(b, s + 37);
    p.lengthInc = b[s + 41];
    p.lastLength = u32(b, s + 42);
    p.lengthBits = b[s + 46];
    if (template === 3) {
      p.order = b[s + 47];
      p.extraOctets = b[s + 48];
      if (p.order !== 1 && p.order !== 2) {
        throw new GribError(`GRIB2: unsupported spatial differencing order ${p.order} in template 5.3`);
      }
    }
  }
  return p;
}

/* ------------------------------------------------------------- unpacking */

const truncatedData = () => new GribError('GRIB2: data section is shorter than the packed values (truncated?)');

/** Template 5.0. Writes `p.nValues` values into `out`. */
function unpackSimple(b: Uint8Array, s: number, len: number, p: Packing, out: Float32Array): void {
  const n = p.nValues;
  const { reference, binaryScale, decimalScale, nbits } = p;
  if (nbits === 0) {
    out.fill(reference * decimalScale, 0, n);
    return;
  }
  if (Math.ceil((n * nbits) / 8) > len - 5) throw truncatedData();
  const start = (s + 5) * 8;
  if (nbits === 8) {
    for (let i = 0, o = s + 5; i < n; i++, o++) out[i] = (reference + b[o] * binaryScale) * decimalScale;
  } else if (nbits === 16) {
    for (let i = 0, o = s + 5; i < n; i++, o += 2) out[i] = (reference + ((b[o] << 8) | b[o + 1]) * binaryScale) * decimalScale;
  } else {
    for (let i = 0; i < n; i++) out[i] = (reference + readBits(b, start + i * nbits, nbits) * binaryScale) * decimalScale;
  }
}

/** Templates 5.2 and 5.3. Writes `p.nValues` values into `out` (NaN for encoded missing values). */
function unpackComplex(b: Uint8Array, s: number, len: number, p: Packing, out: Float32Array): void {
  const n = p.nValues;
  const end = (s + len) * 8;
  let pos = (s + 5) * 8;

  // 5.3: the first `order` original values and the minimum of the differences, as whole octets.
  let first1 = 0;
  let first2 = 0;
  let minDiff = 0;
  if (p.template === 3) {
    const oct = p.extraOctets;
    if (oct < 1 || oct > 4) throw new GribError(`GRIB2: unsupported spatial differencing descriptor size (${oct} octets)`);
    if (pos + (p.order + 1) * oct * 8 > end) throw truncatedData();
    let o = pos >>> 3;
    first1 = signMag(b, o, oct);
    o += oct;
    if (p.order === 2) {
      first2 = signMag(b, o, oct);
      o += oct;
    }
    minDiff = signMag(b, o, oct);
    pos = (o + oct) * 8;
  }

  const ng = p.nGroups;
  if (pos + ng * p.nbits > end) throw truncatedData();
  const refs = new Float64Array(ng);
  if (p.nbits > 0) {
    for (let g = 0; g < ng; g++, pos += p.nbits) refs[g] = readBits(b, pos, p.nbits);
  }
  pos = (pos + 7) & ~7;

  if (pos + ng * p.widthBits > end) throw truncatedData();
  const widths = new Uint8Array(ng);
  for (let g = 0; g < ng; g++) {
    const w = p.widthRef + (p.widthBits > 0 ? readBits(b, pos, p.widthBits) : 0);
    if (w > 32) throw new GribError(`GRIB2: group width of ${w} bits is not supported`);
    widths[g] = w;
    pos += p.widthBits;
  }
  pos = (pos + 7) & ~7;

  if (pos + ng * p.lengthBits > end) throw truncatedData();
  const lengths = new Int32Array(ng);
  let total = 0;
  let totalBits = 0;
  for (let g = 0; g < ng; g++) {
    const l =
      g === ng - 1 ? p.lastLength : p.lengthRef + (p.lengthBits > 0 ? readBits(b, pos, p.lengthBits) : 0) * p.lengthInc;
    lengths[g] = l;
    total += l;
    totalBits += l * widths[g];
    pos += p.lengthBits;
  }
  pos = (pos + 7) & ~7;
  if (total !== n) throw new GribError(`GRIB2: complex packing groups hold ${total} values but the section declares ${n}`);
  if (pos + totalBits > end) throw truncatedData();

  // Pass 1: integers X (group reference + packed value); NaN marks an encoded missing value.
  const mm = p.missingMgmt;
  const refMissing1 = p.nbits > 0 ? 2 ** p.nbits - 1 : -1;
  const x = new Float64Array(n);
  let k = 0;
  for (let g = 0; g < ng; g++) {
    const w = widths[g];
    const l = lengths[g];
    const ref = refs[g];
    if (w === 0) {
      // Constant group. With missing management, an all-ones reference marks the whole group missing.
      const v = mm > 0 && (ref === refMissing1 || (mm === 2 && ref === refMissing1 - 1)) ? NaN : ref;
      x.fill(v, k, k + l);
      k += l;
    } else if (mm === 0) {
      for (let i = 0; i < l; i++, pos += w) x[k++] = ref + readBits(b, pos, w);
    } else {
      const miss1 = 2 ** w - 1;
      for (let i = 0; i < l; i++, pos += w) {
        const raw = readBits(b, pos, w);
        x[k++] = raw === miss1 || (mm === 2 && raw === miss1 - 1) ? NaN : ref + raw;
      }
    }
  }

  // Pass 2 (5.3): undo the differencing over the non-missing values, in order.
  if (p.template === 3) {
    let seen = 0;
    let prev1 = 0; // X[n-1]
    let prev2 = 0; // X[n-2]
    for (let i = 0; i < n; i++) {
      let v = x[i];
      if (v !== v) continue; // missing: not part of the differenced sequence
      if (seen === 0) v = first1;
      else if (seen === 1 && p.order === 2) v = first2;
      else if (p.order === 1) v = v + minDiff + prev1;
      else v = v + minDiff + 2 * prev1 - prev2;
      prev2 = prev1;
      prev1 = v;
      seen++;
      x[i] = v;
    }
  }

  const { reference, binaryScale, decimalScale } = p;
  for (let i = 0; i < n; i++) out[i] = (reference + x[i] * binaryScale) * decimalScale; // NaN stays NaN
}

/* ------------------------------------------------------------------ driver */

interface Bitmap {
  bytes: Uint8Array;
  offset: number; // byte offset of the first bitmap octet
}

function buildMessage(
  b: Uint8Array,
  discipline: number,
  refTimeUtcMs: number,
  grid: Grid,
  product: Product,
  packing: Packing,
  bitmap: Bitmap | null,
  s7: number,
  len7: number,
): GribMessage {
  const { nx, ny, npts } = grid;

  // 1. Unpack the values that are present.
  const packed = new Float32Array(packing.nValues);
  if (packing.template === 0) unpackSimple(b, s7, len7, packing, packed);
  else unpackComplex(b, s7, len7, packing, packed);

  // 2. Spread them over the grid in scan order.
  let scanOrder: Float32Array;
  if (bitmap) {
    scanOrder = new Float32Array(npts);
    let k = 0;
    for (let i = 0; i < npts; i++) {
      const present = (bitmap.bytes[bitmap.offset + (i >>> 3)] >>> (7 - (i & 7))) & 1;
      if (!present) scanOrder[i] = NaN;
      else if (k < packing.nValues) scanOrder[i] = packed[k++];
      else throw new GribError(`GRIB2: bitmap marks more points present than the ${packing.nValues} values in the data section`);
    }
    if (k !== packing.nValues) {
      throw new GribError(`GRIB2: bitmap marks ${k} points present but the data section holds ${packing.nValues} values`);
    }
  } else {
    if (packing.nValues !== npts) {
      throw new GribError(
        `GRIB2: data section holds ${packing.nValues} values for a grid of ${npts} points and there is no bitmap`,
      );
    }
    scanOrder = packed;
  }

  // 3. Reorder onto the normalised axes (south to north, west to east in -180..180).
  let values: Float32Array;
  if (grid.identity) values = scanOrder;
  else {
    values = new Float32Array(npts);
    const { rowSrc, colSrc, jConsecutive, boustrophedon } = grid;
    for (let r = 0; r < ny; r++) {
      const j = rowSrc[r];
      const out = r * nx;
      for (let c = 0; c < nx; c++) {
        const i = colSrc[c];
        let src: number;
        if (jConsecutive) src = i * ny + (boustrophedon && i & 1 ? ny - 1 - j : j);
        else src = j * nx + (boustrophedon && j & 1 ? nx - 1 - i : i);
        values[out + c] = scanOrder[src];
      }
    }
  }

  let forecastHours = product.startHours;
  let intervalStartHours: number | null = null;
  if (product.template === 8) {
    intervalStartHours = product.startHours;
    const fromEnd = product.endUtcMs != null ? (product.endUtcMs - refTimeUtcMs) / 3_600_000 : NaN;
    forecastHours =
      Number.isFinite(fromEnd) && fromEnd >= product.startHours ? fromEnd : product.startHours + (product.rangeHours ?? 0);
  }
  const key = `${discipline}.${product.category}.${product.parameter}`;
  return {
    discipline,
    category: product.category,
    parameter: product.parameter,
    name: NAMES[key] ?? key,
    levelType: product.levelType,
    levelValue: product.levelValue,
    refTimeUtcMs,
    forecastHours,
    intervalStartHours,
    validUtcMs: refTimeUtcMs + forecastHours * 3_600_000,
    nx,
    ny,
    lats: grid.lats,
    lngs: grid.lngs,
    values,
    statisticalProcess: product.statisticalProcess,
    productTemplate: product.template,
    dataTemplate: packing.template,
    number: product.parameter,
    ni: nx,
    nj: ny,
    stat:
      product.statisticalProcess != null && intervalStartHours != null
        ? { process: product.statisticalProcess, lengthHours: forecastHours - intervalStartHours }
        : null,
  };
}

/** Decode every message in a GRIB2 byte stream (files may contain several concatenated messages). Throws GribError with a clear message on anything unsupported. */
export function decodeGrib2(data: ArrayBuffer | Uint8Array): GribMessage[] {
  const b = data instanceof Uint8Array ? data : new Uint8Array(data);
  const out: GribMessage[] = [];
  let pos = 0;

  while (pos < b.length) {
    // Tolerate padding between or after messages.
    if (b[pos] === 0 || b[pos] === 0x0a || b[pos] === 0x0d || b[pos] === 0x20) {
      pos++;
      continue;
    }
    const isGrib = b[pos] === 0x47 && b[pos + 1] === 0x52 && b[pos + 2] === 0x49 && b[pos + 3] === 0x42;
    if (isGrib && b.length - pos < 16) throw new GribError('GRIB2: input is truncated inside a message header');
    if (!isGrib) {
      let preview = '';
      for (let i = pos; i < Math.min(b.length, pos + 40); i++) {
        preview += b[i] >= 32 && b[i] < 127 ? String.fromCharCode(b[i]) : '.';
      }
      throw new GribError(`GRIB2: expected a message starting with "GRIB" at byte ${pos}, found "${preview}" (not a GRIB file?)`);
    }
    const edition = b[pos + 7];
    if (edition !== 2) throw new GribError(`GRIB edition ${edition} is not supported; only edition 2`);
    const discipline = b[pos + 6];
    if (u32(b, pos + 8) !== 0) throw new GribError('GRIB2: message is larger than 4 GB');
    const total = u32(b, pos + 12);
    const msgEnd = pos + total;
    if (total < 20 || msgEnd > b.length) {
      throw new GribError(
        `GRIB2: message at byte ${pos} declares ${total} bytes but only ${b.length - pos} remain (truncated input)`,
      );
    }
    if (b[msgEnd - 4] !== 0x37 || b[msgEnd - 3] !== 0x37 || b[msgEnd - 2] !== 0x37 || b[msgEnd - 1] !== 0x37) {
      throw new GribError(`GRIB2: message at byte ${pos} does not end with "7777" (corrupt or truncated)`);
    }

    let refTimeUtcMs = NaN;
    let grid: Grid | null = null;
    let product: Product | null = null;
    let packing: Packing | null = null;
    let bitmap: Bitmap | null = null;
    let produced = 0;

    let s = pos + 16;
    while (s < msgEnd - 4) {
      if (s + 5 > msgEnd - 4) throw new GribError('GRIB2: section header runs past the end of the message');
      const len = u32(b, s);
      const num = b[s + 4];
      if (len < 5 || s + len > msgEnd - 4) throw new GribError(`GRIB2: section ${num} has an invalid length (${len})`);
      switch (num) {
        case 1:
          if (len < 19) throw new GribError('GRIB2: identification section is too short');
          refTimeUtcMs = Date.UTC(u16(b, s + 12), b[s + 14] - 1, b[s + 15], b[s + 16], b[s + 17], b[s + 18]);
          break;
        case 2:
          break; // local use
        case 3:
          grid = parseGrid(b, s, len);
          break;
        case 4:
          product = parseProduct(b, s, len);
          break;
        case 5:
          packing = parsePacking(b, s, len);
          break;
        case 6: {
          const indicator = b[s + 5];
          if (indicator === 255) bitmap = null;
          else if (indicator === 0) {
            if (!grid) throw new GribError('GRIB2: bitmap section before any grid definition');
            if (len - 6 < Math.ceil(grid.npts / 8)) throw new GribError('GRIB2: bitmap is shorter than the grid');
            bitmap = { bytes: b, offset: s + 6 };
          } else if (indicator === 254) {
            if (!bitmap) throw new GribError('GRIB2: bitmap indicator 254 (reuse previous) but no bitmap was defined');
          } else throw new GribError(`GRIB2: predefined bitmaps (indicator ${indicator}) are not supported`);
          break;
        }
        case 7:
          if (!Number.isFinite(refTimeUtcMs) || !grid || !product || !packing) {
            throw new GribError('GRIB2: data section before the sections that describe it');
          }
          out.push(buildMessage(b, discipline, refTimeUtcMs, grid, product, packing, bitmap, s, len));
          produced++;
          break;
        default:
          throw new GribError(`GRIB2: unknown section number ${num}`);
      }
      s += len;
    }
    if (produced === 0) throw new GribError(`GRIB2: message at byte ${pos} has no data section`);
    pos = msgEnd;
  }

  if (out.length === 0) throw new GribError('GRIB2: no messages found (empty input)');
  return out;
}
