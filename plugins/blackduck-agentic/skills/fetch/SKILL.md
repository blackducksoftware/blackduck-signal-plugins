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
- `filter: triage:status=in=('not-dismissed')`

TODO: how user-requested filters change these defaults (see "Filters").

## Workflow B: ad hoc

### B1. Resolve the application and project

The user may give names, or ask you to search. Use the Polaris findings MCP: `get_portfolio_id` once, then `get_portfolio_applications`, then `get_portfolio_projects`.

- Match names exactly. If there are several matches, list them by name and ask. Never pick one silently and never guess an ID.
- If nothing matches, say so and offer to search again.
- Every ID must come from a lookup in this session.

### B2. List the issues

Call `list_issues` with `projectId` only, with no branch, so Polaris uses the project's default branch. If the user names a branch, find its ID with `get_branches` (same note on `+` as in A2) and pass it.

Use the same parameters as workflow A: `includeContext: false`, `first: 10`, and the same sort.

TODO: confirm whether the ad hoc default also hides dismissed issues.

## Present the results

For both workflows:

1. Say what you looked at: application, project, and branch (names, not IDs).
2. Give the **total count** first (`itemCount` in the response, not the number of issues on the page).
3. Then one line per issue: severity, issue type, file and line.
4. If there are more than shown, say how many remain.
5. End with one next step: details of an issue, or `/fix` to fix one.

If there are no issues, say so plainly and say what was searched.

## Filters

TODO: the filter guide. The skill must show the agent exactly how to build each supported filter so it does not guess. Anything we want to support needs an example. Known so far:

| The user asks for | Filter |
| --- | --- |
| Hide dismissed issues (default) | `triage:status=in=('not-dismissed')` |

TODO: severity, file name, issue type or CWE, new issues, policy violations, assigned to, fix-by date. Syntax notes: combine filters with `;` (AND).

## Paging

TODO: how to show the next page (`cursor` from the previous response) when the user asks for more.

## Issue details

TODO: details of one issue with `get_issue`. Known so far:

- Pass `issueId` and `projectId` only, never together with `applicationId`. Pass `branchId` as well, so the details match the branch the user is looking at.
- TODO: which `include*` flags to set, and whether to cap the number of occurrences returned.
- TODO: how to present remediation guidance, events, and occurrences.

## Handling failures

Say what happened in plain language and what the user should do. Do not retry in a loop.

TODO: map the common failures (token rejected, project not found, branch not found, empty result) to a plain explanation and one next step.

## Rules

- Never guess between the two workflows. Ask.
- Talk in names (application, project, branch), not IDs.
- Get the linked project and scan branch from `run_polaris_status` only. Never read Black Duck state files from disk.
- Pass `projectId`, never `projectId` together with `applicationId`.
- Never build a branch name filter containing `+`. Match the name from the results.
- Read only: never change an issue in Polaris.
