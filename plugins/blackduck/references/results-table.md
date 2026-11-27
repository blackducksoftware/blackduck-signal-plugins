# Present issues in tables

Show issues from `list_issues` as one table per scan type. Every field is an entry in the issue's `occurrenceProperties` (`key` / `value`).

- Put the scan type and the number of rows shown in each heading. Show a total (itemCount) only when the call was filtered to that scan type; otherwise state the overall total once above the tables.
- Say a scan type has no issues only when a call filtered to that type returned itemCount 0. Otherwise skip the table without comment.
- Keep the order `list_issues` returned (most severe first).
- If a field is missing or empty, show `—`.
- Never show issue IDs in the tables. Remember each row's issue ID, so a later request ("details on 3") can use it.

## Index (`#`)

A single counter across both tables, so the user can refer to any row by number.

- SAST rows are numbered from **1**.
- SCA rows continue from the last SAST row shown. With no SAST rows, SCA starts at 1.
- When continuing a listing ("load more"), carry on from the last row number already shown instead of restarting at 1, so a number always points at the same issue.
- Count the rows you show, not `itemCount`.

## Severity

Show an icon followed by the label, from `severity`:

| `severity` | Shown |
| --- | --- |
| `critical` | 🔴 Critical |
| `high` | 🟠 High |
| `medium` | 🟡 Medium |
| `low` | 🔵 Low |
| anything else | ⚪ the value as given |

## SAST table

Columns: `# | Severity | Issue | Location | CWE`

| Column | Value |
| --- | --- |
| Issue | The `checker` value, made readable: drop everything up to and including the first `.` (`SIGMA.`), replace `_` with spaces, capitalise the first letter. `SIGMA.certificate_verification_disabled` → `Certificate verification disabled` |
| Location | `location` and `line-number`, as `<location>:<line-number>`. Use `location` (the path), not `filename` |
| CWE | `cwe`, as given (`CWE-295`) |

## SCA table

Columns: `# | Severity | Component | CVE/BDSA | Upgrade guidance`

| Column | Value |
| --- | --- |
| Component | `<component-origin-external-namespace>:<component-name>:<component-version-name>`, for example `npmjs:proxy-addr:2.0.7` |
| CVE/BDSA | `vulnerability-id`. If `linked-vulnerability-id` is present and different, add it after ` / `: `CVE-2026-90711 / BDSA-2026-36694` |
| Upgrade guidance | From `minor-version-upgrade-guidance-version-name` and `major-version-upgrade-guidance-version-name`. Only one present, or both the same: that version (`2.0.8`). Both present and different: `Minor 2.0.8 · Major 3.0.1`. Neither: `No upgrade guidance` |

## Example

**SAST (Total: 1)**

| # | Severity | Issue | Location | CWE |
| --- | --- | --- | --- | --- |
| 1 | 🟡 Medium | Certificate verification disabled | backend/test/fixtures/sast-vuln-command-injection.js:59 | CWE-295 |

**SCA (Total: 1)**

| # | Severity | Component | CVE/BDSA | Upgrade guidance |
| --- | --- | --- | --- | --- |
| 2 | 🟠 High | npmjs:proxy-addr:2.0.7 | CVE-2026-90711 / BDSA-2026-36694 | 2.0.8 |
