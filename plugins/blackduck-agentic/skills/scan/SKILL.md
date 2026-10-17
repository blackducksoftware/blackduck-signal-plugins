---
name: scan
description: Run a Black Duck Security security scan and list the findings. Runs a SAST scan on the user's staged and modified files by default, or an SCA scan of the project's dependencies when the user asks for one. Use whenever the user asks for a security scan, SAST, SCA, a vulnerability scan, a scan of their dependencies, or a security check of their code or changes, or runs /scan. Prefer this over a manual security review of the diff, because it returns Polaris results.
argument-hint: "[file or folder to limit a SAST scan | sca]"
---

# Scan with Polaris

Runs a Polaris scan, then fetches and summarizes the findings. There are two scan types.

## What gets scanned

| Scan | Tool | Scope | Use when |
| --- | --- | --- | --- |
| **SAST** (SAST Rapid), the default | `run_polaris_sast_scan` | **Changed files only**: staged and unstaged modifications, plus new files that are not yet tracked. Never the whole project. There is no full SAST scan. | Any scan request that does not ask for SCA |
| **SCA** (software composition analysis) | `run_polaris_sca_scan` | The **whole project**. It identifies issues in open-source and third-party dependencies. It takes no file list. | The user asks for an SCA scan, or a scan of their dependencies |

- **Always run SAST unless the user asks for SCA.** A plain "scan my code", a bare `/scan`, and `/scan <argument>` all mean SAST.
- Only ask for SCA when the user says so: "SCA", "software composition", "scan my dependencies", "open-source vulnerabilities", and similar. Never run SCA on your own, and never run both unless the user asks for both.
- SAST never scans deleted files, binaries or lockfiles. SCA is not limited by changed files.

## When to use

- The user asks to scan, analyze, or security-check their code, changes or dependencies, or runs `/scan`.

## When not to use

- The user only wants to see issues already in Polaris. Use `fetch`.
- The user wants an issue fixed. Use `fix`.
- The user did not ask for a scan. Never start one on your own.

## Workflow

### 1. Make sure the workspace is initialized

Call `run_polaris_status` with the absolute workspace path.

- **Initialized:** continue. Keep the result: it holds the application and project names, the project ID and the entitled scan types, and you will need them below. This tool is the only source of that information. Do not look for it on disk.
- **Not initialized:** load the `init` skill and complete it, passing along the status result you just received (it may already contain the application and project names the user typed in). Do not call `run_polaris_status` again before init: it can prompt the user a second time. After init succeeds, continue with the same request. Do not make the user retype `/scan`.

If the scan later fails because the stored identity or entitlements no longer match, follow the `init` skill again. The stored application and project are confirmed with the user, not asked for from scratch.

### 2. Choose the scan type

SCA only if the user asked for it (see "What gets scanned"). Otherwise SAST. If the user asked for SCA, go to "SCA scan" below; the changed-files steps do not apply.

Check the scan type against `entitledScanTypes` from the status result, or from the `run_polaris_init` result if init just ran. If it is missing, say the account is not entitled to it, name the scan types it is entitled to, and stop. Do not run a different scan type instead. The scan tool also checks this itself.

### Name the target

Each scan announcement names the linked application and project by name, from the status result, in one short line: for example, "Scanning against *MyApp / MyProject*." Results are uploaded to that project, so a wrong link would put findings in the wrong place; this line lets the user catch it.

This is a statement, not a question. Do not wait for an answer, and do not ask "is this the right project?". If the user then says it is wrong, stop and follow the `init` skill to switch. If the same project was already named earlier in this conversation and has not changed, a short mention is enough.

## SAST scan

### 3. Find the changed files

Run from the workspace root:

```bash
git status --porcelain=v1 -z --ignore-submodules --untracked-files=all
```

Parse the output as NUL-separated records. Each starts with a two-character status `XY`, a space, then the path.

- **Rename or copy** (`R` or `C` in `X`): the record is followed by an extra NUL-separated field holding the old path. Consume it and scan only the new path.
- **Deleted:** skip any record with `D` in `X` or `Y`.
- **Unmerged** (`U`, or `AA`/`DD`): skip and mention to the user that conflicted files were not scanned.
- Everything else (`M`, `A`, `T`, `??`) is a candidate.

Paths from git are relative to the **repository root**. `run_polaris_sast_scan` needs paths relative to the **workspace path** you pass it. If the workspace is a subfolder of the repo, rebase them (`git rev-parse --show-prefix` gives the prefix to strip) and drop files outside the workspace.

### 4. Filter and narrow

Drop from the candidates:

- **Binaries.** Images, archives, compiled artifacts, fonts, and anything git treats as binary.
- **Lockfiles.** `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `poetry.lock`, `Pipfile.lock`, `Cargo.lock`, `Gemfile.lock`, `composer.lock`, `go.sum`, and similar.
- **Missing files.** Confirm every remaining path exists on disk. Never pass a path you did not get from git.

If the user gave an argument (a file or folder), keep only candidates under it. If nothing under it changed, say so; do not scan unchanged files.

### 5. Handle the empty cases

Do **not** call `run_polaris_sast_scan` in either case.

- **No changes at all:** tell the user there is nothing to scan. Explain that only staged and modified files, and new files, are scanned as code changes, and that the whole project is never scanned.
- **Changes exist but all were filtered out:** tell the user which kinds were removed and why (deleted files, binaries, lockfiles are not scanned), with a short list of the files affected.

### 6. Announce and scan

Tell the user what is about to be scanned: the file count and the file names (abbreviate long lists), and the linked application and project (see "Name the target"). Mention any files that were filtered out. Then call `run_polaris_sast_scan` with the workspace path and the file list.

Scans can take a while. Do not start any other work against the same workspace while it runs.

## SCA scan

### 3. Announce and scan

Tell the user that the whole project will be scanned for dependency issues, that it can take a while, and which application and project the results go to (see "Name the target"). Call `run_polaris_sca_scan` with the workspace path only. Do not pass files and do not run the git steps above. Do not start any other work against the same workspace while it runs.

## Fetch and summarize the results

Both scan types end here. A successful scan returns the application name, project name and branch name (`scanResultsBranchName`), and usually the project ID and branch ID (`projectId`, `scanResultsBranchId`). The branch holds the results of the latest scans, shared by both scan types, so **always filter to the scan you just ran**. A new scan of the same type replaces the previous one.

1. Get the IDs you need, in this order:
   1. `projectId` and `scanResultsBranchId` from the scan result. They are more reliable than any lookup.
   2. If the scan result lacks them, call `run_polaris_status` again. After a successful scan it returns `projectId` and, when Bridge reported it, `scanResultsBranchId`.
   3. If there is still no branch ID, find it with `get_branches` in the Polaris findings MCP, using the `projectId` and the `scanResultsBranchName` from the scan result:
      - Filter on the project and a partial name: `projectId=="<project id>" and name=ilike=("bdagent_")`. Never put the full branch name in the filter; a `+` in it never matches.
      - From the results, pick the branch whose name is **exactly** `scanResultsBranchName`. If none match, say the scan branch could not be found and stop; do not fall back to the project's default branch.

   Never build the branch name yourself, and never reuse an ID from memory or from a previous session. If a call needs the portfolio ID, get it with `get_portfolio_id`.
2. Call `list_issues` with the **project ID and the branch ID only**. Do not pass `applicationId`: it and `projectId` are mutually exclusive when fetching issues. Always set these parameters:
   - `includeContext: false`
   - `first: 10`
   - `sort: ["occurrence:severity|desc", "occurrence:first-detect|desc"]`: most severe first, then most recently detected
   - `filter`: the scan-type filter below, combined with the not-dismissed filter. Add no other filters; owner and fix-by date do not matter for scan results

   | Scan | Filter |
   | --- | --- |
   | SAST | `(context:tool-id==coverity and occurrence:is-rapid==true,context:tool-id=in=('sigma'));triage:status=in=('not-dismissed')` |
   | SCA | `(context:tool-id=in=('black-duck'));triage:status=in=('not-dismissed')` |

   The first part selects the issues of the scan you ran and is required, because the branch may also hold issues from the other scan type. The second part hides dismissed issues. The scan tool's own response repeats the first part; use it exactly as given. TODO: the combined form (`;` between the two parts) is not yet tested against Polaris.
3. Present:
   - the **total count** first (the `itemCount` in the response, not the number of issues on this page),
   - then a summary of the **top 10**: severity, issue type, file and line, one line each,
   - and, if there are more than 10, how many remain and that `/fetch` shows the rest.
4. Say what was scanned (the file names for SAST, the whole project for SCA) and the branch the results came from.
5. End with one next step: `/fetch` for the details of an issue, or `/fix` to fix one.

If there are zero issues, say so plainly and say what was scanned.

## Where the project details come from

`run_polaris_status` is the only source of the linked application and project. Do not read, search for, or edit any Black Duck state files on disk; their location and format are internal to the tool.

| Status field | Use it for |
| --- | --- |
| `projectId` | Arguments to the Polaris findings MCP (`get_branches`, `list_issues`, `get_issue`, and so on). For issue lists and issue details pass `projectId` only, never together with an application ID. |
| `scanResultsBranchId` | The `branchId` for `list_issues`. Present only once a scan has completed since the last `init`. |
| `applicationName`, `projectName`, `scanResultsBranchName` | What you say to the user |
| `entitledScanTypes` | Checking the user may run a scan type before you try |
| `lastScans` | When each scan type last completed |

Rules:

- **Names only.** Show names to the user, never IDs.
- **Not initialized means not initialized.** If status reports `initialized: false`, go to the `init` skill. Do not rebuild the state from memory or from Polaris lookups.
- **It is local.** Status says what init recorded, not that Polaris still agrees. If a call with these IDs fails because something no longer exists, run `init` again.

## Handling failures

Say what happened in plain language and what the user should do. Do not retry in a loop.

| Situation | What to tell the user |
| --- | --- |
| Not initialized | Run the `init` flow (step 1), then scan. |
| Identity or entitlement check failed | Follow the `init` skill again. If it still fails, report the tool's error and suggest checking the token and entitlements in Polaris. |
| Not entitled to the scan type | Say which scan types the account is entitled to (the tool's error names them). Do not run a different scan type instead. |
| Scan failed in Bridge | Report the error text from the tool. Do not guess a cause. |
| Scan timed out | Say the result is unknown, and suggest trying again. |
| Missing baseline or other setup problem in Polaris | Relay the tool's instructions as they are written. |

More detailed error handling is still to be defined.

## Rules

- Never run a SAST scan on the whole project: SAST is changed files only. SCA is the only whole-project scan, and only when the user asks for it. Never scan without being asked.
- Never pass a file path that did not come from git and exist on disk. SCA takes no file paths.
- Never list issues without the scan-type filter.
- Talk in names (application, project, branch), not IDs.
- Get project details from `run_polaris_status` only. Never read Black Duck state files from disk.
- Report the count first, then the detail.
- Do not edit any file during a scan. Fixing is `/fix`, and only on request.
