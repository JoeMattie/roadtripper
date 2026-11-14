# Roadtripper: animated road-trip forecast POC

## Goal
Build a small web app that plays a proposed drive forward in time on a map, showing the vehicle's estimated position against changing forecast weather. The immediate test case is San Diego to Portland via I-5 in an RV, leaving Friday at 10 or 11 p.m. Pacific. Traffic prediction is a bonus, not a prerequisite.

## Core experience
- Enter origin, destination, departure date/time, and optional waypoints. Allow an overall speed adjustment and stop durations so the timeline is not locked to a car's ETA.
- Show the route on a map with a vehicle marker. Play, pause, scrub, and adjust playback speed. Show local time, elapsed time, and remaining distance.
- Animate a **forecast weather layer synchronized to the simulated clock**, with switches for precipitation and wind/gusts. Also show the forecast at the vehicle's position as it moves. This must be forecast data, not live radar presented as future weather.
- Show a route timeline with sampled wind speed/direction/gusts, precipitation, temperature, and relevant alerts if a practical source is available. Make it easy to jump to a hazardous segment.
- Let the user change departure time and immediately see how weather exposure changes. Show forecast issue time, coverage limits, and missing data.

## Suggested POC approach
- React + TypeScript and MapLibre for the map. Keep the app small; no accounts, database, or deployment infrastructure required for the first pass. [OpenFreeMap](https://openfreemap.org/) advertises a free basemap without a key.
- Use [TomTom Routing](https://docs.tomtom.com/routing-api/documentation/tomtom-maps/v1/product-information/introduction) for route geometry and segment durations. It supports future departures and historic-traffic-based travel time; hide it behind an adapter so it can be replaced. TomTom currently lists [20,000 free routing requests/month](https://docs.tomtom.com/pricing); confirm current limits, key requirements, and display and storage terms before combining its data with another basemap.
- Sample the route by travel time or distance, retain route segment durations, and map each sample to an absolute arrival timestamp including stops. Interpolate the vehicle's position between samples. Clearly label traffic-adjusted versus baseline estimates; do not distribute a single traffic delay uniformly and imply segment-level precision.
- Fetch hourly forecasts at sampled points from [Open-Meteo](https://open-meteo.com/en/docs), including wind direction, sustained wind, gusts, and precipitation. Cache by location and forecast run, handle time zones, and interpolate carefully. Its free API is **noncommercial**, which is appropriate only if this POC qualifies.
- **The forecast map layer is the main technical spike.** Investigate a legitimate provider for time-indexed forecast raster/vector tiles with usable free terms, or render a coarse forecast grid from model data. A viable first experiment is a bounded, cached grid around the route, with interpolated wind arrows or precipitation colors animated by forecast hour. Label it as a model approximation, not radar. Do not imply sparse route samples are a complete weather field. If a real animated layer is infeasible within the POC budget, ship route-aligned forecast markers and timeline first, and clearly label the limitation. [RainViewer's future radar was discontinued](https://www.rainviewer.com/api/transition-faq.html), so it is not a shortcut for this layer.
- Traffic prediction should use a provider's actual departure-time routing data, not invented traffic. Show it as an estimate; leave it disabled with a clear explanation if credentials, coverage, or cost block it.
- Keep time in UTC internally; display local times. Stops shift downstream ETAs. When departure changes, recalculate traffic-aware routing where supported before realigning weather. Cache data rather than fetch on each animation frame. Distinguish forecast valid time from fetch/model time and bound grid sampling and request count.

## Acceptance test
For 10 p.m. and 11 p.m. San Diego to Portland departures, generate the I-5 route, play and scrub through the trip, and show position plus time-aligned forecast. Check the Weed/Shasta Valley segment and verify its displayed arrival time and wind/gust values against the underlying API response. Departure-time changes must shift the forecast correctly across midnight and time zones. Handle unavailable forecast periods gracefully.

## Deliverable
A runnable local POC, setup instructions and `.env.example`, plus a short note on data sources, quotas, attribution, limitations, and what would be required for a public or commercial version. No paid signup required and no API key committed to the repo. This is planning support, not a replacement for live Caltrans or TripCheck restrictions.
