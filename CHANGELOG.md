# Changelog

All notable changes to the Black Duck Claude Code Plugin will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]
### Changed
- The security hook keeps its working state and scan files under `<BLACKDUCK_HOME or ~/.blackduck>/hook/state/`, readable only by the user, instead of the system temp folder
- The Polaris server URL and access token are plugin settings, set under `/plugin` (Installed, blackduck, Configure options). Claude Code keeps the token in its secure credential storage. The MCP servers and the security hook read only these settings.

### Added
- The hook warns when it cannot write its state folder: at session start and at the end of each turn, and changes are not scanned until it can
- The security hook writes a log of each session under `<BLACKDUCK_HOME or ~/.blackduck>/hook/logs/`, one folder per linked Polaris application and project and a shared `no-project` folder, with an errors-only `hook-error.log`
- `BLACKDUCK_HOOK_LOG_LEVEL` (`error`, `warn`, `info`, `debug`; default `info`) sets how much the hook logs
- At `info` the log records the result of each hook event, Stop and turn, and each Sigma install and scan, without code, finding text or prompt text; `debug` adds how each result was reached and Sigma's full output
- Lock faults, uncovered files, failed snapshots and failed installs are logged at `warn` and `error`

### Removed
- `BLACKDUCK_SAST_DEBUG` and the debug log it wrote to the OS temp folder; use `BLACKDUCK_HOOK_LOG_LEVEL=debug`. A `debug` log can hold the code that was scanned and any credentials in it. Review it before you share it.
- `BLACKDUCK_AGENTIC_HOOK_LOG`; the outcome feed is now set with `BLACKDUCK_SAST_OUTCOMES_FILE`
- The plugin no longer reads `POLARIS_SERVER_URL` and `POLARIS_ACCESS_TOKEN` from the shell. Set the plugin settings instead.

## [1.0.0] - 2026-10-07
### Added
- Initial release of Black Duck Claude Code Plugin
- `init` skill: Prepare workspace for Black Duck Polaris scans
- `scan` skill: Run SAST and SCA security scans  
- `fetch` skill: List and view security issues from scan results
- Support for Black Duck Polaris integration
- MCP server integration for security analysis

### Features
- Static Application Security Testing (SAST) scanning
- Software Composition Analysis (SCA) scanning  
- Vulnerability management and reporting
- Integration with Black Duck Security platform

[Unreleased]: https://github.com/yourorg/claude-code-plugin/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/yourorg/claude-code-plugin/releases/tag/v1.0.0