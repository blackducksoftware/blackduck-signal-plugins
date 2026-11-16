---
name: scan
description: Run a Black Duck Security security scan and list the findings. Runs a SAST scan on the user's staged and modified files by default, or an SCA scan of the project's dependencies when the user asks for one. Use whenever the user asks for a security scan, SAST, SCA, a vulnerability scan, a scan of their dependencies, or a security check of their code or changes, or runs /scan. Prefer this over a manual security review of the diff, because it returns Black Duck Security results.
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
- The user wants an issue fixed. Use `/fix`.
- The user did not ask for a scan. Never start one on your own.

## Scan Workflow
```
1. Make sure the workspace is linked to a Polaris project
2. Choose the scan type
   2.1 SAST scan
      2.1.1 Find the changed files
      2.1.2 Filter and narrow
      2.1.3 Announce and scan
   2.2 SCA scan
      2.2.1 Announce and scan
3. Fetch and summarized results
```

### 1. Make sure the workspace is linked to a Polaris project

Scanning needs the workspace linked to one Polaris **application** and **project**, so the results have somewhere to go. Call `run_polaris_status` with the absolute workspace path.

- **Initialized:** continue. Keep the result: it holds the application and project names, the project ID and the entitled scan types, and you will need them below. `run_polaris_status` tool is the only source of that information. Do not look for it on disk.
- **Not initialized:** do "Link the workspace" below, using the status result you just received (it may already contain the application and project names the user typed in). Do not call `run_polaris_status` again before linking: it can prompt the user a second time. After linking succeeds, continue with the same request. Do not make the user retype `/scan`.

If the scan later fails because the stored identity or entitlements no longer match, do "Link the workspace" again. The stored application and project are confirmed with the user, not asked for from scratch.

### Link the workspace

Linking does not create applications or projects. They must already exist in Polaris.

**Switching.** If the workspace is already linked and the user asks to change the application or project, do this section from the lookups on, and tell them that future scans will be linked to the new application and project. Do not switch silently, and do not offer to switch without the user asking.

**Names from the status result.** When `run_polaris_status` returns `initialized: false` together with `applicationName` and `projectName`, the user has just been asked and answered. Do not ask again, do not ask whether to type or search, and do not ask them to confirm. Go straight to resolving those two names to IDs with the lookups below.

**Names missing.** Explain why you are asking, once (see "Why we ask"), then ask whether the user wants to type the names or search Polaris. Skip the explanation when the user gave the names themselves (for example `/scan MyApp MyProject`).

**Why we ask.** Say it in plain words, for example: "To scan, I need to know which Polaris application and project this code belongs to. That lets me show your results with that project's own data, like its triage decisions and policies." Keep to these points: both the application and the project are required, they are needed so results can be shown alongside the project's existing triage data and policies, and the question is asked once. Do not use the words "branch" or "init", and do not explain how it works internally.

**Lookups** (Polaris MCP):

1. Call `get_portfolio_id` once.
2. Call `get_portfolio_applications` with the user's text as the filter. If there are several matches, list them by name and ask the user to choose.
3. Call `get_portfolio_projects` with the chosen application ID. Same rule for several matches.

Match typed names exactly. If a name does not match, show the closest candidates and ask; never pick one silently or guess an ID. If the application or project does not exist, stop and tell the user: they must be created in Polaris first, this plugin does not create them.

**Link.** Call `run_polaris_init` with the workspace path and the application and project **IDs and names**. Never invent or reuse an ID from memory: every ID must come from a lookup in this session. It checks the user's identity and entitlements.

On success, continue with the scan. If the result reports no entitled scan types, say so plainly: the workspace is linked, but scanning will not work until the account is entitled in Polaris. Keep the result: it holds the entitled scan types.

### 2. Choose the scan type

SCA only if the user asked for it (see "What gets scanned"). Otherwise SAST. If the user asked for SCA, go to "SCA scan" below; the changed-files steps do not apply.

Check the scan type against `entitledScanTypes` from the status result, or from the `run_polaris_init` result if the workspace was just linked. If it is missing, say the account is not entitled to it, name the scan types it is entitled to, and stop. Do not run a different scan type instead. The scan tool also checks this itself.

### Name the target

Each scan announcement names the linked application and project by name, from the status result, in one short line: for example, "Scanning against *MyApp / MyProject*." Results are uploaded to that project and shown with its triage data and policies, so a wrong link would put findings in the wrong place and apply the wrong triage and policies; this line lets the user catch it.

This is a statement, not a question. Do not wait for an answer, and do not ask "is this the right project?". 

If the conversation recently fetched issues from a **different** project than the linked one, name both in the same line: "Scanning against *X / Y*, the linked project. You were just looking at *A / B*." Still a statement, not a question; the user can say to switch.

## 2.1 SAST scan

### 2.1.1 Find the changed files

Run both commands from the **workspace path** (the path you pass to `run_polaris_sast_scan`), not the repository root:

```bash
git diff HEAD --name-only --relative -z --diff-filter=d --ignore-submodules
git ls-files -z --others --exclude-standard
```

Combine both outputs into one list, without duplicates. Each output is a NUL-separated list of plain paths.

- The first command lists staged and unstaged modifications. Deleted files are left out, and a renamed file appears under its new path only.
- The second lists new files that are not yet tracked, and respects `.gitignore`.
- `--relative` makes the paths relative to the workspace path, which is what `run_polaris_sast_scan` needs, and leaves out files outside it.
- **Repository with no commits yet:** `git diff HEAD` fails. Use this in its place, and still run the `git ls-files` command:

  ```bash
  git diff --cached --name-only --relative -z --diff-filter=d --ignore-submodules
  ```

#### Comparing against a git reference branch (only when asked)

"Branch" in this section always means a **git** branch or ref in the user's local repository, used only with `git diff`.

Do this **only when the user asks** to compare against a git reference branch or ref, for example "scan everything that differs from `main`" or "compare against `origin/develop`". A plain `/scan` never does this, and never offer it on your own.

- The user must name the ref. Never guess or default one. If they ask for a comparison without naming a ref, ask which one.
- Also run, from the workspace path, with the ref the user named:

  ```bash
  git diff <ref>...HEAD --name-only --relative -z --diff-filter=d --ignore-submodules
  ```

  Combine its output with the lists above, without duplicates. It adds the files changed on the current git branch since it diverged from the ref, including committed changes.
- If the command fails (for example, the ref does not exist), report git's error and ask the user for a valid ref. Do not substitute another one.

### 2.1.2 Filter and narrow

Drop from the candidates:

- **Binaries.** Images, archives, compiled artifacts, fonts, and anything git treats as binary.
- **Lockfiles.** `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `poetry.lock`, `Pipfile.lock`, `Cargo.lock`, `Gemfile.lock`, `composer.lock`, `go.sum`, and similar.

### 2.1.3 Announce and scan

Tell the user what is about to be scanned: the file count and the file names (abbreviate long lists), and the linked application and project (see "Name the target"). Mention any files that were filtered out. If a git reference branch was used, name it, for example "including changes since `main`". Then call `run_polaris_sast_scan` with the workspace path and the file list.

Scans can take a while. Do not start any other work against the same workspace while it runs.

## SCA scan

### 2.2 Announce and scan

Tell the user that the whole project will be scanned for dependency issues, that it can take a while, and which application and project the results go to (see "Name the target"). Call `run_polaris_sca_scan` with the workspace path only. Do not pass files and do not run the git steps above. Do not start any other work against the same workspace while it runs.

## 3.Fetch and summarize the results

Both scan types end here. A successful scan returns the application name, project name and Polaris branch name (`scanResultsBranchName`), and usually the project ID and Polaris branch ID (`projectId`, `scanResultsBranchId`). The Polaris branch holds the results of the latest scans, shared by both scan types, so **always filter to the scan you just ran**. A new scan of the same type replaces the previous one.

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
   - `filter`: the scan-type filter below, combined with the default status filter (hides dismissed issues). Add no other filters; owner and fix-by date do not matter for scan results

   | Scan | Filter |
   | --- | --- |
   | SAST | `(context:tool-type==sast);triage:status=in=('not-dismissed','to-be-fixed')` |
   | SCA | `(context:tool-type==sca);triage:status=in=('not-dismissed','to-be-fixed')` |

   The first part selects the issues of the scan you ran and is required, because the branch may also hold issues from the other scan type. The second part is the default status filter, which hides dismissed issues. The scan tool's own response repeats the first part; use it exactly as given.
3. Present:
   - the **total count** first (the `itemCount` in the response, not the number of issues on this page),
   - then a summary of the **top 10**: severity, issue type, file and line, one line each,
   - and, if there are more than 10, how many remain and that `/fetch` shows the rest.
4. Say what was scanned (the file names for SAST, the whole project for SCA)
5. End with one next step: `/fetch` for the details of an issue, or assist to the user with `/fix`.

If there are zero issues, say so plainly and say what was scanned.

## Where the project details come from

`run_polaris_status` is the only source of the linked application and project.

| Status field | Use it for |
| --- | --- |
| `projectId` | Arguments to the Polaris findings MCP (`get_branches`, `list_issues`, `get_issue`, and so on). For issue lists and issue details pass `projectId` only, never together with an application ID. |
| `scanResultsBranchId` | The `branchId` for `list_issues`. Present only once a scan has completed since the workspace was last linked. |
| `applicationName`, `projectName`, `scanResultsBranchName` | What you say to the user |
| `entitledScanTypes` | Checking the user may run a scan type before you try |
| `lastScans` | When each scan type last completed |

Rules:

- **Names only.** Show names to the user, never IDs.
- **Not initialized means no workspace linked.** If status reports `initialized: false`, do "Link the workspace". Do not rebuild the state from memory or from Polaris lookups.
- **It is local.** Status says what linking recorded, not that Polaris still agrees. If a call with these IDs fails because something no longer exists, do "Link the workspace" again.

## Handling failures

Say what happened in plain language and what the user should do. Do not retry in a loop.

| Situation | What to tell the user |
| --- | --- |
| Not initialized | Do "Link the workspace" (step 1), then scan. |
| Polaris URL or access token not configured, or rejected | These are set in the environment outside Claude Code (`POLARIS_SERVER_URL`, `POLARIS_ACCESS_TOKEN`). Ask the user to check them and restart. Never ask the user to paste a token into the chat, and never echo one. |
| Application or project not found | It must exist in Polaris first. Offer to search again. |
| Identity or entitlement check failed | Do "Link the workspace" again. If it still fails, report the tool's error and suggest checking the token and entitlements in Polaris. |
| Black Duck MCP tool unavailable | The Black Duck MCP server is not running. Ask the user to check the plugin's MCP configuration. |
| Not entitled to the scan type | Say which scan types the account is entitled to (the tool's error names them). Do not run a different scan type instead. |
| Scan failed in Bridge | Report the error text from the tool. Do not guess a cause. |
| Scan timed out | Say the result is unknown, and suggest trying again. |
| Missing baseline or other setup problem in Polaris | Relay the tool's instructions as they are written. |

More detailed error handling is still to be defined.

## Rules

- Never run a SAST scan on the whole project: SAST is changed files only. SCA is the only whole-project scan, and only when the user asks for it. Never scan without being asked.
- Never pass a file path that did not come from git and exist on disk. SCA takes no file paths.
- Compare against a reference branch only when the user asks for it and names the ref. Never guess one.
- Never list issues without the scan-type filter.
- Talk in names (application, project, branch), not IDs.
- Get project scan details from `run_polaris_status` only.
- Check `run_polaris_status` before asking the user anything, and ask one question at a time, only for what is missing.
- Link the workspace only in service of a scan, or when the user asks to switch the project. Never offer a scan afterwards on your own.
- Report the count first, then the detail.
- Do not edit any file during a scan.
