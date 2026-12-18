# Changelog

All notable changes to the Black Duck Claude Code Plugin will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.3] - 2026-12-18
### Changed
- Reference LICENSE file for all cases

## [1.0.2] - 2026-12-18
### Added
- `SECURITY.md`: how to report a security vulnerability to Black Duck PSIRT
- `LICENSE`: the disclaimer and use terms for the Black Duck Claude Plug-In

### Changed
- The README's installation instructions no longer ask for GitHub credentials

### Fixed
- Asking for issues with policy violations now lists the issues that violate a policy, not the ones that don't
- An issue's details now include its triage status and dismissal reason from Polaris

## [1.0.1] - 2026-12-15
### Fixed
- The plugin now runs a fixed version of the Black Duck MCP server (`@black-duck/mcp-server@1.2.0`) instead of the latest one published on npm.

## [1.0.0] - 2026-12-14
### Changed
- Releases reach the GitHub repository within a few minutes of being published.

## [0.3.0] - 2026-12-14
### Changed
- No changes to the plugin itself. Each release is now security-scanned before it is published (Polaris SAST and SCA, Black Duck SCA) and gets its own Black Duck version and SBOM.

## [0.2.0] - 2026-12-14
### Changed
- Tests are no longer shipped in the plugin folder
- The Polaris server URL and access token are plugin settings, set under `/plugin` (Installed, blackduck, Configure options). Claude Code keeps the token in its secure credential storage. The MCP server and the security hook read only these settings.

### Removed
- The separate `polaris` MCP server (Polaris's HTTP MCP endpoint). The `scan` and `fetch` skills now look up Polaris applications, projects, branches and issues through the plugin's `black-duck` MCP server, so the plugin starts one MCP server instead of two. `POLARIS_SERVER_URL` and `POLARIS_ACCESS_TOKEN` are still required.
- The plugin no longer reads `POLARIS_SERVER_URL` and `POLARIS_ACCESS_TOKEN` from the shell. Set the plugin settings instead.

## [0.1.1] - 2026-12-10
### Fixed
- README installation instructions now use the Claude Code plugin commands and the GitHub marketplace

## [0.1.0] - 2026-12-10
### Added
- `scan` skill: run SAST, IaC and secrets scans on your changed files, or an SCA scan of your project's dependencies, with Black Duck Polaris
- `fetch` skill: list Polaris issues from your scan results or a project branch, and show the details of one issue
- The workspace is linked to a Polaris application and project on the first scan, and the choice is remembered
- Background SAST scans of files Claude edits, through the plugin's security hook
- Black Duck MCP server integration, pinned to `@black-duck/mcp-server@1.2.0`
- Marketplace `blackduck`, install ID `blackduck@blackduck`
- The hook warns when it cannot write its state folder: at session start and at the end of each turn, and changes are not scanned until it can
- The security hook writes a log of each session under `<BLACKDUCK_HOME or ~/.blackduck>/hook/logs/`, one folder per linked Polaris application and project and a shared `no-project` folder, with an errors-only `hook-error.log`
- `BLACKDUCK_HOOK_LOG_LEVEL` (`error`, `warn`, `info`, `debug`; default `info`) sets how much the hook logs
- At `info` the log records the result of each hook event, Stop and turn, and each Sigma install and scan, without code, finding text or prompt text; `debug` adds how each result was reached and Sigma's full output
- Lock faults, uncovered files, failed snapshots and failed installs are logged at `warn` and `error`

### Changed
- The security hook keeps its working state and scan files under `<BLACKDUCK_HOME or ~/.blackduck>/hook/state/`, readable only by the user, instead of the system temp folder

### Removed
- `BLACKDUCK_SAST_DEBUG` and the debug log it wrote to the OS temp folder; use `BLACKDUCK_HOOK_LOG_LEVEL=debug`. A `debug` log can hold the code that was scanned and any credentials in it. Review it before you share it.
- `BLACKDUCK_AGENTIC_HOOK_LOG`; the outcome feed is now set with `BLACKDUCK_SAST_OUTCOMES_FILE`
