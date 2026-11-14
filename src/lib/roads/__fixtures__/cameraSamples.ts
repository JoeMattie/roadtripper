/**
 * Real camera records, trimmed. Generated; do not edit. Fetched 2026-11-13.
 *  - CALTRANS_CCTV: four records from the district 2 and 3 cctv feeds (the twelve "reference image"
 *    URLs per record are removed).
 *  - ODOT_CCTV: four records from the TripCheck API Cctv/Inventory feed, with its real envelope.
 */
export const CALTRANS_CCTV = {
  "data": [
    {
      "cctv": {
        "index": "1",
        "recordTimestamp": {
          "recordDate": "2026-08-17",
          "recordTime": "11:22:56",
          "recordEpoch": "1786990976"
        },
        "location": {
          "district": "2",
          "locationName": "Abrams Lake NB",
          "nearbyPlace": "Mount Shasta",
          "longitude": "-122.34276",
          "latitude": "41.34496",
          "elevation": "3861",
          "direction": "",
          "county": "Siskiyou",
          "route": "I-5",
          "routeSuffix": "",
          "postmilePrefix": "R",
          "postmile": "13.17",
          "alignment": "",
          "milepost": "740.821"
        },
        "inService": "true",
        "imageData": {
          "imageDescription": "",
          "streamingVideoURL": "",
          "static": {
            "currentImageUpdateFrequency": "5",
            "currentImageURL": "https://cwwp2.dot.ca.gov/data/d2/cctv/image/abramslakenb/abramslakenb.jpg"
          }
        }
      }
    },
    {
      "cctv": {
        "index": "1",
        "recordTimestamp": {
          "recordDate": "2026-09-18",
          "recordTime": "15:42:22",
          "recordEpoch": "1789771342"
        },
        "location": {
          "district": "3",
          "locationName": "Hwy 5 at Pocket",
          "nearbyPlace": "Sacramento",
          "longitude": "-121.510528",
          "latitude": "38.481128",
          "elevation": "22",
          "direction": "Median",
          "county": "Sacramento",
          "route": "I-5",
          "routeSuffix": "",
          "postmilePrefix": "",
          "postmile": "16.13",
          "alignment": "",
          "milepost": "511.43"
        },
        "inService": "true",
        "imageData": {
          "imageDescription": "",
          "streamingVideoURL": "https://wzmedia.dot.ca.gov/D3/5_Pocket_Rd_OC_SAC5_SB.stream/playlist.m3u8",
          "static": {
            "currentImageUpdateFrequency": "1",
            "currentImageURL": "https://cwwp2.dot.ca.gov/data/d3/cctv/image/hwy5atpocket/hwy5atpocket.jpg"
          }
        }
      }
    },
    {
      "cctv": {
        "index": "30",
        "recordTimestamp": {
          "recordDate": "2025-04-25",
          "recordTime": "09:49:17",
          "recordEpoch": "1745599757"
        },
        "location": {
          "district": "2",
          "locationName": "Lake Blvd",
          "nearbyPlace": "Redding",
          "longitude": "-122.37628",
          "latitude": "40.60909",
          "elevation": "746",
          "direction": "",
          "county": "Shasta",
          "route": "SR-299",
          "routeSuffix": "",
          "postmilePrefix": "R",
          "postmile": "18.62",
          "alignment": "",
          "milepost": "136.91"
        },
        "inService": "false",
        "imageData": {
          "imageDescription": "",
          "streamingVideoURL": "",
          "static": {
            "currentImageUpdateFrequency": "5",
            "currentImageURL": "https://cwwp2.dot.ca.gov/data/d2/cctv/image/lakeblvd/lakeblvd.jpg"
          }
        }
      }
    },
    {
      "cctv": {
        "index": "7",
        "recordTimestamp": {
          "recordDate": "2025-01-16",
          "recordTime": "09:33:14",
          "recordEpoch": "1737048794"
        },
        "location": {
          "district": "2",
          "locationName": "Bogard",
          "nearbyPlace": "Susanville",
          "longitude": "-121.0887",
          "latitude": "40.58548",
          "elevation": "5629",
          "direction": "",
          "county": "Lassen",
          "route": "SR-44",
          "routeSuffix": "",
          "postmilePrefix": "",
          "postmile": "14.72",
          "alignment": "",
          "milepost": "84.312"
        },
        "inService": "true",
        "imageData": {
          "imageDescription": "",
          "streamingVideoURL": "",
          "static": {
            "currentImageUpdateFrequency": "15",
            "currentImageURL": "https://cwwp2.dot.ca.gov/data/d2/cctv/image/bogard/bogard.jpg"
          }
        }
      }
    }
  ]
};

export const ODOT_CCTV = {
  "organization-information": {
    "organization-id": "us.or..dot",
    "organization-name": "ODOT"
  },
  "CCTVInventoryRequest": [
    {
      "device-id": 403,
      "device-name": "I-5 at CA Border (Siskiyou) SB",
      "latitude": 42.00549,
      "longitude": -122.61518,
      "hwy-id": "001",
      "route-id": "I5",
      "milepoint": 0.2,
      "cctv-url": "http://www.TripCheck.com/roadcams/cams/Siskiyou I-5 SB at MP.2_pid1685.JPG",
      "cctv-other": "I-5 at CA Border (Siskiyou)",
      "last-update-time": "2026-11-13T03:44:45.187-08:00"
    },
    {
      "device-id": 404,
      "device-name": "I-5 at CA Border (Siskiyou) NB",
      "latitude": 42.00549,
      "longitude": -122.61518,
      "hwy-id": "001",
      "route-id": "I5",
      "milepoint": 0.2,
      "cctv-url": "http://www.TripCheck.com/roadcams/cams/Siskiyou I-5 NB at MP.2_pid1688.JPG",
      "cctv-other": "I-5 at CA Border (Siskiyou)",
      "last-update-time": "2026-11-13T03:44:49.137-08:00"
    },
    {
      "device-id": 529,
      "device-name": "Dead Indian Memorial Rd E",
      "latitude": 42.25023,
      "longitude": -122.50944,
      "hwy-id": "",
      "route-id": "CNTY",
      "milepoint": 13.0,
      "cctv-url": "http://www.TripCheck.com/roadcams/cams/Dead Indian Memorial Rd E_pid2554.JPG",
      "cctv-other": "Jackson County - Dead Indian Memorial Rd. Summit",
      "last-update-time": "2026-11-13T03:45:02.04-08:00"
    },
    {
      "device-id": 277,
      "device-name": "AstoriaUS101MeglerBrNB",
      "latitude": 46.18785,
      "longitude": -123.85347,
      "hwy-id": "009",
      "route-id": "US101",
      "milepoint": 3.7,
      "cctv-url": "http://www.TripCheck.com/roadcams/cams/AstoriaUS101MeglerBrNB_pid392.jpg",
      "cctv-other": "US101 at Astoria - ODOT District Office",
      "last-update-time": "2026-11-13T03:44:45.28-08:00"
    }
  ]
};
