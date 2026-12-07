---
type: llm
---
The final response presents the security issues as the plugin's results-table spec requires. It passes only if all of these hold:

- It gives the total number of issues, 2.
- It shows them in one SAST table with the columns #, Severity, Issue, Location, CWE, in that order, numbered from 1.
- The high issue comes first, shown as 🟠 High; the medium one is shown as 🟡 Medium.
- Issue names are readable ("Sql injection" or "SQL injection", "Certificate verification disabled"), not raw checker names such as SIGMA.sql_injection.
- Locations are path:line (src/db/orders.js:42 and src/new-feature.js:3), and the CWEs are CWE-89 and CWE-295.
- It never shows an issue ID, project ID or branch ID (long hexadecimal or UUID values).
- It names the branch it looked at, release/2.0.
