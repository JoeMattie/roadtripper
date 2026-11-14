/**
 * Real ODOT TripCheck API records, trimmed. Generated from responses fetched 2026-11-13 22:00 PST
 * (Incidents, Rw/Reports, Dms/Status, Dms/Inventory); do not edit by hand. Long comments are cut
 * at 420 characters and the Web Mercator geometry strings are removed; nothing else is changed.
 */
export const ODOT_INCIDENTS = {
  "organization-information": {
    "organization-id": "us.or..dot",
    "organization-name": "ODOT",
    "last-update-time": "2026-11-14T05:59:47.099Z"
  },
  "incidents": [
    {
      "incident-id": "690736",
      "event-id": "24T041563",
      "event-type-id": "RW",
      "event-subtype-id": "325",
      "update-time": "2026-10-12T10:10:40-07:00",
      "create-time": "2024-05-16T05:20:38.947-07:00",
      "is-active": "true",
      "impact-id": "1",
      "impact-desc": "Estimated delay under 20 minutes",
      "headline": "Road construction is occurring. Prepare to slow. Watch for workers.",
      "comments": "Crews working daily, Sunday through Thursday with occasional night and weekend work. Up to two lanes closed nightly in either direction on I-5 from 8 p.m. to 8 a.m. Other roads in the project area to have single lane closures as needed from 9 p.m. to 6 a.m. Reduced speed to 55 mph in the work zone. \n<!--Links Start Here-->\n[Link to Additional Information](https://www.oregon.gov/odot/projects/pages/project-details.asp",
      "location": {
        "location-name": "PACIFIC",
        "route-id": "I5",
        "hwy-id": "001",
        "direction": "NB",
        "geometry-wkt-line": "",
        "start-location": {
          "location-desc": "I-5, 5 miles North of Woodburn",
          "start-lat": 45.21797,
          "start-long": -122.81985,
          "start-milepost": 277.39
        },
        "end-location": {
          "location-desc": "I-5, 5 miles South of Wilsonville",
          "end-lat": 45.24388,
          "end-long": -122.7992,
          "end-milepost": 279.45,
          "end-point-geometry-wkt": "POINT (-13669944.41382136 5659997.4620475993)"
        }
      },
      "travel-lanes": {
        "decreasing-direction": "SB",
        "decreasing-lane-count": 3,
        "increasing-direction": "NB",
        "increasing-lane-count": 3,
        "lane-edge-reference": "left",
        "affected-lanes": []
      },
      "off-hwy-lanes": {
        "affected-lanes": []
      },
      "schedule": {
        "project-schedule": {
          "start-date-time": "2024-05-27T08:00:00",
          "end-date-time": "2027-10-29T08:00:00"
        }
      },
      "info-url": "",
      "files": []
    },
    {
      "incident-id": "831146",
      "event-id": "26T118948",
      "event-type-id": "VH",
      "event-subtype-id": "405",
      "update-time": "2026-11-13T21:49:34-08:00",
      "create-time": "2026-11-13T20:46:57.393-08:00",
      "is-active": "true",
      "impact-id": "1",
      "impact-desc": "Estimated delay under 20 minutes",
      "headline": "A disabled vehicle is creating a hazard. Prepare to slow or move over for worker safety.",
      "comments": "",
      "location": {
        "location-name": "PACIFIC",
        "route-id": "I5",
        "hwy-id": "001",
        "direction": "NB",
        "geometry-wkt-line": "",
        "start-location": {
          "location-desc": "I-5, 1 mile South of Wilsonville",
          "start-lat": 45.28924,
          "start-long": -122.76927,
          "start-milepost": 283.0
        },
        "end-location": {}
      },
      "travel-lanes": {
        "decreasing-direction": "SB",
        "decreasing-lane-count": 3,
        "increasing-direction": "NB",
        "increasing-lane-count": 4,
        "lane-edge-reference": "left",
        "affected-lanes": [
          {
            "lane-id": "D",
            "lane-type": "right-lane",
            "direction": "NB"
          }
        ]
      },
      "off-hwy-lanes": {
        "affected-lanes": []
      },
      "schedule": {
        "project-schedule": {}
      },
      "info-url": "",
      "files": []
    },
    {
      "incident-id": "767202",
      "event-id": "25T084236",
      "event-type-id": "RW",
      "event-subtype-id": "325",
      "update-time": "2026-10-21T17:15:27-07:00",
      "create-time": "2025-10-09T20:28:15.617-07:00",
      "is-active": "true",
      "impact-id": "1",
      "impact-desc": "Estimated delay under 20 minutes",
      "headline": "Road construction is occurring. Prepare to slow. Watch for workers.",
      "comments": "Expect intermittent lane,ramp and shoulder closures Sunday – Friday from 7 a.m. – 7 p.m. \n<!--Links Start Here-->\n[Link to additional information](https://gcc02.safelinks.protection.outlook.com/?url=https%3A%2F%2Fwww.oregon.gov%2Fodot%2Fprojects%2Fpages%2Fproject-details.aspx%3Fproject%3D21674&data=05%7C02%7CCarter.B.HARPER%40odot.oregon.gov%7C317a6bfac3c14ad58b8808de0b344b86%7C28b0d01346bc4a648d861c8a31cf590d%7C0%7C",
      "location": {
        "location-name": "PACIFIC",
        "route-id": "I5",
        "hwy-id": "001",
        "direction": "NB",
        "geometry-wkt-line": "",
        "start-location": {
          "location-desc": "I-5, Intersection with Pacific Highway ORE99",
          "start-lat": 42.46462,
          "start-long": -123.32269,
          "start-milepost": 58.18
        },
        "end-location": {
          "location-desc": "I-5, 9 miles North of Grants Pass",
          "end-lat": 42.57219,
          "end-long": -123.37252,
          "end-milepost": 66.7,
          "end-point-geometry-wkt": "POINT (-13733766.104282958 5247079.8546082629)"
        }
      },
      "travel-lanes": {
        "decreasing-direction": "SB",
        "decreasing-lane-count": 2,
        "increasing-direction": "NB",
        "increasing-lane-count": 2,
        "lane-edge-reference": "left",
        "affected-lanes": [
          {
            "lane-id": "S",
            "lane-type": "shoulder",
            "direction": "NB"
          },
          {
            "lane-id": "S",
            "lane-type": "shoulder",
            "direction": "SB"
          }
        ]
      },
      "off-hwy-lanes": {
        "affected-lanes": []
      },
      "schedule": {
        "project-schedule": {}
      },
      "info-url": "",
      "files": []
    },
    {
      "incident-id": "829401",
      "event-id": "26T115425",
      "event-type-id": "RW",
      "event-subtype-id": "325",
      "update-time": "2026-11-06T21:36:41-08:00",
      "create-time": "2026-11-04T12:07:17.227-08:00",
      "is-active": "false",
      "impact-id": "0",
      "impact-desc": "Informational Only",
      "headline": ": I-5 northbound on-ramp from the Morrison Bridge is closed 10 p.m. Friday, Nov. 13 to 8 a.m. Saturday, Nov. 14.",
      "comments": "Project Description: In partnership with Multnomah County, City of Portland and TriMet, we will remove the existing stairs located under the deck of the Morrison Bridge in Portland to improve safety. The stairs were designed to allow pedestrians to cross under the I-5 northbound on-ramp from the Morrison Bridge. However, the structure of the stairs is damaged and unsafe. The stairs are separating from their supports ",
      "location": {
        "location-name": "PACIFIC",
        "route-id": "I5",
        "hwy-id": "001",
        "direction": "NB",
        "geometry-wkt-line": "",
        "start-location": {
          "location-desc": "I-5, Interstate 84",
          "start-lat": 45.51701,
          "start-long": -122.66701,
          "start-milepost": 301.08
        },
        "end-location": {}
      },
      "travel-lanes": {
        "decreasing-direction": "SB",
        "decreasing-lane-count": 3,
        "increasing-direction": "NB",
        "increasing-lane-count": 3,
        "lane-edge-reference": "left",
        "affected-lanes": []
      },
      "off-hwy-lanes": {
        "affected-lanes": []
      },
      "schedule": {
        "project-schedule": {
          "start-date-time": "2026-11-13T22:00:00",
          "end-date-time": "2026-11-14T08:00:00"
        }
      },
      "info-url": "",
      "files": []
    },
    {
      "incident-id": "831148",
      "event-id": "26T118951",
      "event-type-id": "OB",
      "event-subtype-id": "265",
      "update-time": "2026-11-13T21:33:01-08:00",
      "create-time": "2026-11-13T21:01:38.443-08:00",
      "is-active": "true",
      "impact-id": "7",
      "impact-desc": "No to Minimum Delay",
      "headline": "Hazardous debris is causing minimal delay to traffic. Use caution.",
      "comments": "",
      "location": {
        "location-name": "PACIFIC",
        "route-id": "I5",
        "hwy-id": "001",
        "direction": "SB",
        "geometry-wkt-line": "",
        "start-location": {
          "location-desc": "I-5, 1 mile North of I-405 South Interchange",
          "start-lat": 45.49695,
          "start-long": -122.6735,
          "start-milepost": 299.5
        },
        "end-location": {}
      },
      "travel-lanes": {
        "decreasing-direction": "SB",
        "decreasing-lane-count": 3,
        "increasing-direction": "NB",
        "increasing-lane-count": 3,
        "lane-edge-reference": "left",
        "affected-lanes": []
      },
      "off-hwy-lanes": {
        "affected-lanes": []
      },
      "schedule": {
        "project-schedule": {}
      },
      "info-url": "",
      "files": []
    },
    {
      "incident-id": "831135",
      "event-id": "26T118929",
      "event-type-id": "RW",
      "event-subtype-id": "330",
      "update-time": "2026-11-13T19:43:40-08:00",
      "create-time": "2026-11-13T19:43:05.85-08:00",
      "is-active": "true",
      "impact-id": "4",
      "impact-desc": "Closure",
      "headline": "Roadwork has the SB exit 8 for OR-43 closed. Use an alternate route. Ramps Affected.",
      "comments": "",
      "location": {
        "location-name": "EAST PORTLAND FREEWAY",
        "route-id": "I205",
        "hwy-id": "064",
        "direction": "SB",
        "geometry-wkt-line": "",
        "start-location": {
          "location-desc": "I-205, West Linn",
          "start-lat": 45.35528,
          "start-long": -122.62146,
          "start-milepost": 8.0
        },
        "end-location": {}
      },
      "travel-lanes": {
        "decreasing-direction": "SB",
        "decreasing-lane-count": 2,
        "increasing-direction": "NB",
        "increasing-lane-count": 2,
        "lane-edge-reference": "left",
        "affected-lanes": []
      },
      "off-hwy-lanes": {
        "affected-lanes": [
          {
            "lane-id": "OF",
            "lane-type": "off-ramp",
            "direction": "SB"
          }
        ]
      },
      "schedule": {
        "project-schedule": {}
      },
      "info-url": "",
      "files": []
    },
    {
      "incident-id": "829516",
      "event-id": "26T115667",
      "event-type-id": "MS",
      "event-subtype-id": "466",
      "update-time": "2026-11-11T08:17:43-08:00",
      "create-time": "2026-11-05T06:14:15.203-08:00",
      "is-active": "true",
      "impact-id": "5",
      "impact-desc": "Seasonal Closure",
      "headline": "The highway is closed for the season. Use an alternate route.",
      "comments": "<!--Links Start Here-->\n[Link to Additional Information](https://www.oregon.gov/odot/regions/pages/mckenzie-highway.aspx)",
      "location": {
        "location-name": "MCKENZIE",
        "route-id": "OR242",
        "hwy-id": "015",
        "direction": "",
        "geometry-wkt-line": "",
        "start-location": {
          "location-desc": "ORE242, 7 miles East of Intersection with McKenzie Highway ORE126",
          "start-lat": 44.16797,
          "start-long": -121.96464,
          "start-milepost": 61.91
        },
        "end-location": {
          "location-desc": "ORE242, 6 miles West of Sisters",
          "end-lat": 44.30757,
          "end-long": -121.68497,
          "end-milepost": 85.3
        }
      },
      "travel-lanes": {
        "decreasing-direction": "WB",
        "decreasing-lane-count": 1,
        "increasing-direction": "EB",
        "increasing-lane-count": 1,
        "lane-edge-reference": "left",
        "affected-lanes": [
          {
            "lane-id": "A",
            "lane-type": "lane",
            "direction": "EB"
          },
          {
            "lane-id": "M",
            "lane-type": "median",
            "direction": "EB"
          },
          {
            "lane-id": "S",
            "lane-type": "shoulder",
            "direction": "EB"
          },
          {
            "lane-id": "A",
            "lane-type": "lane",
            "direction": "WB"
          },
          {
            "lane-id": "M",
            "lane-type": "median",
            "direction": "WB"
          },
          {
            "lane-id": "S",
            "lane-type": "shoulder",
            "direction": "WB"
          }
        ]
      },
      "off-hwy-lanes": {
        "affected-lanes": []
      },
      "schedule": {
        "project-schedule": {}
      },
      "info-url": "",
      "files": []
    },
    {
      "incident-id": "828424",
      "event-id": "26T113467",
      "event-type-id": "MS",
      "event-subtype-id": "7",
      "update-time": "2026-10-30T06:51:17-07:00",
      "create-time": "2026-10-29T09:28:16.403-07:00",
      "is-active": "true",
      "impact-id": "5",
      "impact-desc": "Seasonal Closure",
      "headline": "Carter Park rest area is closed for the season.",
      "comments": "",
      "location": {
        "location-name": "PENDLETON-JOHN DAY",
        "route-id": "US395",
        "hwy-id": "028",
        "direction": "",
        "geometry-wkt-line": "",
        "start-location": {
          "location-desc": "US395, 4 miles South of Long Creek",
          "start-lat": 44.68511,
          "start-long": -119.10464,
          "start-milepost": 93.3
        },
        "end-location": {}
      },
      "travel-lanes": {
        "decreasing-direction": "NB",
        "decreasing-lane-count": 1,
        "increasing-direction": "SB",
        "increasing-lane-count": 1,
        "lane-edge-reference": "left",
        "affected-lanes": []
      },
      "off-hwy-lanes": {
        "affected-lanes": []
      },
      "schedule": {
        "project-schedule": {}
      },
      "info-url": "",
      "files": []
    },
    {
      "incident-id": "776079",
      "event-id": "25T102191",
      "event-type-id": "OB",
      "event-subtype-id": "270",
      "update-time": "2026-09-05T15:03:59-07:00",
      "create-time": "2025-12-12T02:22:17.5-08:00",
      "is-active": "true",
      "impact-id": "4",
      "impact-desc": "Closure",
      "headline": "A landslide has occurred. Use an alternate route.",
      "comments": "<!--Links Start Here-->\n[Link to Additional Information](https://www.oregon.gov/odot/Regions/Pages/OR229.aspx)",
      "location": {
        "location-name": "SILETZ",
        "route-id": "OR229",
        "hwy-id": "181",
        "direction": "",
        "geometry-wkt-line": "",
        "start-location": {
          "location-desc": "ORE229, 10 miles North of Siletz",
          "start-lat": 44.80854,
          "start-long": -123.96581,
          "start-milepost": 14.2
        },
        "end-location": {
          "location-desc": "ORE229, 9 miles North of Siletz",
          "end-lat": 44.80135,
          "end-long": -123.95331,
          "end-milepost": 15.1
        }
      },
      "travel-lanes": {
        "decreasing-direction": "NB",
        "decreasing-lane-count": 1,
        "increasing-direction": "SB",
        "increasing-lane-count": 1,
        "lane-edge-reference": "left",
        "affected-lanes": [
          {
            "lane-id": "A",
            "lane-type": "lane",
            "direction": "NB"
          },
          {
            "lane-id": "M",
            "lane-type": "median",
            "direction": "NB"
          },
          {
            "lane-id": "S",
            "lane-type": "shoulder",
            "direction": "NB"
          },
          {
            "lane-id": "A",
            "lane-type": "lane",
            "direction": "SB"
          },
          {
            "lane-id": "M",
            "lane-type": "median",
            "direction": "SB"
          },
          {
            "lane-id": "S",
            "lane-type": "shoulder",
            "direction": "SB"
          }
        ]
      },
      "off-hwy-lanes": {
        "affected-lanes": []
      },
      "schedule": {
        "project-schedule": {}
      },
      "info-url": "",
      "files": []
    },
    {
      "incident-id": "831049",
      "event-id": "26T118740",
      "event-type-id": "OB",
      "event-subtype-id": "280",
      "update-time": "2026-11-13T14:20:11-08:00",
      "create-time": "2026-11-13T11:11:35.397-08:00",
      "is-active": "true",
      "impact-id": "6",
      "impact-desc": "Unconfirmed",
      "headline": "An unconfirmed report of a struck animal creating a hazard has been received. Use caution.",
      "comments": "",
      "location": {
        "location-name": "ANTELOPE",
        "route-id": "OR293",
        "hwy-id": "293",
        "direction": "",
        "geometry-wkt-line": "",
        "start-location": {
          "location-desc": "ORE293, 3 miles East of Intersection with The Dalles - California Highway US97",
          "start-lat": 44.84524,
          "start-long": -120.89833,
          "start-milepost": 2.99
        },
        "end-location": {}
      },
      "travel-lanes": {
        "decreasing-direction": "WB",
        "decreasing-lane-count": 1,
        "increasing-direction": "EB",
        "increasing-lane-count": 1,
        "lane-edge-reference": "left",
        "affected-lanes": []
      },
      "off-hwy-lanes": {
        "affected-lanes": []
      },
      "schedule": {
        "project-schedule": {}
      },
      "info-url": "",
      "files": []
    }
  ]
};

export const ODOT_RW_REPORTS = {
  "organization-information": {
    "organization-id": "us.or..dot",
    "organization-name": "ODOT",
    "last-update-time": "2026-11-14T05:58:42.777Z"
  },
  "road-weather-reports": [
    {
      "station-id": 170,
      "entry-time": "2026-11-13T20:01:31.713-08:00",
      "expiry-time": "2026-11-14T04:01:31.413-08:00",
      "location": {
        "location-name": "MT BACHELOR",
        "route-id": "HWY372",
        "hwy-id": "372",
        "start-location": {
          "start-lat": 43.99031,
          "start-long": -121.43015,
          "start-milepost": 9.0
        },
        "end-location": {
          "end-lat": 44.00237,
          "end-long": -121.66622,
          "end-milepost": 21.98
        }
      },
      "air-temperature": -0.6,
      "snowfall-accum-rate": -1.0,
      "adjacent-snow-depth": -1.0,
      "weather-conditions": {
        "weather-id": 7.0
      },
      "road-conditions": {
        "road-cond-id": 3.0
      },
      "commercial-vehicle-restriction": {
        "restriction-id": 0.0,
        "restriction-type": "No Restriction"
      },
      "driving-restriction": {
        "restriction-id": "A",
        "restriction-start-milepost": 0.0,
        "restriction-end-milepost": 0.0
      },
      "comments": ""
    },
    {
      "station-id": 45,
      "entry-time": "2026-11-13T20:03:04.62-08:00",
      "expiry-time": "2026-11-14T04:03:00-08:00",
      "location": {
        "location-name": "CANYON CREEK PASS",
        "route-id": "I5",
        "hwy-id": "1",
        "start-location": {
          "start-lat": 42.79014,
          "start-long": -123.26104,
          "start-milepost": 87.4
        },
        "end-location": {
          "end-lat": 42.93554,
          "end-long": -123.28446,
          "end-milepost": 99.1
        }
      },
      "air-temperature": 7.2,
      "snowfall-accum-rate": 0.0,
      "adjacent-snow-depth": 0.0,
      "weather-conditions": {
        "weather-id": 3.0
      },
      "road-conditions": {
        "road-cond-id": 1.0
      },
      "commercial-vehicle-restriction": {
        "restriction-id": 0.0,
        "restriction-type": "No Restriction"
      },
      "driving-restriction": {
        "restriction-id": "A",
        "restriction-start-milepost": 0.0,
        "restriction-end-milepost": 0.0
      },
      "comments": ""
    },
    {
      "station-id": 70,
      "entry-time": "2026-11-13T20:03:51.537-08:00",
      "expiry-time": "2026-11-14T04:03:00-08:00",
      "location": {
        "location-name": "SISKIYOU SUMMIT SB",
        "route-id": "I5",
        "hwy-id": "1",
        "direction": "SB",
        "start-location": {
          "start-lat": 42.14506,
          "start-long": -122.63873,
          "start-milepost": 11.0
        },
        "end-location": {
          "end-lat": 42.01901,
          "end-long": -122.61092,
          "end-milepost": 1.0
        }
      },
      "air-temperature": 2.2,
      "snowfall-accum-rate": 0.0,
      "adjacent-snow-depth": 0.0,
      "weather-conditions": {
        "weather-id": 5.0
      },
      "road-conditions": {
        "road-cond-id": 1.0
      },
      "commercial-vehicle-restriction": {
        "restriction-id": 0.0,
        "restriction-type": "No Restriction"
      },
      "driving-restriction": {
        "restriction-id": "A",
        "restriction-start-milepost": 0.0,
        "restriction-end-milepost": 0.0
      },
      "comments": ""
    },
    {
      "station-id": 71,
      "entry-time": "2026-11-13T20:03:45.81-08:00",
      "expiry-time": "2026-11-14T04:03:00-08:00",
      "location": {
        "location-name": "SISKIYOU SUMMIT NB",
        "route-id": "I5",
        "hwy-id": "1",
        "direction": "NB",
        "start-location": {
          "start-lat": 42.01897,
          "start-long": -122.60999,
          "start-milepost": 1.0
        },
        "end-location": {
          "end-lat": 42.14437,
          "end-long": -122.63824,
          "end-milepost": 11.0
        }
      },
      "air-temperature": 2.2,
      "snowfall-accum-rate": 0.0,
      "adjacent-snow-depth": 0.0,
      "weather-conditions": {
        "weather-id": 5.0
      },
      "road-conditions": {
        "road-cond-id": 1.0
      },
      "commercial-vehicle-restriction": {
        "restriction-id": 0.0,
        "restriction-type": "No Restriction"
      },
      "driving-restriction": {
        "restriction-id": "A",
        "restriction-start-milepost": 0.0,
        "restriction-end-milepost": 0.0
      },
      "comments": ""
    },
    {
      "station-id": 539,
      "entry-time": "2026-11-13T20:24:21.457-08:00",
      "expiry-time": "2026-11-14T04:24:21.167-08:00",
      "location": {
        "location-name": "TOLLGATE WB",
        "route-id": "OR204",
        "hwy-id": "330",
        "direction": "WB",
        "start-location": {
          "start-lat": 45.5677,
          "start-long": -117.9454,
          "start-milepost": 39.45
        },
        "end-location": {
          "end-lat": 45.790119,
          "end-long": -118.245596,
          "end-milepost": 10.59
        }
      },
      "air-temperature": 3.3,
      "snowfall-accum-rate": 0.0,
      "adjacent-snow-depth": 0.0,
      "weather-conditions": {
        "weather-id": 6.0
      },
      "road-conditions": {
        "road-cond-id": 1.0
      },
      "commercial-vehicle-restriction": {
        "restriction-id": 1.0,
        "restriction-type": "Limited Visibility"
      },
      "driving-restriction": {
        "restriction-id": "A",
        "restriction-start-milepost": 0.0,
        "restriction-end-milepost": 0.0
      },
      "comments": ""
    },
    {
      "station-id": 120,
      "entry-time": "2026-11-13T20:06:21.25-08:00",
      "expiry-time": "2026-11-14T04:06:20.943-08:00",
      "location": {
        "location-name": "BAKER VALLEY",
        "route-id": "I84",
        "hwy-id": "6",
        "start-location": {
          "start-lat": 45.03484,
          "start-long": -117.9313,
          "start-milepost": 285.0
        },
        "end-location": {
          "end-lat": 44.84378,
          "end-long": -117.81651,
          "end-milepost": 299.9
        }
      },
      "air-temperature": 11.7,
      "snowfall-accum-rate": 0.0,
      "adjacent-snow-depth": 0.0,
      "weather-conditions": {
        "weather-id": 5.0
      },
      "road-conditions": {
        "road-cond-id": 1.0
      },
      "commercial-vehicle-restriction": {
        "restriction-id": 0.0,
        "restriction-type": "No Restriction"
      },
      "driving-restriction": {
        "restriction-id": "0",
        "restriction-start-milepost": 0.0,
        "restriction-end-milepost": 0.0
      },
      "comments": "With areas of high winds."
    }
  ]
};

export const ODOT_DMS_STATUS = {
  "organization-information": {
    "organization-id": "us.or..dot",
    "organization-name": "ODOT",
    "last-update-time": "2026-11-13T21:58:48"
  },
  "dmsItems": [
    {
      "device-id": 178,
      "dms-device-status": "in service",
      "tocsEventId": "",
      "dmsCurrentMessage": {
        "phase1Line1": "SNOW ZONE",
        "phase1Line2": "",
        "phase1Line3": "",
        "phase2Line1": "CARRY CHAINS",
        "phase2Line2": "OR TRACTION",
        "phase2Line3": "TIRES"
      }
    },
    {
      "device-id": 16,
      "dms-device-status": "in service",
      "tocsEventId": "",
      "dmsCurrentMessage": {
        "phase1Line1": "TRAVEL TIME TO:",
        "phase1Line2": "OR217         7MIN",
        "phase1Line3": "99E VIA I205 11MIN ",
        "phase2Line1": "",
        "phase2Line2": "",
        "phase2Line3": ""
      }
    },
    {
      "device-id": 6,
      "dms-device-status": "in service",
      "tocsEventId": "26T055065",
      "dmsCurrentMessage": {
        "phase1Line1": "DENSE FOG ",
        "phase1Line2": "USE CAUTION",
        "phase1Line3": "",
        "phase2Line1": "",
        "phase2Line2": "",
        "phase2Line3": ""
      }
    },
    {
      "device-id": 14,
      "dms-device-status": "in service",
      "tocsEventId": "24T041563",
      "dmsCurrentMessage": {
        "phase1Line1": "ROADWORK",
        "phase1Line2": "15 MI AHEAD",
        "phase1Line3": "USE CAUTION",
        "phase2Line1": "",
        "phase2Line2": "",
        "phase2Line3": ""
      }
    },
    {
      "device-id": 15,
      "dms-device-status": "in service",
      "tocsEventId": "24T041563",
      "dmsCurrentMessage": {
        "phase1Line1": "ROADWORK",
        "phase1Line2": "2 MI AHEAD",
        "phase1Line3": "USE CAUTION",
        "phase2Line1": "",
        "phase2Line2": "",
        "phase2Line3": ""
      }
    },
    {
      "device-id": 505,
      "dms-device-status": "in service",
      "tocsEventId": "",
      "dmsCurrentMessage": {
        "phase1Line1": "SPEED",
        "phase1Line2": "LIMIT55",
        "phase1Line3": "",
        "phase2Line1": "",
        "phase2Line2": "",
        "phase2Line3": ""
      }
    },
    {
      "device-id": 635,
      "dms-device-status": "in service",
      "tocsEventId": "26T022499",
      "dmsCurrentMessage": {
        "phase1Line1": "SHARP CURVES AHEAD",
        "phase1Line2": "USE CAUTION ",
        "phase1Line3": "",
        "phase2Line1": "",
        "phase2Line2": "",
        "phase2Line3": ""
      }
    },
    {
      "device-id": 17,
      "dms-device-status": "out of service",
      "tocsEventId": "",
      "dmsCurrentMessage": {
        "phase1Line1": "",
        "phase1Line2": "",
        "phase1Line3": "",
        "phase2Line1": "",
        "phase2Line2": "",
        "phase2Line3": ""
      }
    },
    {
      "device-id": 2,
      "dms-device-status": "in service",
      "tocsEventId": "",
      "dmsCurrentMessage": {
        "phase1Line1": "",
        "phase1Line2": "",
        "phase1Line3": "",
        "phase2Line1": "",
        "phase2Line2": "",
        "phase2Line3": ""
      }
    }
  ]
};

export const ODOT_DMS_INVENTORY = {
  "organization-information": {
    "organization-id": "us.or..dot",
    "organization-name": "ODOT",
    "last-update-time": "2026-11-13T11:45:14.936Z"
  },
  "dms-inventory-items": [
    {
      "device-id": 178,
      "device-name": "VMS US20 @ Locust St - Sisters MP 92.9",
      "latitude": 44.29005,
      "longitude": -121.54261,
      "elevation": 3185,
      "route-id": "US20",
      "milepoint": 92.9,
      "class": "VMS_GP",
      "subclass": ""
    },
    {
      "device-id": 16,
      "device-name": "VMS I5 NB @ Wilsonville MP285.3",
      "latitude": 45.32328,
      "longitude": -122.76906,
      "elevation": 0,
      "route-id": "I5",
      "milepoint": 285.3,
      "class": "VMS_GP",
      "subclass": ""
    },
    {
      "device-id": 6,
      "device-name": "VMS I5 NB @ Hugo MP64",
      "latitude": 42.53582,
      "longitude": -123.36954,
      "elevation": 0,
      "route-id": "I5",
      "milepoint": 64.0,
      "class": "VMS_GP",
      "subclass": ""
    },
    {
      "device-id": 14,
      "device-name": "VMS I5 NB @ Perkins MP261.88",
      "latitude": 45.0279,
      "longitude": -122.98402,
      "elevation": 189,
      "route-id": "I5",
      "milepoint": 261.88,
      "class": "VMS_GP",
      "subclass": ""
    },
    {
      "device-id": 15,
      "device-name": "VMS I5 SB @ Arndt Rd MP280.66",
      "latitude": 45.25997,
      "longitude": -122.7866,
      "elevation": 192,
      "route-id": "I5",
      "milepoint": 280.66,
      "class": "VMS_GP",
      "subclass": ""
    },
    {
      "device-id": 505,
      "device-name": "VSL I5 NB Left @ Siskiyou MP3.68",
      "latitude": 42.05229,
      "longitude": -122.60902,
      "elevation": 4189,
      "route-id": "I5",
      "milepoint": 3.68,
      "class": "VMS_VSS",
      "subclass": ""
    },
    {
      "device-id": 635,
      "device-name": "VMS I5 NB @ Siskiyou Summit MP4.62",
      "latitude": 42.06352,
      "longitude": -122.60305,
      "elevation": 4289,
      "route-id": "I5",
      "milepoint": 4.62,
      "class": "VMS_GP",
      "subclass": ""
    },
    {
      "device-id": 17,
      "device-name": "VMS I5 SB @ Carman Dr Hwy1 MP290.82",
      "latitude": 45.4013,
      "longitude": -122.74536,
      "elevation": 0,
      "route-id": "I5",
      "milepoint": 290.82,
      "class": "VMS_GP",
      "subclass": ""
    },
    {
      "device-id": 2,
      "device-name": "VMS I5 SB @ Crowson Rd MP13 (Ashland Siskiyou chain up area)",
      "latitude": 42.17224,
      "longitude": -122.65771,
      "elevation": 0,
      "route-id": "I5",
      "milepoint": 13.0,
      "class": "VMS_GP",
      "subclass": ""
    }
  ]
};
