---
type: fixed
---
{
  "data": {
    "_type": "issues",
    "id": "E2E0000000000000000000000000A001",
    "weaknessId": "w-1001",
    "type": {
      "id": "type-sqli",
      "altName": "sql_injection",
      "_localized": {
        "name": "SQL Injection",
        "otherDetails": [
          {
            "key": "description",
            "value": "User input reaches a SQL query without parameterisation."
          },
          {
            "key": "remediation",
            "value": "Use parameterised queries or a query builder."
          }
        ]
      }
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
  "success": true,
  "statusCode": 200
}
