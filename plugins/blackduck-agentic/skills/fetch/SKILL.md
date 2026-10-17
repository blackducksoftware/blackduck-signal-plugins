---
name: fetch
description: List security issues from Black Duck Security and show the details of one issue. Use when the user asks to see, list, or fetch issues, vulnerabilities, findings, or their scan results, or asks about a specific issue. Covers two cases - the scan results for this workspace, and issues of any Polaris application and project the user names.
argument-hint: "[issue ID | application and project | filter]"
---

# Fetch issues from Polaris

Lists issues from Polaris, first page only, most severe first, and shows the details of a single issue on request.

There are two workflows. Decide which one applies before calling any tool.

| Workflow | The user wants | Source of the issues |
| --- | --- | --- |
| **A. Scan results** | The results of the scan they ran from this workspace | The scan results branch in the project linked by `init` (from `run_polaris_status`) |
| **B. Ad hoc** | Issues of any application and project, scanned or not | The project's default branch, unless the user names a branch |

## When to use

- The user asks to see, list, or fetch issues, vulnerabilities, findings, or scan results.
- The user asks about a specific issue, by ID or one already listed.
- The `scan` skill hands off to this one after a scan (workflow A).

## When not to use

- The user wants a scan. Use `scan`.
- The user wants an issue fixed. Use `fix`.
- Never change an issue in Polaris (dismiss, assign, set a fix-by date). Triage is out of scope.

## Choose the workflow

| The user says or does | Workflow |
| --- | --- |
| Just ran a scan, or mentions "my scan", "the scan results", "what did the scan find", "my changes" | A |
| Names an application or project ("issues in webgoat", "project X of application Y") | B |
| Asks for issues with no scope ("show me the issues", "fetch issues") | **Ask** |

When it is unclear, ask one short question and wait for the answer: scan results from this workspace, or issues from a specific application and project? Do not guess, and do not run both.

## Workflow A: scan results

The user's scan results live on their own branch in the project that `init` linked to this workspace. A new scan replaces the branch contents, so the branch only ever holds the latest scan.

### A1. Check the workspace state

Call `run_polaris_status` with the absolute workspace path. It is the only source of the linked project and scan branch. Do not read state files from disk.

- **`initialized: false`:** the workspace is not linked, so there are **no scan results**. Say so and offer `/scan` (which will run `init` first), or offer an ad hoc fetch (workflow B). Do not run `init` just to fetch.
- **Initialized:** you need `projectId` and `scanResultsBranchId`. Use `projectName` and `scanResultsBranchName` when talking to the user.
- **Initialized but no `scanResultsBranchId`:** no scan has completed since the workspace was last initialized. Say so and offer `/scan`. If `scanResultsBranchName` is present but the ID is not, go to A2.

If `lastScans` is present, mention when the results were produced ("the last SAST scan was on ...") so the user can tell whether they may be stale.

Show names only, never IDs.

### A2. Find the scan branch (only if the branch ID is missing)

Skip this when status returned `scanResultsBranchId`.

Otherwise find the ID with `get_branches` in the Polaris findings MCP, using `scanResultsBranchName` from status:

- Branch names can contain a `+` (from an email address). A filter containing a `+` never matches, and percent-encoding it does not help. So never put the full branch name in the filter.
- Filter on the project and a partial name: `projectId=="<project id>" and name=ilike=("bdagent_")`.
- From the results, pick the branch whose name is **exactly** `scanResultsBranchName`.
- If none match, the user has not scanned this project yet. Say so and offer `/scan`. Do not fall back to the default branch.
- Never build the branch name yourself.

### A3. List the issues

Call `list_issues` with `projectId` and `branchId` only. Do not pass `applicationId`: it and `projectId` are mutually exclusive.

Defaults, unless the user asks for something else:

- `includeContext: false`
- `first: 10`
- `sort: ["occurrence:severity|desc", "occurrence:first-detect|desc"]`
- `filter: triage:status=in=('not-dismissed')` (the default filter; see "Filters")

When the user asks for a subset ("only critical", "new issues compared to main"), change only the `filter` value, as described in "Filters". Keep the other parameters.

## Workflow B: ad hoc

### B1. Resolve the application and project

The user may give names, or ask you to search. Use the Polaris findings MCP: `get_portfolio_id` once, then `get_portfolio_applications`, then `get_portfolio_projects`.

- Match names exactly. If there are several matches, list them by name and ask. Never pick one silently and never guess an ID.
- If nothing matches, say so and offer to search again.
- Every ID must come from a lookup in this session.

### B2. List the issues

Call `list_issues` with `projectId` only, with no branch, so Polaris uses the project's default branch. If the user names a branch, find its ID with `get_branches` (same note on `+` as in A2) and pass it.

Use the same parameters as workflow A: `includeContext: false`, `first: 10`, the same sort, and the same default `filter`. Filter requests are handled as described in "Filters".

## Present the results

For both workflows:

1. Say what you looked at: application, project, and branch (names, not IDs).
2. Give the **total count** first (`itemCount` in the response, not the number of issues on the page).
3. Then one line per issue: severity, issue type, file and line.
4. If there are more than shown, say how many remain.
5. End with one next step: details of an issue, or assist to fix one.

If there are no issues, say so plainly and say what was searched.

## Filters

The only thing that changes when the user asks for a subset of the issues is the `filter` parameter of `list_issues`. It applies to both workflows, A and B, with the same default and the same table.

Rules for building a filter:

- **Always start from the default filter**, `triage:status=in=('not-dismissed')`. It hides dismissed issues.
- **Add each condition after it with `;`** (AND). Do not replace the default and do not drop it.
- Quote values with single quotes, and use lower case for severities.
- Append a new filter condition to the default filter from the table. 
- The table below shows examples of most commonly used filters. The user may ask for other conditions, such as file name, issue type or CWE, assigned to, or fix-by date. Add them in the same way, after the default filter and any other conditions.

| The user asks for | `filter` value  - all filters follow the default filter|
| --- | --- |
| Issues with policy violations | `;triage:status=in=('not-dismissed');occurrence:ext-violated-policy-ids=null=true` |
| High and critical severity | `;triage:status=in=('not-dismissed');occurrence:severity=in=('critical','high')` |
| SAST issues only | `;triage:status=in=('not-dismissed');(context:tool-id==coverity and occurrence:is-rapid==true,context:tool-id=in=('sigma'))` |
| SCA issues only | `;triage:status=in=('not-dismissed');(context:tool-id=in=('black-duck'))` |
| New issues compared to another branch | `;triage:status=in=('not-dismissed');special:absent-in-branch=='<branchId>'` |
| Absent issues compared to another branch | `;triage:status=in=('not-dismissed');special:present-in-branch=='<branchId>'` |

Scan type: the scan results branch can hold both SAST and SCA issues. Without a scan type in the request, show both. Add a scan-type condition only when the user asks for one ("only SAST", "just the dependency issues").

Combining: add the conditions one after another, each after a `;`. For example, high and critical issues with policy violations:

```
triage:status=in=('not-dismissed');occurrence:severity=in=('critical','high');occurrence:ext-violated-policy-ids=null=true
```

### Comparing with another branch

`<branchId>` is the ID of the branch to compare against. It is not the `branchId` parameter of `list_issues`, which stays the branch whose issues you are listing: the scan results branch in workflow A, and in workflow B the branch the user named, or none for the project's default branch.

- The user names the branch to compare with ("new compared to main"). If they did not, ask which one; do not assume the default branch.
- Find its ID with `get_branches`, using the `projectId` from status. Match the name **exactly** in the results, with the same note on `+` as in A2. If there is no exact match, show the closest names and ask. Never guess an ID.
- Say which branch you compared with, by name, when you present the results.

## Issue details

TODO: details of one issue with `get_issue`. Known so far:

- Pass `issueId` and `projectId` only, never together with `applicationId`. Pass `branchId` as well, so the details match the branch the user is looking at.

## Handling failures

Say what happened in plain language and what the user should do. Do not retry in a loop.

## Rules

- Never guess between the two workflows. Ask.
- Talk in names (application, project, branch), not IDs.
- Get the linked project and scan branch from `run_polaris_status` only. Never read Black Duck state files from disk.
- Pass `projectId`, never `projectId` together with `applicationId`.
- Never build a branch name filter containing `+`. Match the name from the results.
- Always keep the default filter and add conditions with `;`. Never invent a filter that is not in "Filters".
- Read only: never change an issue in Polaris.
