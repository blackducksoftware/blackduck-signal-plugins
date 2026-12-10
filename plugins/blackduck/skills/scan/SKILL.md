---
name: scan
description: Run a Black Duck Security scan and list the findings. By default runs the SAST, IaC, and secrets scanners on the user's modified files, or SCA on the project's dependencies when asked. Use for any request for a security scan, review, or check of code changes or dependencies.
---

# Scan with Black Duck Security

Runs a Black Duck Security scan, then fetches and summarizes the findings. There are two scan types.

## What gets scanned

| Scan | Tool | Scope | Use when |
| --- | --- | --- | --- |
| **SAST** (SAST Rapid), the default | `run_polaris_sast_scan` | **Changed files only**: staged and unstaged modifications, plus new files that are not yet tracked. When the user names a reference branch, also the files changed since it. Never the whole project. There is no full SAST scan. | Any scan request that does not ask for SCA |
| **SCA** (software composition analysis) | `run_polaris_sca_scan` | The **whole project**. It identifies issues in open-source and third-party dependencies. It takes no file list. | The user asks for an SCA scan, or a scan of their dependencies |

- **Always run SAST unless the user asks for SCA.** A plain "scan my code", a bare `/scan`, and `/scan <argument>` all mean SAST.
- Only ask for SCA when the user says so: "SCA", "software composition", "scan my dependencies", "open-source vulnerabilities", and similar. Never run SCA on your own, and never run both unless the user asks for both.

## When to use

- The user asks to scan, analyze, or security-check their code, changes or dependencies, or runs `/scan`.

## When not to use

- The user only wants to see issues already in Polaris. Use `/fetch`.
- The user did not ask for a scan. Never start one on your own.

## Scan Workflow
```
Step 1. Make sure the workspace is linked to a Polaris project
Step 2. Choose the scan type
   2.1 SAST scan
      2.1.1 Find the changed files
      2.1.2 Scan (background subagent)
   2.2 SCA scan (background subagent)
Step 3. Fetch and summarize the results
```

### 1. Make sure the workspace is linked to a Polaris project

Call `run_polaris_status` with the absolute workspace path. It returns whether the workspace is initialized and linked to a Polaris application and project.

**Call it by itself.** Do not run git or any other tool in the same turn: everything after this step depends on its result. Do not run any git command until it reports the workspace is initialized.

If it is initialized, continue with the scan.

If the workspace is not linked, jump to **Link the workspace** section below.

If the scan later fails because the stored identity or entitlements no longer match, do the **Link the workspace** section.

#### Link the workspace

Ask the user for the Polaris application and project names. They can either:
- Provide them directly, as arguments (/scan MyApp MyProject) or in chat, or
- Ask you to find them, in which case search Polaris and present the matches to choose from.

**Switching.** If the workspace is already linked and the user asks to change the application or project, do this section from the Lookups on, and tell them that future scans will be linked to the new application and project. Do not switch silently, and do not offer to switch without the user asking.

**Lookups** (Black Duck MCP). Typed and searched names use the same steps: the text the user gives is the filter, and the result must still be an exact match.

1. Call `get_portfolio_id` once.
2. Call `get_portfolio_applications` with the user's text as the filter. If there are several matches, list them by name and ask the user to choose.
3. Call `get_portfolio_projects` with the chosen application ID. Same rule for several matches.

**Link.** Call `run_polaris_init` with the workspace path and the application and project **IDs and names**. Never invent or reuse an ID from memory: every ID must come from a lookup in this session. It checks the user's identity and entitlements.

On success, continue with the scan. If the result reports no entitled scan types, say so plainly.

### 2. Choose the scan type

Use SAST unless the user asked for SCA (see "What gets scanned"). For SCA, go to "SCA scan" below and skip the changed-files steps.

Check the scan type against `entitledScanTypes` from the `run_polaris_status` result. If it is missing, say the account is not entitled to it, name the scan types it is entitled to, and stop. Do not run a different scan type instead. The scan tool also checks this itself.

#### 2.1 SAST scan

##### 2.1.1 Find the changed files

The workspace is now linked. Read `${CLAUDE_SKILL_DIR}/changed-files.md` and follow it to build the file list. It also covers comparing against a git reference branch when the user asks for that. Do not run any git command before this point.

##### 2.1.2 Scan

Run the scan following **Run the scan in the background** below, with:
- tool: `run_polaris_sast_scan`
- arguments: `projectPath` (the workspace path) and `files` (the file list from 2.1.1, exactly as git printed the paths)
- tell the user: the changed files that will be scanned, by name

The subagent must not run git or change the file list.

#### 2.2 SCA scan

Run the scan following **Run the scan in the background** below, with:
- tool: `run_polaris_sca_scan`
- arguments: `projectPath` (the workspace path) only
- tell the user: the whole project will be scanned for dependency issues

#### Run the scan in the background

Once the workspace is linked and entitled, run the scan call in a subagent so the user can keep working while it runs.

1. Tell the user what will be scanned (see the scan type above), that it runs in the background and can take a few minutes, and that you will show the results when it finishes.
2. Launch one subagent with `run_in_background: true`. Its prompt says: call the scan tool of the Black Duck MCP server with the arguments above and nothing else; do not retry; reply with the tool response to the main agent.
3. Do not poll. When the subagent finishes, continue with section "Fetch and summarize the results" using the tool response it returned.

The user may keep chatting while the scan runs, but do not start another scan or edit the scanned files until it finishes.

**Fallback.** If the Agent tool is not available, or the subagent reports that it could not call the scan tool (denied or unavailable), call the scan tool directly with the same arguments and tell the user it ran in the foreground. Do not skip the scan or run a different scan type.

#### 3. Fetch and summarize the results

Both scan types end here. The scan result identifies the project and the Polaris branch holding the latest results. That branch is shared by SAST and SCA, so **always filter to the scan you just ran**.

1. Get the IDs you need, in this order:
   1. `projectId` and `scanResultsBranchId` from the scan result. They are more reliable than any lookup.
   2. If the scan result lacks them, call `run_polaris_status` again. After a successful scan it returns `projectId` and, when Bridge reported it, `scanResultsBranchId`.
   3. If there is still no branch ID, find it with `get_branches` in the Black Duck MCP, using the `projectId` and the `scanResultsBranchName` from the scan result:
      - Filter on the project and a partial name: `projectId=="<project id>" and name=ilike=("bdagent_")`. Never put the full branch name in the filter; a `+` in it never matches.
      - From the results, pick the branch whose name is **exactly** `scanResultsBranchName`. If none match, say the scan branch could not be found and stop; do not fall back to the project's default branch.

   Never build the branch name yourself, and never reuse an ID from memory or from a previous session. If a call needs the portfolio ID, get it with `get_portfolio_id`.
2. Call `list_issues` with the **project ID and the branch ID only**. Do not pass `applicationId`: it and `projectId` are mutually exclusive when fetching issues. Always set these parameters:
   - `includeTriageProperties: false`
   - `first: 10`
   - `sort: ["occurrence:severity|desc", "occurrence:first-detect|desc"]`: most severe first, then most recently detected
   - `filter`: the scan-type filter below, combined with the default status filter (hides dismissed issues). Add no other filters; owner and fix-by date do not matter for scan results

   | Scan | Filter |
   | --- | --- |
   | SAST | `(context:tool-type==sast);triage:status=in=('not-dismissed','to-be-fixed')` |
   | SCA | `(context:tool-type==sca);triage:status=in=('not-dismissed','to-be-fixed')` |

   The first part selects the issues of the scan you ran and is required. The second part is the default status filter, which hides dismissed issues. The scan result's `analysisGuidance` states the filter to use. If it differs from the table, use the `analysisGuidance` filter exactly as given. If it has no filter, use the table.
3. Present:
   - the **total count** first (the `itemCount` in the response, not the number of issues on this page),
   - then the **top 10** in tables. Read `${CLAUDE_SKILL_DIR}/../../references/results-table.md` and follow it for the columns, severity icons and numbering.
4. Close with a single natural-language line offering next steps. 
   - If there are more than 10 issues: "There are N more issues I can load, and I can pull up details on any of the ones above." If there are 10 or fewer: "I can pull up details on any of these issues."
   - If the user asks for more issues, use the `fetch` skill's "Load more" rule to continue this listing: same project, branch, filter and sort, with the next-page `cursor` from this response. Keep the filter and cursor in context.
   - If the user asks for details on one issue, use the `fetch` skill.

If there are zero issues, say so plainly and say what was scanned.

## Handling failures

Say what happened in plain language and what the user should do. Do not retry in a loop.

| Situation | What to tell the user |
| --- | --- |
| Polaris URL or access token not configured, or rejected | These are the Black Duck plugin's "Polaris server URL" and "Polaris access token" settings, set outside the chat. Ask the user to check them in `/plugin` (Installed, blackduck, Configure options) and restart Claude Code. The shell variables `POLARIS_SERVER_URL` and `POLARIS_ACCESS_TOKEN` are not read. Never ask the user to paste a token into the chat, and never echo one. |
| Black Duck MCP tool unavailable | The Black Duck MCP server is not running. Ask the user to check the plugin's MCP configuration. |
| Not entitled to the scan type | Say which scan types the account is entitled to (the tool's error names them). Do not run a different scan type instead. |
| Scan failed in Bridge | Report the error text from the tool. Do not guess a cause. |
| Scan timed out | Say the result is unknown, and suggest trying again. |
| Scan subagent could not call the scan tool (permission denied or tool unavailable) | Run the same scan directly instead and say it ran in the foreground. |

## Rules

- Show and communicate in names (application, project, branch), not IDs.
- Never run a SAST scan on the whole project: SAST is changed files only. SCA is the only whole-project scan, and only when the user asks for it. Never scan without being asked.
- Both scans run in a background subagent.
- Never pass a file path that did not come from git and exist on disk.
- Never list issues without the scan-type filter.
- Present issues only in the tables from `results-table.md`. Keep each issue's ID in context, but never show it.
- Check `run_polaris_status` before asking the user anything, and ask one question at a time, only for what is missing.
- Link the workspace only in service of a scan, or when the user asks to switch the project. Never offer a scan afterwards on your own.
