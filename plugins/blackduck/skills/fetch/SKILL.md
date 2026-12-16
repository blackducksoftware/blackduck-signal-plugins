---
name: fetch
description: List security issues from Black Duck Security and show the details of one issue. Use when the user asks to see, list, or fetch issues, vulnerabilities, findings, or their scan results, or asks about a specific issue. Covers two cases - the user's own scan results from this workspace, and the issues on any branch of a Polaris project (from the linked project, or one the user names).
argument-hint: "[scan-results | application and project | filter]"
---

# Fetch issues from Polaris

Lists issues from Polaris a page at a time, most severe first, and shows the details of a single issue on request.

There are two workflows. Decide which one applies before calling any tool.

| Workflow | The user wants | Source of the issues |
| --- | --- | --- |
| **Fetch my scan results** | The results of the scan they ran from this workspace | The scan results branch in the project resolved from the `run_polaris_status` tool |
| **Fetch issues from any branch** | The issues on any other branch of a project, explicitly not their own scan results | The branch the user picks, in the linked project or in a project they name |

## Workflows process

```
1. Workflow: Fetch my scan results
  1.1 Check the workspace state
  1.2 Find the scan branch (only if the branch ID is missing)
  1.3 List the issues
2. Workflow: Fetch issues from any branch
  2.1 Pick and link the project
  2.2 Pick the branch
  2.3 List the issues
```


## When to use

- The user asks to see, list, or fetch security issues, vulnerabilities, findings, or scan results.
- The user asks about a specific issue or one already listed.
- The `/scan` skill hands off to this one after a scan (workflow A).

## Choose the workflow

| The user says or does | Workflow |
| --- | --- |
| Just ran a scan, or mentions "my scan", "the scan results", "what did the scan find", "my changes" | Fetch my scan results |
| Names a branch ("issues on main", "what's in the release branch"), or a project ("issues in webgoat", "project X of application Y"), or asks to compare with another branch | Fetch issues from any branch |
| Asks for issues with no scope ("show me the issues", "fetch issues") | **Ask** |

When it is unclear, ask one short question and wait for the answer: your own scan results from this workspace, or the issues on a branch of the project? Do not guess, and do not run both.

## 1. Workflow: Fetch my scan results

The user's scan results live on their own branch in the project that `scan` linked to this workspace.

### 1.1 Check the workspace state

Call `run_polaris_status` with the absolute workspace path. It is the only source of the linked project and scan branch.

- **`initialized: false`:** the workspace is not linked, so there are **no scan results**. Say so and offer `/scan`.
- **Initialized:** you need `projectId` and `scanResultsBranchId`. Use `projectName` and `scanResultsBranchName` when talking to the user.
- **Initialized but no `scanResultsBranchId`:** no scan has completed since the workspace was last linked. Say so and offer `/scan`. If `scanResultsBranchName` is present but the ID is not, go to A2.

If `lastScans` is present, mention when the results were produced ("the last SAST scan was on ...") so the user can tell whether they may be stale.

Show names only, never IDs.

### 1.2 Find the scan branch (only if the branch ID is missing)

Skip this when status returned `scanResultsBranchId`.

Otherwise find the ID with `get_branches` in the Black Duck MCP, using `scanResultsBranchName` from status:

- Branch names can contain a `+` (from an email address). A filter containing a `+` never matches, and percent-encoding it does not help. So never put the full branch name in the filter.
- Filter on the project and a partial name: `projectId=="<project id>" and name=ilike=("bdagent_")`.
- From the results, pick the branch whose name is **exactly** `scanResultsBranchName`.
- If none match, the user has not scanned this project yet. Say so and offer `/scan`. Do not fall back to the default branch.
- Never build the branch name yourself.

### 1.3 List the issues

Call `list_issues` tool with `projectId` and `branchId` only. Do not pass `applicationId`: it and `projectId` are mutually exclusive.

Defaults, unless the user asks for something else:

- `includeContext: false`
- `includeTriageProperties: false`
- `first: 10`
- `sort: ["occurrence:severity|desc", "occurrence:first-detect|desc"]`
- `filter: triage:status=in=('not-dismissed')` (the default filter; see "Filters")

When the user asks for a subset ("only critical", "new issues compared to main"), change only the `filter` value, as described in "Filters". Keep the other parameters.

## 2. Workflow: Fetch issues from any branch

Lists the issues on a branch of a project that is **not** the user's own scan results.

The workspace must be linked to a Polaris project, so that what the user looks at is not lost between sessions. This workflow links an unlinked workspace to the project the user picks. It switches an already linked workspace only after the user agrees, because that changes where later scans go.

### 2.1 Pick and link the project

Call `run_polaris_status` with the absolute workspace path. Keep the result. 

- **Linked (`initialized: true`), and the user named no project or named the linked one:** use the linked project (`projectId`, `projectName`) and say which one.
- **Linked, and the user named a different project:** resolve it (see "Lookups"), then ask whether to switch (see "Switching the link"). Do not switch without an answer.
- **Not linked:** get the application and project, resolve them (see "Lookups"), and link the workspace (see "Linking"). The names come from, in this order: the status result (`applicationName` and `projectName`, when the user has just been asked: do not ask again), what the user said, or a question to the user. If you have to ask, say why once, in plain words: "I'll link this workspace to that Polaris project, so your scans have somewhere to go and the project is remembered next time." Do not offer `/scan` as the only way forward.

#### Lookups

Use the Black Duck MCP: `get_portfolio_id` once, then `get_portfolio_applications`, then `get_portfolio_projects`.

- Match names exactly. If there are several matches, list them by name and ask. Never pick one silently and never guess an ID.
- If nothing matches, say so and offer to search again. Applications and projects are never created by this plugin.
- Every ID must come from a lookup in this session.

#### Linking

Call `run_polaris_init` with the workspace path and the application and project **IDs and names** from the lookups. It checks the user's identity and entitlements and is the only thing that writes the stored configuration. Never write it by hand.

Then say, in one short statement and without waiting for an answer: "This workspace is now linked to *App / Project*." 

#### Switching the link

The workspace is linked to *A / B* and the user asked for issues of *X / Y*. Ask one question, and say what switching means:

- Scans from this workspace will save their results to *X / Y* instead of *A / B*.
- "Fetch my scan results" will look in *X / Y*, where there are none until the next scan.
- Earlier scan results stay in *A / B* in Polaris, untouched, but this workspace no longer points to them. Switching back restores that.

Offer two answers: switch the link to *X / Y*, or keep the link on *A / B* and only look at *X / Y* this time.

- **Switch:** do "Linking" above with *X / Y*, replacing the stored selection.
- **Keep:** do not call `run_polaris_init`. Fetch from *X / Y* as a read-only look, and say in the results that it is not the project scans go to.

### 2.2 Pick the branch

Use `get_branches` in the Black Duck MCP with the `projectId` from B1. Branch names can contain a `+`, so the note in A2 applies: never put a full branch name that contains `+` in the filter. Filter on the project and, if the user named a branch, a partial name: `projectId=="<project id>" and name=ilike=("<partial name>")`.

- **The user named a branch:** pick the one whose name matches **exactly**. If there is no exact match, show the closest names and ask. Never guess an ID.
- **The user did not name a branch:** list the branch names and ask which one. If the results show which branch is the project's default, list it first. Do not fall back to the default branch silently.
- **Leave out the user's own scan branch.** When the project is the linked project, hide `scanResultsBranchName` from the list. If the user asks for it by name, say that it holds their own scan results and use workflow A.

### 2.3 List the issues

Call `list_issues` with `projectId` and the `branchId` from B2 only. Do not pass `applicationId`.

Use the same parameters as workflow A: `includeContext: false`, `includeTriageProperties: false`, `first: 10`, the same sort, and the same default `filter`. Filter requests are handled as described in "Filters".

If the project is not the one linked to this workspace, say so in the results line (see "Present the results"), so the user knows these issues are not from the project their scans go to.

## Present the results

For both workflows:

1. Say what you looked at: application, project, and branch (names, not IDs). In workflow B, when the project is not the one linked to this workspace, add that it is a different project from the one scans go to.
2. Give the **total count** first (`itemCount` in the response, not the number of issues on the page).
3. Then the issues in tables. Read `${CLAUDE_SKILL_DIR}/../../references/results-table.md` and follow it for the columns, severity icons and numbering. The list can mix both scan types: split the rows into a SAST table (rows with `checker`) and an SCA table (rows with `component-name`), keeping the order returned. Keep each issue's ID in context, but never show it.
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
| Issues with policy violations | `;triage:status=in=('not-dismissed');occurrence:ext-violated-policy-ids=null=false` |
| High and critical severity | `;triage:status=in=('not-dismissed');occurrence:severity=in=('critical','high')` |
| SAST issues only | `;triage:status=in=('not-dismissed');(context:tool-type==sast)` |
| SCA issues only | `;triage:status=in=('not-dismissed');(context:tool-type==sca)` |
| New issues compared to another branch | `;triage:status=in=('not-dismissed');special:absent-in-branch=='<branchId>'` |
| Absent issues compared to another branch | `;triage:status=in=('not-dismissed');special:present-in-branch=='<branchId>'` |

Scan type: the scan results branch can hold both SAST and SCA issues. Without a scan type in the request, show both. Add a scan-type condition only when the user asks for one ("only SAST", "just the dependency issues").

Combining: add the conditions one after another, each after a `;`. For example, high and critical issues with policy violations:

```
triage:status=in=('not-dismissed');occurrence:severity=in=('critical','high');occurrence:ext-violated-policy-ids=null=false
```

### Comparing with another Polaris branch

`<branchId>` is the ID of the branch to compare against. It is not the `branchId` parameter of `list_issues`, which stays the branch whose issues you are listing: the scan results branch in workflow A, and in workflow B the branch picked in B2.

- The user names the branch to compare with ("new compared to main"). If they did not, ask which one; do not assume the default branch.
- Find its ID with `get_branches` in the Black Duck MCP, using the `projectId` of the project you are fetching from (from status in workflow A, from B1 in workflow B). Match the name **exactly** in the results, with the same note on `+` as in A2. If there is no exact match, show the closest names and ask. Never guess an ID.
- Say which branch you compared with, by name, when you present the results.

## Load more

When the user asks for more issues or the rest of a listing already shown, continue that listing. Do not start a new one.

- Call `list_issues` again with the same `projectId`, `branchId`, `filter` and `sort` as the listing being continued, `first: 10`, and the `cursor` from that listing's response. Do not rebuild the filter from the defaults: after a scan, the filter includes the scan type.
- Keep each listing's filter and next-page `cursor` in context, so you can continue it.
- Continue the `#` numbering from the last row shown (see `results-table.md`).
- Say how many issues remain. If the response has no next-page cursor, say there are no more issues.
- If you no longer have the cursor and filter (for example, in a new session), say so and run the listing again from the start.

## Issue details

Details of one issue with `get_issue`. Known so far:

- Pass `issueId` and `projectId` only, never together with `applicationId`. Pass `branchId` as well, so the details match the branch the user is looking at.
- Pass `includeTriageProperties: true` so the details include triage status, owner, comments and dismissal reason.

## Handling failures

Say what happened in plain language and what the user should do. Do not retry in a loop.

## Rules

- Never guess between the two workflows. Ask.
- Don't surface the workflow names to the user. They are for your internal use only.
- Call `run_polaris_init` only in workflow "Fetch my scan results": to link a workspace that is not linked (tell the user), or to switch after the user agreed to the consequences. Never switch silently.
- Workflow "Fetch my scan results" never lists the user's own scan results branch. That is workflow "Fetch my scan results".
- Talk in names (application, project, branch), not IDs.
- Get the linked project and scan branch from `run_polaris_status` only.
- Pass `projectId`, never `projectId` together with `applicationId`.
- Never build a branch name filter containing `+`. Match the name from the results.
- Always keep the default filter and add conditions with `;`. Never invent a filter that is not in "Filters".
