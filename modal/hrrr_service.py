"""
roadtripper-hrrr: NOAA HRRR (3 km) forecast grids, with GFS 0.25 degree beyond HRRR's horizon,
served on a regular lat/lon lattice for the Roadtripper map layer.

Deploy:  modal deploy modal/hrrr_service.py   (see modal/README.md)

Data path
  NOAA Open Data on AWS, public buckets, no credentials:
    HRRR  s3://noaa-hrrr-bdp-pds/hrrr.YYYYMMDD/conus/hrrr.tHHz.wrfsfcfFF.grib2 (+ .idx)
    GFS   s3://noaa-gfs-bdp-pds/gfs.YYYYMMDD/HH/atmos/gfs.tHHz.pgrb2.0p25.fFFF (+ .idx)
  Only the needed GRIB messages are downloaded, by HTTP byte range from the .idx sidecar:
    10 m UGRD / VGRD, surface GUST, 2 m TMP, APCP.
  Precipitation is "mm in the hour ending at the valid time":
    HRRR  the one-hour bucket "APCP:surface:(N-1)-N hour acc" (at f01 that is the "0-1 hour acc" record).
    GFS   run-total APCP at hour N minus run-total at hour N-1 (the last APCP record of each file is the
          0-N total; the other one is a 6-hourly bucket).
  HRRR winds are relative to its Lambert conformal grid; they are rotated to earth-relative
  (eastward / northward) at ingest. GFS winds are already earth-relative.

Storage (Modal Volume "roadtripper-hrrr-cache", v2)
  /data/v1/hrrr/<run>/fFF.i16   int16, five fields, native 3 km grid stored in 128 x 128 blocks so a
                                request reads only the blocks under its bounding box
  /data/v1/gfs/<run>/fFFF.i16   int16, five fields, 0.25 degree, cropped to a CONUS window
  Units: 0.01 m/s (u, v, gust), 0.01 mm (precip), 0.01 deg C (temp). -32768 = no data.

Runs
  A "run token" names the three runs that feed a response, newest data first:
    <hrrr>-<hrrrExt>-<gfs>   each YYYYMMDDHH (UTC), or 0 for none
  For a valid hour t the frame comes from the first of these that covers it:
    hrrr     the newest HRRR run complete to f18          (forecast hours 1..18)
    hrrrExt  the newest 00/06/12/18Z HRRR run to f48      (forecast hours 1..48)
    gfs      the newest GFS run complete to f120          (forecast hours 1..120)
  Forecast hour 0 is never used (no precipitation bucket ends at the analysis time).
"""


import datetime as dt
import hashlib
import hmac
import json
import os
import re
import shutil
import struct
import threading
import time
import zlib
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache

import modal

APP_NAME = "roadtripper-hrrr"
VOLUME_NAME = "roadtripper-hrrr-cache"
SECRET_NAME = "roadtripper-hrrr"  # holds HRRR_TOKEN
KEY_HEADER = "x-roadtripper-key"
DATA_ROOT = "/data/v1"

HRRR_BUCKET = "https://noaa-hrrr-bdp-pds.s3.amazonaws.com"
GFS_BUCKET = "https://noaa-gfs-bdp-pds.s3.amazonaws.com"

HRRR_MAX_FH = 18
HRRR_EXT_MAX_FH = 48
GFS_MAX_FH = 120  # hourly files end at f120

# Stored fields, in file order.
FIELDS = ("u", "v", "gust", "precip", "temp")
NODATA = -32768
STORE_SCALE = 0.01

# HRRR CONUS grid (GRIB2 template 3.30). Checked against every decoded message in _check_hrrr_grid.
NX, NY = 1799, 1059
DX_M = 3000.0
LAT1, LON1 = 21.138123, -122.719528  # first grid point (237.280472 E)
LOV, LATIN = -97.5, 38.5
EARTH_R = 6371229.0
BLK = 128
NBY, NBX = -(-NY // BLK), -(-NX // BLK)  # 9 x 15 blocks

# GFS crop window kept in the cache (covers the HRRR domain), ascending lat / lng.
GFS_STEP = 0.25
GFS_LAT0, GFS_LAT1 = 20.0, 55.0
GFS_LNG0, GFS_LNG1 = -135.0, -59.0
GFS_NLAT = int(round((GFS_LAT1 - GFS_LAT0) / GFS_STEP)) + 1  # 141
GFS_NLNG = int(round((GFS_LNG1 - GFS_LNG0) / GFS_STEP)) + 1  # 305

# Wire format: name, source field, physical = stored * factor, quantum (physical units per count), unit,
# predictor. Measured on the San Diego to Portland box (31 frames, 0.1 degree): a time-delta predictor
# shrinks the wind and temperature planes by 10 to 30 percent under deflate, and makes precipitation
# (mostly zeros) worse, so precipitation is sent as is.
WIRE_FIELDS = (
    ("windU", "u", 0.036, 1.0, "km/h", "time"),
    ("windV", "v", 0.036, 1.0, "km/h", "time"),
    ("gustKph", "gust", 0.036, 1.0, "km/h", "time"),
    ("precipMm", "precip", 0.01, 0.05, "mm", "none"),
    ("tempC", "temp", 0.01, 0.25, "degC", "time"),
)
ALLOWED_STEPS = (0.05, 0.1, 0.125, 0.2, 0.25)
MAX_WINDOW_HOURS = 132
MAX_VALUES = 3_500_000  # lattice cells x frames
# Oldest run a token may name, in hours, per role (hrrr, hrrrExt, gfs); older ones get 410. /latest
# never hands out runs anywhere near this old, so this only bounds what a caller can make the service
# ingest on demand.
MAX_RUN_AGE_H = (6, 14, 18)

image = modal.Image.debian_slim(python_version="3.12").pip_install(
    "numpy==2.5.4",
    "eccodes==2.50.1",
    "eccodeslib==2.50.0.34",
    "requests==2.34.2",
    "fastapi==0.162.7",
)
app = modal.App(APP_NAME, image=image)
vol = modal.Volume.from_name(VOLUME_NAME, create_if_missing=True, version=2)
secret = modal.Secret.from_name(SECRET_NAME, required_keys=["HRRR_TOKEN"])


class NotAvailable(Exception):
    """The file (or a needed message) is not published yet."""


# --------------------------------------------------------------------------- time helpers


def parse_run(s: str) -> dt.datetime:
    if not re.fullmatch(r"\d{10}", s):
        raise ValueError(f"bad hour stamp {s!r}, expected YYYYMMDDHH")
    return dt.datetime.strptime(s, "%Y%m%d%H").replace(tzinfo=dt.timezone.utc)


def fmt_run(t: dt.datetime) -> str:
    return t.strftime("%Y%m%d%H")


def iso(t: dt.datetime) -> str:
    return t.strftime("%Y-%m-%dT%H:00:00Z")


def utcnow() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc)


# --------------------------------------------------------------------------- S3 access

_session_local = threading.local()


def _session():
    import requests

    s = getattr(_session_local, "s", None)
    if s is None:
        s = requests.Session()
        s.headers["User-Agent"] = "hrrr-grid-service"
        _session_local.s = s
    return s


def http_get(url: str, byte_range: tuple[int, int | None] | None = None, timeout: float = 60.0) -> bytes:
    headers = {}
    if byte_range is not None:
        a, b = byte_range
        headers["Range"] = f"bytes={a}-{'' if b is None else b}"
    last: Exception | None = None
    for attempt in range(4):
        try:
            r = _session().get(url, headers=headers, timeout=timeout)
            if r.status_code in (403, 404):
                raise NotAvailable(url)
            if r.status_code >= 500 or r.status_code == 429:
                raise IOError(f"HTTP {r.status_code} from {url}")
            r.raise_for_status()
            if byte_range is not None and r.status_code != 206:
                raise IOError(f"expected 206 partial content, got {r.status_code} from {url}")
            return r.content
        except NotAvailable:
            raise
        except Exception as e:  # network errors, 5xx
            last = e
            time.sleep(0.5 * 2**attempt)
    raise IOError(f"GET failed after retries: {url}: {last}")


def s3_list(bucket: str, prefix: str) -> set[str]:
    """Keys under a prefix (follows continuation tokens)."""
    import urllib.parse

    keys: set[str] = set()
    token = None
    while True:
        q = {"list-type": "2", "prefix": prefix, "max-keys": "1000"}
        if token:
            q["continuation-token"] = token
        xml = http_get(f"{bucket}/?{urllib.parse.urlencode(q)}", timeout=30).decode()
        keys.update(re.findall(r"<Key>([^<]+)</Key>", xml))
        m = re.search(r"<NextContinuationToken>([^<]+)</NextContinuationToken>", xml)
        if not m:
            return keys
        token = m.group(1)


def hrrr_key(run: str, fh: int) -> str:
    return f"hrrr.{run[:8]}/conus/hrrr.t{run[8:]}z.wrfsfcf{fh:02d}.grib2"


def gfs_key(run: str, fh: int) -> str:
    return f"gfs.{run[:8]}/{run[8:]}/atmos/gfs.t{run[8:]}z.pgrb2.0p25.f{fh:03d}"


def s3_available_fhs(kind: str, run: str) -> set[int]:
    """Forecast hours whose GRIB and .idx are both listed for a run."""
    if kind == "hrrr":
        keys = s3_list(HRRR_BUCKET, f"hrrr.{run[:8]}/conus/hrrr.t{run[8:]}z.wrfsfcf")
        pat = re.compile(r"wrfsfcf(\d\d)\.grib2$")
    else:
        keys = s3_list(GFS_BUCKET, f"gfs.{run[:8]}/{run[8:]}/atmos/gfs.t{run[8:]}z.pgrb2.0p25.f")
        pat = re.compile(r"pgrb2\.0p25\.f(\d\d\d)$")
    out = set()
    for k in keys:
        m = pat.search(k)
        if m and (k + ".idx") in keys:
            out.add(int(m.group(1)))
    return out


# --------------------------------------------------------------------------- GRIB access


def parse_idx(text: str) -> list[dict]:
    recs = []
    for line in text.splitlines():
        p = line.split(":")
        if len(p) < 6:
            continue
        recs.append({"off": int(p[1]), "var": p[3], "level": p[4], "desc": p[5], "end": None})
    for a, b in zip(recs, recs[1:]):
        a["end"] = b["off"] - 1
    return recs


def acc_hours(desc: str) -> tuple[int, int] | None:
    """'5-6 hour acc fcst' -> (5, 6); '0-2 day acc fcst' -> (0, 48)."""
    m = re.fullmatch(r"(\d+)-(\d+) (hour|day) acc fcst", desc)
    if not m:
        return None
    k = 24 if m.group(3) == "day" else 1
    return int(m.group(1)) * k, int(m.group(2)) * k


def find_rec(recs: list[dict], var: str, level: str, fh: int, acc: tuple[int, int] | None = None) -> dict:
    hits = []
    for r in recs:
        if r["var"] != var or r["level"] != level:
            continue
        if acc is None:
            if r["desc"] == f"{fh} hour fcst":
                hits.append(r)
        elif acc_hours(r["desc"]) == acc:
            hits.append(r)
    if not hits:
        raise NotAvailable(f"{var}:{level} fh={fh} acc={acc} not in index")
    return hits[-1]


def decode_message(msg: bytes) -> tuple["np.ndarray", dict]:
    """Decode one GRIB2 message with ecCodes: (values as float64 with NaN for missing, selected keys)."""
    import eccodes
    import numpy as np

    h = eccodes.codes_new_from_message(msg)
    try:
        eccodes.codes_set(h, "missingValue", 1e30)
        vals = eccodes.codes_get_values(h)
        meta = {}
        for k in (
            "shortName",
            "gridType",
            "dataDate",
            "dataTime",
            "stepRange",
            "Nx",
            "Ny",
            "Ni",
            "Nj",
            "uvRelativeToGrid",
            "iScansNegatively",
            "jScansPositively",
            "LoVInDegrees",
            "Latin1InDegrees",
            "Latin2InDegrees",
            "DxInMetres",
            "latitudeOfFirstGridPointInDegrees",
            "longitudeOfFirstGridPointInDegrees",
            "iDirectionIncrementInDegrees",
            "bitmapPresent",
        ):
            try:
                meta[k] = eccodes.codes_get(h, k)
            except Exception:
                pass
    finally:
        eccodes.codes_release(h)
    if meta.get("bitmapPresent"):
        vals = np.where(vals > 1e29, np.nan, vals)
    return vals, meta


def fetch_messages(url: str, recs: list[dict]) -> list[bytes]:
    with ThreadPoolExecutor(max_workers=len(recs)) as ex:
        return list(ex.map(lambda r: http_get(url, (r["off"], r["end"])), recs))


def _check_run_step(meta: dict, run: str, step: str, what: str) -> None:
    got_run = f"{meta['dataDate']:08d}{int(meta['dataTime']) // 100:02d}"
    if got_run != run or str(meta["stepRange"]) != step:
        raise ValueError(f"{what}: expected run {run} step {step}, got run {got_run} step {meta['stepRange']}")


# --------------------------------------------------------------------------- HRRR grid geometry


def lcc_xy(lat, lng):
    """Lambert conformal (tangent at LATIN, sphere of radius EARTH_R): metres east / north of the pole-centred origin."""
    import numpy as np

    n = np.sin(np.radians(LATIN))
    f = np.cos(np.radians(LATIN)) * np.tan(np.pi / 4 + np.radians(LATIN) / 2) ** n / n
    rho = EARTH_R * f / np.tan(np.pi / 4 + np.radians(lat) / 2) ** n
    dl = (np.asarray(lng, dtype=np.float64) - LOV + 180.0) % 360.0 - 180.0
    theta = n * np.radians(dl)
    return rho * np.sin(theta), -rho * np.cos(theta)


@lru_cache(maxsize=1)
def _hrrr_origin() -> tuple[float, float]:
    x, y = lcc_xy(LAT1, LON1)
    return float(x), float(y)


def hrrr_ij(lat, lng):
    """Fractional grid indices (i east, j north) of lat/lng points on the HRRR grid."""
    x, y = lcc_xy(lat, lng)
    x1, y1 = _hrrr_origin()
    return (x - x1) / DX_M, (y - y1) / DX_M


@lru_cache(maxsize=1)
def hrrr_rotation():
    """
    cos / sin of the angle between grid north and true north at every HRRR grid point, shape (NY, NX).
    On a Lambert conformal grid that angle is n * (lon - LoV), which is the polar angle of the point
    in the projection plane, so it comes straight from x and y:  angle = atan2(x, -y).
    Earth-relative wind (NCEP convention):
        u_e =  cos(a) * u_g + sin(a) * v_g
        v_e = -sin(a) * u_g + cos(a) * v_g
    """
    import numpy as np

    x1, y1 = _hrrr_origin()
    x = x1 + DX_M * np.arange(NX, dtype=np.float64)[None, :]
    y = y1 + DX_M * np.arange(NY, dtype=np.float64)[:, None]
    a = np.arctan2(x, -y)
    return np.cos(a), np.sin(a)


def _check_hrrr_grid(meta: dict) -> None:
    ok = (
        meta.get("gridType") == "lambert"
        and meta.get("Nx") == NX
        and meta.get("Ny") == NY
        and abs(meta.get("DxInMetres", 0) - DX_M) < 0.5
        and abs(meta.get("LoVInDegrees", 0) - (LOV % 360)) < 1e-6
        and abs(meta.get("Latin1InDegrees", 0) - LATIN) < 1e-6
        and abs(meta.get("Latin2InDegrees", 0) - LATIN) < 1e-6
        and abs(meta.get("latitudeOfFirstGridPointInDegrees", 0) - LAT1) < 1e-5
        and abs(meta.get("longitudeOfFirstGridPointInDegrees", 0) - (LON1 % 360)) < 1e-5
        and meta.get("iScansNegatively") == 0
        and meta.get("jScansPositively") == 1
    )
    if not ok:
        raise ValueError(f"HRRR grid definition changed: {meta}")


# --------------------------------------------------------------------------- ingest (pure)


def hrrr_fields(run: str, fh: int) -> dict:
    """Download and decode one HRRR forecast hour: dict of float arrays (NY, NX), SI-ish units (m/s, mm, deg C)."""
    import numpy as np

    if fh < 1:
        raise ValueError("forecast hour 0 has no hourly precipitation bucket")
    url = f"{HRRR_BUCKET}/{hrrr_key(run, fh)}"
    recs = parse_idx(http_get(url + ".idx", timeout=30).decode())
    want = [
        find_rec(recs, "UGRD", "10 m above ground", fh),
        find_rec(recs, "VGRD", "10 m above ground", fh),
        find_rec(recs, "GUST", "surface", fh),
        find_rec(recs, "APCP", "surface", fh, acc=(fh - 1, fh)),
        find_rec(recs, "TMP", "2 m above ground", fh),
    ]
    dec = [decode_message(m) for m in fetch_messages(url, want)]
    for (_, meta), step, what in zip(dec, (str(fh), str(fh), str(fh), f"{fh - 1}-{fh}", str(fh)), ("u", "v", "gust", "apcp", "tmp")):
        _check_hrrr_grid(meta)
        _check_run_step(meta, run, step, f"HRRR {what}")
    ug, vg, gust, apcp, tmp = (v.reshape(NY, NX) for v, _ in dec)
    if dec[0][1].get("uvRelativeToGrid") == 1:
        c, s = hrrr_rotation()
        u = c * ug + s * vg
        v = -s * ug + c * vg
    else:
        u, v = ug, vg
    return {"u": u, "v": v, "gust": gust, "precip": np.maximum(apcp, 0.0), "temp": tmp - 273.15}


def gfs_fields(run: str, fh: int) -> dict:
    """Download and decode one GFS forecast hour, cropped to the cache window: arrays (GFS_NLAT, GFS_NLNG), lat ascending."""
    import numpy as np

    if fh < 1:
        raise ValueError("forecast hour 0 has no precipitation accumulation")
    url = f"{GFS_BUCKET}/{gfs_key(run, fh)}"
    recs = parse_idx(http_get(url + ".idx", timeout=30).decode())
    want = [
        find_rec(recs, "UGRD", "10 m above ground", fh),
        find_rec(recs, "VGRD", "10 m above ground", fh),
        find_rec(recs, "GUST", "surface", fh),
        find_rec(recs, "APCP", "surface", fh, acc=(0, fh)),
        find_rec(recs, "TMP", "2 m above ground", fh),
    ]
    jobs = [(url, r) for r in want]
    if fh > 1:
        purl = f"{GFS_BUCKET}/{gfs_key(run, fh - 1)}"
        precs = parse_idx(http_get(purl + ".idx", timeout=30).decode())
        jobs.append((purl, find_rec(precs, "APCP", "surface", fh - 1, acc=(0, fh - 1))))
    with ThreadPoolExecutor(max_workers=len(jobs)) as ex:
        msgs = list(ex.map(lambda j: http_get(j[0], (j[1]["off"], j[1]["end"])), jobs))
    dec = [decode_message(m) for m in msgs]
    steps = [str(fh), str(fh), str(fh), f"0-{fh}", str(fh)] + ([f"0-{fh - 1}"] if fh > 1 else [])
    for (_, meta), step in zip(dec, steps):
        ok = (
            meta.get("gridType") == "regular_ll"
            and meta.get("Ni") == 1440
            and meta.get("Nj") == 721
            and abs(meta.get("latitudeOfFirstGridPointInDegrees", 0) - 90.0) < 1e-6
            and abs(meta.get("longitudeOfFirstGridPointInDegrees", 1)) < 1e-6
            and meta.get("iScansNegatively") == 0
            and meta.get("jScansPositively") == 0
        )
        if not ok:
            raise ValueError(f"GFS grid definition changed: {meta}")
        _check_run_step(meta, run, step, "GFS")
    # Rows run north to south from 90 N; columns east from 0 E.
    r_s = int(round((90.0 - GFS_LAT0) / GFS_STEP))
    r_n = int(round((90.0 - GFS_LAT1) / GFS_STEP))
    c_w = int(round((GFS_LNG0 % 360) / GFS_STEP))

    def crop(v):
        return v.reshape(721, 1440)[r_n : r_s + 1, c_w : c_w + GFS_NLNG][::-1]

    u, v, gust, acc, tmp = (crop(d[0]) for d in dec[:5])
    precip = acc - crop(dec[5][0]) if fh > 1 else acc
    return {"u": u, "v": v, "gust": gust, "precip": np.maximum(precip, 0.0), "temp": tmp - 273.15}


def quantise_store(fields: dict) -> "np.ndarray":
    """(5, ny, nx) int16 in STORE_SCALE units, NODATA for NaN."""
    import numpy as np

    out = []
    for name in FIELDS:
        a = np.asarray(fields[name], dtype=np.float64) / STORE_SCALE
        q = np.clip(np.rint(a), -32767, 32767)
        out.append(np.where(np.isfinite(a), q, NODATA).astype("<i2"))
    return np.stack(out)


def to_blocks(a: "np.ndarray") -> "np.ndarray":
    """(5, NY, NX) -> (5, NBY, NBX, BLK, BLK), padded with NODATA."""
    import numpy as np

    p = np.full((a.shape[0], NBY * BLK, NBX * BLK), NODATA, dtype="<i2")
    p[:, :NY, :NX] = a
    return np.ascontiguousarray(p.reshape(a.shape[0], NBY, BLK, NBX, BLK).transpose(0, 1, 3, 2, 4))


def frame_path(kind: str, run: str, fh: int) -> str:
    return f"{DATA_ROOT}/{kind}/{run}/f{fh:02d}.i16" if kind == "hrrr" else f"{DATA_ROOT}/{kind}/{run}/f{fh:03d}.i16"


def ingest_to_file(kind: str, run: str, fh: int) -> str:
    path = frame_path(kind, run, fh)
    if os.path.exists(path):
        return path
    q = quantise_store(hrrr_fields(run, fh) if kind == "hrrr" else gfs_fields(run, fh))
    data = to_blocks(q) if kind == "hrrr" else q
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "wb") as f:
        f.write(data.tobytes())
    os.replace(tmp, path)
    return path


def ingested_fhs(kind: str, run: str) -> set[int]:
    d = f"{DATA_ROOT}/{kind}/{run}"
    try:
        names = os.listdir(d)
    except FileNotFoundError:
        return set()
    return {int(n[1:-4]) for n in names if n.startswith("f") and n.endswith(".i16")}


def ingested_runs(kind: str) -> list[str]:
    try:
        return sorted(n for n in os.listdir(f"{DATA_ROOT}/{kind}") if re.fullmatch(r"\d{10}", n))
    except FileNotFoundError:
        return []


# --------------------------------------------------------------------------- lattice + regrid


def lattice_axes(s: int, w: int, n: int, e: int, step: float):
    import numpy as np

    nlat = int(round((n - s) / step)) + 1
    nlng = int(round((e - w) / step)) + 1
    return np.round(s + step * np.arange(nlat), 4), np.round(w + step * np.arange(nlng), 4)


@lru_cache(maxsize=32)
def hrrr_index(s: int, w: int, n: int, e: int, step: float):
    """Bilinear gather plan from the HRRR block store to the lattice (None if the box misses the domain)."""
    import numpy as np

    lats, lngs = lattice_axes(s, w, n, e, step)
    lng2, lat2 = np.meshgrid(lngs, lats)
    fi, fj = hrrr_ij(lat2, lng2)
    inside = (fi >= 0) & (fi <= NX - 1) & (fj >= 0) & (fj <= NY - 1)
    if not inside.any():
        return None
    i0 = np.clip(np.floor(fi).astype(np.int64), 0, NX - 2)
    j0 = np.clip(np.floor(fj).astype(np.int64), 0, NY - 2)
    wx = np.clip(fi - i0, 0.0, 1.0).astype(np.float32)
    wy = np.clip(fj - j0, 0.0, 1.0).astype(np.float32)
    jb0, jb1 = int(j0[inside].min()) // BLK, int(j0[inside].max() + 1) // BLK
    ib0, ib1 = int(i0[inside].min()) // BLK, int(i0[inside].max() + 1) // BLK
    # Points outside the domain gather from a clamped in-range cell and are blanked afterwards.
    jj = np.clip(j0 - jb0 * BLK, 0, (jb1 - jb0 + 1) * BLK - 2)
    ii = np.clip(i0 - ib0 * BLK, 0, (ib1 - ib0 + 1) * BLK - 2)
    return {"inside": inside, "jj": jj, "ii": ii, "wx": wx, "wy": wy, "blocks": (jb0, jb1, ib0, ib1)}


@lru_cache(maxsize=32)
def gfs_index(s: int, w: int, n: int, e: int, step: float):
    import numpy as np

    lats, lngs = lattice_axes(s, w, n, e, step)
    lng2, lat2 = np.meshgrid(lngs, lats)
    fj = (lat2 - GFS_LAT0) / GFS_STEP
    fi = (lng2 - GFS_LNG0) / GFS_STEP
    inside = (fi >= 0) & (fi <= GFS_NLNG - 1) & (fj >= 0) & (fj <= GFS_NLAT - 1)
    i0 = np.clip(np.floor(fi).astype(np.int64), 0, GFS_NLNG - 2)
    j0 = np.clip(np.floor(fj).astype(np.int64), 0, GFS_NLAT - 2)
    return {
        "inside": inside,
        "jj": j0,
        "ii": i0,
        "wx": np.clip(fi - i0, 0.0, 1.0).astype(np.float32),
        "wy": np.clip(fj - j0, 0.0, 1.0).astype(np.float32),
    }


def _bilinear(sub: "np.ndarray", ix: dict) -> "np.ndarray":
    """sub: (5, rows, cols) int16 store units -> (5, nlat, nlng) float32 store units, NaN where no data."""
    import numpy as np

    jj, ii, wx, wy = ix["jj"], ix["ii"], ix["wx"], ix["wy"]
    c00 = sub[:, jj, ii]
    c01 = sub[:, jj, ii + 1]
    c10 = sub[:, jj + 1, ii]
    c11 = sub[:, jj + 1, ii + 1]
    w00, w01, w10, w11 = (1 - wy) * (1 - wx), (1 - wy) * wx, wy * (1 - wx), wy * wx
    bad = (c00 == NODATA) | (c01 == NODATA) | (c10 == NODATA) | (c11 == NODATA)
    out = c00 * w00 + c01 * w01 + c10 * w10 + c11 * w11
    if bad.any():
        # Renormalise over the corners that have data.
        num = np.zeros(out.shape, dtype=np.float32)
        den = np.zeros(out.shape, dtype=np.float32)
        for c, wgt in ((c00, w00), (c01, w01), (c10, w10), (c11, w11)):
            okc = c != NODATA
            num += np.where(okc, c * wgt, 0)
            den += np.where(okc, wgt, 0)
        out = np.where(bad, np.where(den > 0, num / np.maximum(den, 1e-9), np.nan), out)
    out = out.astype(np.float32)
    out[:, ~ix["inside"]] = np.nan
    return out


def read_frame(kind: str, run: str, fh: int, box: tuple) -> "np.ndarray | None":
    """Regridded (5, nlat, nlng) float32 in store units for one cached frame. None if the box is outside the model domain."""
    import numpy as np

    path = frame_path(kind, run, fh)
    if kind == "hrrr":
        ix = hrrr_index(*box)
        if ix is None:
            return None
        jb0, jb1, ib0, ib1 = ix["blocks"]
        nb_y, nb_x = jb1 - jb0 + 1, ib1 - ib0 + 1
        blk_bytes = BLK * BLK * 2
        blocks = np.empty((len(FIELDS), nb_y, nb_x, BLK, BLK), dtype="<i2")
        # Plain pread calls (they release the GIL, so frames load in parallel threads): for each field and
        # block row, the blocks ib0..ib1 are one contiguous run in the file.
        fd = os.open(path, os.O_RDONLY)
        try:
            for k in range(len(FIELDS)):
                for r in range(nb_y):
                    off = ((k * NBY + jb0 + r) * NBX + ib0) * blk_bytes
                    buf = os.pread(fd, nb_x * blk_bytes, off)
                    if len(buf) != nb_x * blk_bytes:
                        raise IOError(f"short read from {path}")
                    blocks[k, r] = np.frombuffer(buf, dtype="<i2").reshape(nb_x, BLK, BLK)
        finally:
            os.close(fd)
        sub = blocks.transpose(0, 1, 3, 2, 4).reshape(len(FIELDS), nb_y * BLK, nb_x * BLK)
    else:
        ix = gfs_index(*box)
        with open(path, "rb") as fh_:
            buf = fh_.read()
        sub = np.frombuffer(buf, dtype="<i2").reshape(len(FIELDS), GFS_NLAT, GFS_NLNG)
    return _bilinear(sub, ix)


# --------------------------------------------------------------------------- run selection + response


def split_token(token: str) -> tuple[str | None, str | None, str | None]:
    parts = token.split("-")
    if len(parts) != 3:
        raise ValueError("run token must be <hrrr>-<hrrrExt>-<gfs>, each YYYYMMDDHH or 0")
    out = []
    for p in parts:
        if p == "0":
            out.append(None)
        else:
            parse_run(p)
            out.append(p)
    if out[1] is not None and int(out[1][8:]) % 6 != 0:
        raise ValueError("hrrrExt run must be a 00/06/12/18Z cycle")
    if out[2] is not None and int(out[2][8:]) % 6 != 0:
        raise ValueError("gfs run must be a 00/06/12/18Z cycle")
    return out[0], out[1], out[2]


def plan_frames(token: str, start: dt.datetime, end: dt.datetime) -> list[dict]:
    """One entry per valid hour that some run in the token covers: {t, kind, run, fh, src}."""
    h, x, g = split_token(token)
    cands = []
    if h:
        cands.append(("hrrr", h, HRRR_MAX_FH))
    if x and x != h:
        cands.append(("hrrr", x, HRRR_EXT_MAX_FH))
    elif x and x == h:
        cands[0] = ("hrrr", h, HRRR_EXT_MAX_FH)
    if g:
        cands.append(("gfs", g, GFS_MAX_FH))
    frames = []
    t = start
    while t <= end:
        for kind, run, max_fh in cands:
            fh = int((t - parse_run(run)).total_seconds() // 3600)
            if 1 <= fh <= max_fh:
                frames.append({"t": t, "kind": kind, "run": run, "fh": fh})
                break
        t += dt.timedelta(hours=1)
    return frames


def encode_grid(token: str, box: tuple, frames: list[dict], arrays: list) -> bytes:
    """
    Wire format "RTG1" (little endian):
      bytes 0..3   ASCII "RTG1"
      bytes 4..7   uint32 header length H
      bytes 8..    H bytes of UTF-8 JSON (the header), padded with spaces to a multiple of 4
      then         the payload: zlib (RFC 1950) stream, header.payload.bytes long
    Payload, once inflated: for each field in header.fields order, one int16 plane of
    nT * nLat * nLng values, C order [t][lat ascending][lng ascending], stored as
      1. if field.predictor == "time": d[t] = q[t] - q[t-1] per cell, frame 0 as is (int16 wraparound),
      2. byte-shuffled: all low bytes of the plane, then all high bytes.
    value = q * scale; q == nodata (-32768) means no data.
    Byte-identical for identical (token, box, window, step).
    """
    import numpy as np

    s, w, n, e, step = box
    lats, lngs = lattice_axes(*box)
    nlat, nlng = len(lats), len(lngs)
    nt = len(frames)
    # Sources in token order (newest HRRR, extended HRRR, GFS), keeping only those that fed a frame.
    used = {(f["kind"], f["run"]) for f in frames}
    h_run, x_run, g_run = split_token(token)
    keys = [k for k in dict.fromkeys([("hrrr", h_run), ("hrrr", x_run), ("gfs", g_run)]) if k in used]
    sources = [
        {
            "model": kind,
            "run": run,
            "runUtc": iso(parse_run(run)),
            "label": "NOAA HRRR 3 km" if kind == "hrrr" else "NOAA GFS 0.25 degree",
        }
        for kind, run in keys
    ]
    frame_src = [keys.index((f["kind"], f["run"])) for f in frames]

    planes = []
    fields_hdr = []
    for name, src, factor, quantum, unit, predictor in WIRE_FIELDS:
        k = FIELDS.index(src)
        q = np.full((nt, nlat, nlng), NODATA, dtype=np.int16)
        for ti, a in enumerate(arrays):
            if a is None:
                continue
            phys = a[k] * np.float32(factor)
            qi = np.clip(np.rint(phys / quantum), -32767, 32767)
            q[ti] = np.where(np.isfinite(phys), qi, NODATA).astype(np.int16)
        d = q.copy()
        if predictor == "time":
            d[1:] -= q[:-1]
        b = d.astype("<i2").reshape(-1).view(np.uint8).reshape(-1, 2)
        planes.append(b[:, 0].tobytes())
        planes.append(b[:, 1].tobytes())
        fields_hdr.append({"name": name, "unit": unit, "dtype": "int16", "scale": quantum, "nodata": NODATA, "predictor": predictor})
    raw = b"".join(planes)
    payload = zlib.compress(raw, 6)  # level 9 costs 15x the CPU for 2 percent
    header = {
        "format": "RTG1",
        "token": token,
        "bbox": {"south": s, "west": w, "north": n, "east": e},
        "stepDeg": step,
        "nLat": nlat,
        "nLng": nlng,
        "lat0": float(lats[0]),
        "lng0": float(lngs[0]),
        "times": [iso(f["t"]) for f in frames],
        "sources": sources,
        "frameSource": frame_src,
        "frameForecastHour": [f["fh"] for f in frames],
        "fields": fields_hdr,
        "layout": "per field: int16 [t][lat asc][lng asc], optional time delta, byte-shuffled (low bytes then high bytes)",
        "payload": {"compression": "zlib", "bytes": len(payload), "rawBytes": len(raw)},
        "precip": "mm accumulated in the hour ending at each time",
        "wind": "u eastward, v northward, direction of motion, earth-relative",
        "attribution": "NOAA HRRR / GFS via NOAA Open Data",
    }
    hj = json.dumps(header, separators=(",", ":"), sort_keys=True).encode()
    hj += b" " * (-len(hj) % 4)
    return b"RTG1" + struct.pack("<I", len(hj)) + hj + payload


# --------------------------------------------------------------------------- Modal functions


# Small reservation (billing is the larger of reservation and use; a decode briefly uses about one core),
# and containers exit a few seconds after the fan-out drains instead of idling for the default minute.
@app.function(
    volumes={"/data": vol},
    cpu=0.25,
    memory=1024,
    timeout=300,
    retries=1,
    max_containers=8,
    scaledown_window=5,
)
def ingest_one(job: tuple[str, str, int]) -> dict:
    """Fetch, decode and cache one (kind, run, forecast hour). Returns {ok, job, error?, seconds}."""
    kind, run, fh = job
    t0 = time.time()
    try:
        ingest_to_file(kind, run, fh)
        vol.commit()
        return {"ok": True, "job": job, "seconds": round(time.time() - t0, 2)}
    except NotAvailable as e:
        return {"ok": False, "job": job, "error": f"not available: {e}", "seconds": round(time.time() - t0, 2)}


def _reload_quietly() -> None:
    try:
        vol.reload()
    except Exception as e:  # e.g. a file is open in another request thread
        print(f"volume reload skipped: {e}")


def complete_runs() -> dict:
    """Newest fully cached run of each role, from the Volume."""
    out = {"hrrr": None, "hrrrExt": None, "gfs": None}
    for run in reversed(ingested_runs("hrrr")):
        have = ingested_fhs("hrrr", run)
        if out["hrrr"] is None and all(f in have for f in range(1, HRRR_MAX_FH + 1)):
            out["hrrr"] = run
        if out["hrrrExt"] is None and int(run[8:]) % 6 == 0 and all(f in have for f in range(1, HRRR_EXT_MAX_FH + 1)):
            out["hrrrExt"] = run
        if out["hrrr"] and out["hrrrExt"]:
            break
    for run in reversed(ingested_runs("gfs")):
        if all(f in ingested_fhs("gfs", run) for f in range(1, GFS_MAX_FH + 1)):
            out["gfs"] = run
            break
    return out


def published_runs(now: dt.datetime) -> dict:
    """Newest run of each role that is completely published on S3 (listing the bucket, newest first)."""
    out = {"hrrr": None, "hrrrExt": None, "gfs": None}
    top = now.replace(minute=0, second=0, microsecond=0)
    for back in range(0, 6):
        run = fmt_run(top - dt.timedelta(hours=back))
        if HRRR_MAX_FH in s3_available_fhs("hrrr", run):
            out["hrrr"] = run
            break
    syn = top.replace(hour=top.hour - top.hour % 6)
    for back in range(0, 4):
        run = fmt_run(syn - dt.timedelta(hours=6 * back))
        if out["hrrrExt"] is None and HRRR_EXT_MAX_FH in s3_available_fhs("hrrr", run):
            out["hrrrExt"] = run
        if out["gfs"] is None and set(range(1, GFS_MAX_FH + 1)) <= s3_available_fhs("gfs", run):
            out["gfs"] = run
        if out["hrrrExt"] and out["gfs"]:
            break
    return out


def _missing_jobs(kind: str, run: str, max_fh: int) -> list[tuple[str, str, int]]:
    have = ingested_fhs(kind, run)
    return [(kind, run, fh) for fh in range(1, max_fh + 1) if fh not in have]


@app.function(
    schedule=modal.Cron("5,20,35,50 * * * *"),
    volumes={"/data": vol},
    cpu=0.25,
    memory=512,
    timeout=1500,
    max_containers=1,
)
def ingest_tick() -> dict:
    """Every 15 minutes: cache any newly published run, then prune old ones."""
    _reload_quietly()
    now = utcnow()
    pub = published_runs(now)
    jobs: list[tuple[str, str, int]] = []
    if pub["hrrr"]:
        jobs += _missing_jobs("hrrr", pub["hrrr"], HRRR_MAX_FH)
    if pub["hrrrExt"]:
        jobs += [j for j in _missing_jobs("hrrr", pub["hrrrExt"], HRRR_EXT_MAX_FH) if j not in jobs]
    if pub["gfs"]:
        jobs += _missing_jobs("gfs", pub["gfs"], GFS_MAX_FH)
    results = list(ingest_one.map(jobs, return_exceptions=True)) if jobs else []
    failed = [str(r) for r in results if not (isinstance(r, dict) and r.get("ok"))]
    _reload_quietly()
    pruned = prune()
    summary = {"published": pub, "jobs": len(jobs), "failed": failed[:5], "nFailed": len(failed), "pruned": pruned}
    print(json.dumps(summary))
    return summary


def prune() -> list[str]:
    """Keep the newest 3 HRRR runs plus the newest 2 extended (00/06/12/18Z) runs, and the newest 2 GFS runs."""
    removed = []
    hr = ingested_runs("hrrr")
    keep = set(hr[-3:]) | set([r for r in hr if int(r[8:]) % 6 == 0][-2:])
    gf = ingested_runs("gfs")
    keep_g = set(gf[-2:])
    for kind, runs, k in (("hrrr", hr, keep), ("gfs", gf, keep_g)):
        for run in runs:
            if run not in k:
                shutil.rmtree(f"{DATA_ROOT}/{kind}/{run}", ignore_errors=True)
                removed.append(f"{kind}/{run}")
    if removed:
        vol.commit()
    return removed


@app.function(
    volumes={"/data": vol},
    secrets=[secret],
    cpu=0.25,
    memory=2048,
    timeout=170,
    max_containers=2,
    scaledown_window=120,
)
@modal.concurrent(max_inputs=8)
@modal.asgi_app(label=APP_NAME)
def web():
    import numpy as np  # noqa: F401
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse, Response

    api = FastAPI(title="roadtripper-hrrr", docs_url=None, redoc_url=None, openapi_url=None)
    expected_key = os.environ["HRRR_TOKEN"].encode()
    state = {"reloaded": 0.0, "latest": None, "latest_at": 0.0}
    lock = threading.Lock()
    resp_cache: dict[str, bytes] = {}

    def err(status: int, code: str, message: str, **extra) -> JSONResponse:
        return JSONResponse(
            {"error": {"code": code, "message": message, **extra}},
            status_code=status,
            headers={"Cache-Control": "no-store"},
        )

    @api.middleware("http")
    async def auth(request: Request, call_next):
        got = request.headers.get(KEY_HEADER, "").encode()
        if not got or not hmac.compare_digest(got, expected_key):
            return err(401, "unauthorized", f"missing or wrong {KEY_HEADER} header")
        return await call_next(request)

    def reload(max_age: float) -> None:
        with lock:
            if time.time() - state["reloaded"] > max_age:
                _reload_quietly()
                state["reloaded"] = time.time()

    def latest_runs() -> dict:
        with lock:
            if state["latest"] and time.time() - state["latest_at"] < 60:
                return state["latest"]
        reload(45)
        runs = complete_runs()
        now = utcnow()
        stale = [
            k
            for k, limit in (("hrrr", 4), ("hrrrExt", 10), ("gfs", 13))
            if runs[k] is None or (now - parse_run(runs[k])).total_seconds() > limit * 3600
        ]
        cached = dict(runs)
        if stale:
            # Cache is empty or behind (first deploy, or the schedule is failing): advertise what NOAA has
            # published; /grid will ingest it on demand.
            pub = published_runs(now)
            for k in stale:
                if pub[k] and (runs[k] is None or pub[k] > runs[k]):
                    runs[k] = pub[k]
        out = {"runs": runs, "cached": {k: runs[k] is not None and runs[k] == cached[k] for k in runs}}
        with lock:
            state["latest"], state["latest_at"] = out, time.time()
        return out

    @api.get("/latest")
    def latest():
        try:
            lr = latest_runs()
        except Exception as e:
            return err(502, "upstream_error", f"could not determine available runs: {e}")
        runs = lr["runs"]
        token = "-".join(runs[k] or "0" for k in ("hrrr", "hrrrExt", "gfs"))
        if token == "0-0-0":
            return err(503, "no_runs", "no model run is available yet")

        def describe(k: str, model: str, max_fh: int):
            if not runs[k]:
                return None
            r = parse_run(runs[k])
            return {
                "model": model,
                "run": runs[k],
                "runUtc": iso(r),
                "firstValidUtc": iso(r + dt.timedelta(hours=1)),
                "lastValidUtc": iso(r + dt.timedelta(hours=max_fh)),
                "maxForecastHour": max_fh,
                "cached": lr["cached"][k],
            }

        parts = [
            describe("hrrr", "hrrr", HRRR_EXT_MAX_FH if runs["hrrr"] == runs["hrrrExt"] else HRRR_MAX_FH),
            describe("hrrrExt", "hrrr", HRRR_EXT_MAX_FH),
            describe("gfs", "gfs", GFS_MAX_FH),
        ]
        have = [p for p in parts if p]
        hr = [p for p in parts[:2] if p]
        body = {
            "token": token,
            "hrrr": parts[0],
            "hrrrExt": parts[1],
            "gfs": parts[2],
            "coverage": {
                "startUtc": min(p["firstValidUtc"] for p in have),
                "endUtc": max(p["lastValidUtc"] for p in have),
                "hrrrEndUtc": max(p["lastValidUtc"] for p in hr) if hr else None,
            },
            "grid": {
                "steps": list(ALLOWED_STEPS),
                "defaultStep": 0.1,
                "maxWindowHours": MAX_WINDOW_HOURS,
                "maxValues": MAX_VALUES,
                "hrrrDomain": "CONUS (HRRR 3 km Lambert grid); GFS frames cover 20..55 N, 135..59 W",
            },
            "attribution": "NOAA HRRR / GFS via NOAA Open Data",
        }
        return JSONResponse(body, headers={"Cache-Control": "public, max-age=120"})

    @api.get("/grid")
    def grid(request: Request):
        qp = request.query_params
        try:
            box_i = []
            for name in ("south", "west", "north", "east"):
                raw = qp.get(name)
                if raw is None or not re.fullmatch(r"-?\d{1,3}", raw):
                    raise ValueError(f"{name} is required and must be a whole number of degrees")
                box_i.append(int(raw))
            s, w, n, e = box_i
            if not (-90 <= s < n <= 90 and -180 <= w < e <= 180):
                raise ValueError("need south < north and west < east, within -90..90 / -180..180")
            step = float(qp.get("step", "0.1"))
            if step not in ALLOWED_STEPS:
                raise ValueError(f"step must be one of {list(ALLOWED_STEPS)}")
            if "start" not in qp or "end" not in qp:
                raise ValueError("start and end are required (YYYYMMDDHH, UTC)")
            start, end = parse_run(qp["start"]), parse_run(qp["end"])
            hours = int((end - start).total_seconds() // 3600) + 1
            if hours < 1 or hours > MAX_WINDOW_HOURS:
                raise ValueError(f"window must be 1..{MAX_WINDOW_HOURS} hours, end >= start")
            box = (s, w, n, e, step)
            lats, lngs = lattice_axes(*box)
            if len(lats) * len(lngs) * hours > MAX_VALUES:
                raise ValueError(
                    f"request too large: {len(lats)} x {len(lngs)} cells x {hours} hours exceeds {MAX_VALUES}; "
                    "use a coarser step, a smaller box or a shorter window"
                )
            pinned = "run" in qp
            if pinned:
                token = qp["run"]
            else:
                runs = latest_runs()["runs"]
                token = "-".join(runs[k] or "0" for k in ("hrrr", "hrrrExt", "gfs"))
            parts = split_token(token)
        except ValueError as ex:
            return err(400, "bad_request", str(ex))
        except Exception as ex:
            return err(502, "upstream_error", f"could not determine available runs: {ex}")

        now = utcnow()
        for p, max_age in zip(parts, MAX_RUN_AGE_H):
            if p is None:
                continue
            age_h = (now - parse_run(p)).total_seconds() / 3600
            if age_h < 0:
                return err(400, "bad_request", f"run {p} is in the future")
            if age_h > max_age:
                return err(410, "run_expired", f"run {p} is too old to serve; call /latest for a current token")

        frames = plan_frames(token, start, end)
        if not frames:
            return err(
                404,
                "no_coverage",
                "no run in the token covers any hour of the requested window; call /latest for the coverage",
                token=token,
            )
        cache_key = hashlib.sha1(f"{token}|{box}|{qp['start']}|{qp['end']}".encode()).hexdigest()
        body = resp_cache.get(cache_key)
        timing = "cached"
        if body is None:
            t_0 = time.time()
            missing = [f for f in frames if not os.path.exists(frame_path(f["kind"], f["run"], f["fh"]))]
            if missing:
                reload(0)
                missing = [f for f in frames if not os.path.exists(frame_path(f["kind"], f["run"], f["fh"]))]
            if missing:
                # Cache miss: ingest the missing forecast hours now, in parallel containers.
                jobs = [(f["kind"], f["run"], f["fh"]) for f in missing]
                try:
                    results = list(ingest_one.map(jobs, return_exceptions=True))
                except Exception as ex:
                    return err(502, "ingest_failed", f"on-demand ingest failed: {ex}")
                bad = [r for r in results if not (isinstance(r, dict) and r.get("ok"))]
                if bad:
                    first = bad[0]
                    detail = first.get("error") if isinstance(first, dict) else repr(first)
                    return err(
                        503,
                        "run_not_ready",
                        f"{len(bad)} of {len(jobs)} forecast hours could not be loaded ({detail}); call /latest and retry",
                        token=token,
                    )
                reload(0)
            t_1 = time.time()
            try:
                # First access to a Volume file costs a round trip to object storage, so read widely in parallel.
                # A box covering most of CONUS reads up to 22 MB per frame, so fewer at a time.
                hix = hrrr_index(*box)
                nblk = (hix["blocks"][1] - hix["blocks"][0] + 1) * (hix["blocks"][3] - hix["blocks"][2] + 1) if hix else 1
                with ThreadPoolExecutor(max_workers=32 if nblk <= 40 else 10) as ex:
                    arrays = list(ex.map(lambda f: read_frame(f["kind"], f["run"], f["fh"], box), frames))
            except FileNotFoundError as ex2:
                return err(503, "cache_unavailable", f"cached frame vanished: {ex2}; retry")
            t_2 = time.time()
            body = encode_grid(token, box, frames, arrays)
            timing = f"prepare={t_1 - t_0:.2f}s read={t_2 - t_1:.2f}s encode={time.time() - t_2:.2f}s ingested={len(missing)}"
            with lock:
                if len(resp_cache) >= 6:
                    resp_cache.pop(next(iter(resp_cache)))
                resp_cache[cache_key] = body
        cc = "public, max-age=604800, immutable" if pinned else "public, max-age=300"
        return Response(
            body,
            media_type="application/octet-stream",
            headers={
                "Cache-Control": cc,
                "X-Run-Token": token,
                "X-Timing": timing,
                "ETag": f'"{hashlib.sha1(body).hexdigest()}"',
            },
        )

    @api.exception_handler(404)
    async def not_found(request: Request, exc):
        return err(404, "not_found", "routes: GET /latest, GET /grid")

    @api.exception_handler(Exception)
    async def crashed(request: Request, exc):
        return err(500, "internal_error", f"{type(exc).__name__}: {exc}")

    return api
