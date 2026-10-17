---
name: init
description: Prepare the workspace for a Black Duck Polaris scan by linking it to a Polaris application and project and reporting which scan types the user may run. Use only when the user wants to scan or analyze their code or code changes and the workspace has not been set up yet, or when they ask to set up or switch the Polaris project used for scanning.
argument-hint: "[application] [project]"
---

# Initialize the workspace for Polaris

Initialization links this workspace to one Polaris **application** and **project**, verifies the user's identity, and records which scan types they are entitled to run. Scanning depends on it.

Initialization does not create applications or projects. They must already exist in Polaris.

## When to use

Initialization is a prerequisite for **scanning or analyzing the user's code** and for nothing else. Only run it when:

- The user wants to scan or analyze their code base or code changes, and the workspace is not initialized yet. Run this flow first, then continue with the scan.
- The user runs `/init` or explicitly asks to set up, connect, or switch the Polaris application or project used for scanning.

## When not to use

- The user is not asking to scan or analyze code. Do not check status or initialize just because Polaris, security, or issues come up in the conversation.
- The workspace is already initialized and the user did not ask to change it. Do not re-collect application and project; the status check in step 1 is enough.
- The user only wants to look at issues already in Polaris or to fix an issue in context. Use `fetch` or `fix`; they do not need initialization.

## Tools

| Tool | Server | Purpose |
| --- | --- | --- |
| `run_polaris_status` | Black Duck MCP | Read-only. Reports whether the workspace is initialized and the stored application, project and entitled scan types. Makes no remote calls. |
| `run_polaris_init` | Black Duck MCP | Saves the application and project, checks identity and entitlements. Needs IDs **and** names. |
| `get_portfolio_id`, `get_portfolio_applications`, `get_portfolio_projects` | Polaris findings MCP | Resolve names to IDs and let the user search. |

## Workflow

### 1. Check current state

Call `run_polaris_status` with the absolute workspace path first, always.

- **Initialized and the user did not ask to change it:** if this was part of a scan request, continue with the scan; the `scan` skill names the linked application and project in its announcement, so do not ask the user to confirm them. If the user ran `/init` directly, tell them the stored application, project and entitled scan types, then stop.
- **Initialized and the user asked to switch:** continue to step 2, noting that the stored selection will be overwritten.
- **Not initialized:** continue to step 2. If the result also contains `applicationName` and `projectName`, the tool has already asked the user for them; step 2 says what to do with them.

### 2. Get the application and project

**Names from the status result.** When `run_polaris_status` returns `initialized: false` together with `applicationName` and `projectName`, the user has just been asked and answered. Do not ask again, do not ask whether to type or search, and do not ask them to confirm. Go straight to resolving those two names to IDs with the lookups below, then to step 3.

**Names missing.** Explain why you are asking, in one or two sentences and only once (see "Why we ask" below), then ask whether the user wants to type the names or search Polaris.

**Why we ask.** The scan needs a Polaris project to save its results to. Say this in plain words, for example: "To scan, I need to know which Polaris project to save the results to. Your scan results go to a personal area of that project, separate from the team's own results, and I'll remember the choice so I won't ask again."

Keep to these points: results are saved in a Polaris project, they are the user's own and do not mix with the team's results, and the question is asked once. Do not use the words "branch" or "init", and do not explain how it works internally. Skip the explanation when the user gave the names themselves (for example `/init MyApp MyProject`) or when the names came from the status result.

**Searching.**

1. Call `get_portfolio_id` once.
2. Call `get_portfolio_applications` with the user's text as the filter. If there are several matches, list them by name and ask the user to choose.
3. Call `get_portfolio_projects` with the chosen application ID. Same rule for several matches.

Typed names: resolve them with the same lookups. Match exactly. If the name does not match, show the closest candidates and ask; never pick one silently or guess an ID.

If the application or project does not exist, stop and tell the user. They must be created in Polaris first; this plugin does not create them.

### 3. Run initialization

Call `run_polaris_init` with the workspace path and the application and project **IDs and names** from step 2.

Never invent or reuse an ID from memory. Every ID must come from a Polaris lookup in this session.

### 4. Report the result

On success, tell the user, using **names, never IDs**:

- the application and project now linked,
- that the workspace is ready,
- the scan types they are entitled to.

If the user came here to scan, continue straight to the scan. Otherwise stop after reporting. Never offer, suggest, or ask whether to run a scan.

If the result reports no entitled scan types, say so plainly. The workspace is linked, but scanning will not work until the account is entitled in Polaris.

## Handling failures

Say what happened in plain language and what the user should do. Do not retry in a loop.

| Situation | What to tell the user |
| --- | --- |
| Polaris URL or access token not configured, or rejected | These are set in the environment outside Claude Code (`POLARIS_SERVER_URL`, `POLARIS_ACCESS_TOKEN`). Ask the user to check them and restart. Never ask the user to paste a token into the chat, and never echo one. |
| Application or project not found | It must exist in Polaris first. Offer to search again. |
| Identity or entitlement check failed | Report the error from the tool and suggest verifying the token's permissions in Polaris. |
| Tool unavailable | The Black Duck MCP server is not running. Ask the user to check the plugin's MCP configuration. |

Retry only once, and only for an error the tool describes as transient.

## Rules

- Talk to the user in names. IDs are for tool calls only.
- Run status and init only in service of a scan or analysis, or an explicit setup request.
- Check status before asking the user anything.
- One question at a time, and only for what is missing.
- Read the stored configuration through `run_polaris_status` only. Never look for or read Black Duck state files on disk, and never write the stored configuration by hand; only `run_polaris_init` changes it.
- Nothing here triggers a scan, and init never offers or suggests one. The only time a scan follows init is when the user's own request was to scan.
