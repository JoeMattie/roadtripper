# roadtripper-hrrr (Modal)

Serves NOAA HRRR (3 km, hourly, CONUS) forecast grids, continued with GFS 0.25 degree beyond HRRR's
48 hour horizon, on a regular lat/lon lattice. The browser reaches it only through the Cloudflare Worker
proxy at `/api/hrrr/*`, which adds the access key. Client: `src/lib/weather/hrrrGrid.ts`.

Everything is in `hrrr_service.py`; its docstrings are the reference for the data path, the cache layout
and the wire format.

## Deploy

```sh
# from the repo root; the Modal CLI lives in .venv-modal, token profile "joemattie"
MODAL_PROFILE=joemattie .venv-modal/bin/modal deploy modal/hrrr_service.py
```

Base URL: `https://joemattie--roadtripper-hrrr.us-east.modal.run`

One-time setup (already done): the Modal Secret `roadtripper-hrrr` holds `HRRR_TOKEN`, the same value
as `HRRR_TOKEN` in `.env.local` and in the Worker's secrets. To rotate it, write the new value to a JSON
file outside the repo and run

```sh
.venv-modal/bin/modal secret create roadtripper-hrrr --from-json /path/to/hrrr.json --force --profile joemattie
```

(`{"HRRR_TOKEN": "..."}`), delete the file, redeploy, and update the Worker secret.

Useful commands:

```sh
export MODAL_PROFILE=joemattie
.venv-modal/bin/modal run modal/hrrr_service.py::ingest_tick   # ingest now (same code as the schedule)
.venv-modal/bin/modal app logs roadtripper-hrrr                # schedule and request logs
.venv-modal/bin/modal volume ls roadtripper-hrrr-cache v1/hrrr # cached runs
.venv-modal/bin/modal billing summary                          # spend this month
.venv-modal/bin/modal app stop roadtripper-hrrr                # stops the schedule and the endpoint
```

The `modal/` folder must not contain an `__init__.py` (it would shadow the `modal` package).

## API

Every request needs the header `x-roadtripper-key: <HRRR_TOKEN>`; otherwise 401. Errors are JSON:
`{"error": {"code": "...", "message": "..."}}` with status 400, 401, 404, 410, 502 or 503.

`GET /latest` returns the runs in use and what they cover (cache it for 2 minutes at most):

```json
{
  "token": "2026111404-2026111400-2026111400",
  "hrrr":    {"model": "hrrr", "run": "2026111404", "firstValidUtc": "...", "lastValidUtc": "...", "maxForecastHour": 18, "cached": true},
  "hrrrExt": {"model": "hrrr", "run": "2026111400", "maxForecastHour": 48, "...": "..."},
  "gfs":     {"model": "gfs",  "run": "2026111400", "maxForecastHour": 120, "...": "..."},
  "coverage": {"startUtc": "2026-11-14T01:00:00Z", "endUtc": "2026-11-19T00:00:00Z", "hrrrEndUtc": "2026-11-16T00:00:00Z"}
}
```

`GET /grid?south=32&west=-125&north=46&east=-116&start=2026111406&end=2026111512&step=0.1&run=<token>`

- `south west north east`: whole degrees. `start end`: `YYYYMMDDHH` UTC, at most 132 hours.
- `step`: 0.05, 0.1 (default), 0.125, 0.2 or 0.25 degrees. Cells x hours is capped at 3.5 million.
- `run`: the token from `/latest`. With it the response is immutable (`Cache-Control: public,
  max-age=604800, immutable`) and byte-identical for the same URL. Without it the newest runs are used
  and the response is cacheable for 5 minutes.
- Each hour comes from the first run in the token that covers it: the newest HRRR run (forecast hours
  1 to 18), then the newest 00/06/12/18Z HRRR run (to 48), then GFS (to 120). Hours nothing covers are
  left out. The header says which run fed each frame.
- Response: `application/octet-stream` in the "RTG1" format described in `encode_grid` (JSON header,
  then a zlib stream of int16 planes). It is already compressed; pass it through unchanged.
- Fields: `windU`, `windV` (km/h, eastward / northward, earth-relative, 1 km/h steps), `gustKph`
  (1 km/h), `precipMm` (mm in the hour ending at the frame time, 0.05 mm), `tempC` (0.25 C).
- `X-Timing` reports where the time went (`cached`, or prepare / read / encode seconds).

## How it runs

- `ingest_tick` runs every 15 minutes (`:05 :20 :35 :50`). It lists the NOAA buckets, and if a newer run
  is completely published (HRRR to f18, a 00/06/12/18Z HRRR run to f48, GFS to f120) it fans the missing
  forecast hours out to `ingest_one` containers (`.map`, at most 8), then prunes: the newest 3 HRRR runs,
  the newest 2 extended HRRR runs and the newest 2 GFS runs are kept.
  Observed publication times: HRRR f18 about 1 h 25 min after the cycle, f48 about 1 h 50 min, GFS f120
  about 4 h. So `/latest` moves to a new HRRR run about 1 h 35 min to 1 h 50 min after its cycle.
- `ingest_one` downloads five GRIB messages for one forecast hour by byte range (about 8 MB for HRRR),
  decodes them with ecCodes, rotates HRRR winds to earth-relative, and writes int16 arrays to the Volume
  `roadtripper-hrrr-cache`: about 22 MB per HRRR hour (full CONUS, native 3 km grid in 128 x 128 blocks)
  and 0.4 MB per GFS hour (20..55 N, 135..59 W).
- `web` (FastAPI, at most 2 containers, 8 concurrent requests each, scales to zero after 2 minutes)
  reads only the blocks under the requested box, interpolates bilinearly to the lattice and encodes.
  If a frame of the requested token is not cached (first deploy, or a token for a pruned run) it ingests
  the missing hours on demand with the same `.map` before answering. A token naming a run older than
  6 h (HRRR), 14 h (extended HRRR) or 18 h (GFS) gets 410 `run_expired`: call `/latest` again.

## Cost

Prices (`modal billing rates`, November 2026): CPU $0.0473 per core-hour, memory $0.008 per GiB-hour,
Volumes $0.09 per GiB-month (the pricing page lists 1 TiB of Volume storage free), egress $0.04 per GiB.

What is ingested per day: 24 HRRR runs x 18 hours + 4 extended runs x 30 more hours = 552 HRRR hours,
and 4 GFS runs x 120 hours = 480 GFS hours, about 1,030 `ingest_one` calls.

Measured on 2026-11-14 (`modal billing report --for today --show-resources`):

- First complete ingest, 66 HRRR + 120 GFS forecast hours: $0.0045 CPU + $0.0011 memory = $0.0056,
  about 1.8 core-seconds per forecast hour. Modal billed the CPU actually used, not the reservation.
- Deployed app over its first half hour (one scheduled HRRR run, one on-demand ingest of 16 hours and
  about 70 test requests): $0.011 in total.

Extrapolated: ingest about $0.03 to $0.05 a day, so roughly $1 to $1.50 a month; the 96 daily schedule
ticks and normal personal use of the endpoint add well under $1. Expect $1.50 to $2.50 a month in
total, inside the plan's included credits. This is an extrapolation from under an hour of metering:
check `modal billing summary` after the first full day.

What drives the cost, largest first:

1. Ingest compute: about 1,030 forecast hours per day at 1 to 3 container-seconds each.
2. Container idle time: every fan-out container and every request leaves a container alive for a short
   while (`scaledown_window`: 5 s for ingest, 120 s for the endpoint).
3. Storage: about 3 GB live, but deleted runs can stay billable for a few days, so the Volume can show
   tens of GB. Free while Modal's Volume allowance applies.
4. Requests: roughly 1 to 4 CPU-seconds each when not already cached at the edge, plus 1 MB of egress.

To spend less: ingest fewer runs (for example change the cron to hourly at `:40` and skip non-synoptic
runs), or delete the schedule entirely and rely on on-demand ingest (first request for a new run then
takes roughly 20 to 60 seconds instead of about 1).
