---
type: fixed
---
{
  "data": {
    "_collection": {
      "_type": "issues",
      "itemCount": 2,
      "pageCount": 1
    },
    "_items": [
      {
        "id": "E2E0000000000000000000000000A001",
        "weaknessId": "w-1001",
        "_type": "issues",
        "_cursor": "AAAAAQ==",
        "firstDetectedOn": "2026-12-08T13:00:00.000Z",
        "context": {
          "toolType": "sast",
          "toolId": "sigma",
          "scanMode": "rapid",
          "date": "2026-12-08T13:00:00.000Z",
          "tenantId": "tenant-1"
        },
        "occurrenceProperties": [
          {
            "key": "severity",
            "value": "high"
          },
          {
            "key": "checker",
            "value": "SIGMA.sql_injection"
          },
          {
            "key": "location",
            "value": "src/db/orders.js"
          },
          {
            "key": "filename",
            "value": "orders.js"
          },
          {
            "key": "line-number",
            "value": "42"
          },
          {
            "key": "cwe",
            "value": "CWE-89"
          }
        ]
      },
      {
        "id": "E2E0000000000000000000000000A002",
        "weaknessId": "w-1002",
        "_type": "issues",
        "_cursor": "AAAAAg==",
        "firstDetectedOn": "2026-12-08T13:00:00.000Z",
        "context": {
          "toolType": "sast",
          "toolId": "sigma",
          "scanMode": "rapid",
          "date": "2026-12-08T13:00:00.000Z",
          "tenantId": "tenant-1"
        },
        "occurrenceProperties": [
          {
            "key": "severity",
            "value": "medium"
          },
          {
            "key": "checker",
            "value": "SIGMA.certificate_verification_disabled"
          },
          {
            "key": "location",
            "value": "src/new-feature.js"
          },
          {
            "key": "filename",
            "value": "new-feature.js"
          },
          {
            "key": "line-number",
            "value": "3"
          },
          {
            "key": "cwe",
            "value": "CWE-295"
          }
        ]
      }
    ]
  },
  "success": true,
  "statusCode": 200
}
