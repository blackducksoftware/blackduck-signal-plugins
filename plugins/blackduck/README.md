# Black Duck Claude Code Plugin

Signal Agentic Fix finds and fixes your security vulnerabilities without leaving Claude Code. This plugin connects to Black Duck Polaris to scan your code and dependencies, surface vulnerabilities, and fix them before they can be exploited.

## Features

- **Static analysis (SAST)**: Scan your uncommitted code changes for security flaws before you commit.
- **Dependency analysis (SCA)**: Scan your project's open-source dependencies for known vulnerabilities and license risks.
- **Background scans find and fix issues**: SAST scans run automatically as Claude edits, without interrupting your work.
- **Burn down your backlog**: Fetch issues from your Polaris backlog and fix them without leaving Claude Code.
- **Backed by your Polaris project**: Your local repository is linked to a Polaris project, so scans use your existing triage history and policies.


## Prerequisites

- Black Duck Polaris account and access
- Your Polaris server URL and access token, entered as plugin settings (see Configuration)
- Claude Code 2.1.207 or later. Earlier versions may not pass the plugin settings to the security hook or the MCP server, and the plugin then has no Polaris server URL or access token.
- Node 24+

## Configuration

The plugin has two settings, **Polaris server URL** and **Polaris access token**. Both are required. They apply to every project and every session, and the MCP server and the security hook use the same values.

**At install.** Installing the plugin from `/plugin` opens a **Configure Black Duck** dialog for both settings, each marked required. If you close it without saving, the plugin stays installed but is listed under **Needs attention** with an error that an option isn't set, and it works only once you set both as described next.

**Set or change them.** In Claude Code, run `/plugin`, open the **Installed** tab, select `blackduck`, then **Configure options**. Restart Claude Code afterwards. From a terminal, `claude plugin configure blackduck@<marketplace>` lists the settings, and piping a JSON object of the values to it with `--values-stdin` sets them. That needs Claude Code 2.1.285 or later. `/config` lists the server URL, so you can change it there too, from Claude Code 2.1.269. It does not list the access token. Prefer `/plugin` for the access token. When scripting, give `--values-stdin` its JSON from a file with mode 0600 or from a prompt that does not echo (for example `read -s`). Never put it on the command line as a literal, where it lands in shell history.

The shell variables `POLARIS_SERVER_URL` and `POLARIS_ACCESS_TOKEN` are no longer read. A value set there is ignored.

**Where they are stored.** Both paths are under `CLAUDE_CONFIG_DIR` when it is set.
- The server URL is in `~/.claude/settings.json`, under `pluginConfigs`.
- The access token is never written to `settings.json`. Claude Code stores it in the macOS Keychain. On Linux it is in `~/.claude/.credentials.json`, mode 0600. On Windows it is in `%USERPROFILE%\.claude\.credentials.json`, which only your user profile can read.

On Linux and Windows the token is plain text in that file, protected only by file permissions. That is the same protection Claude Code gives its own login.

The token reaches the Black Duck MCP server and the security hook only through their process environment. It is never written to plugin files, and the hook log redacts it.

## Quick Start
```
/plugin marketplace add blackducksoftware/blackduck-signal-plugins
/plugin install blackduck@blackduck   # asks for the two plugin settings (see Configuration)

Scan my code changes
Scan project for component vulnerabilities
```

## Typical Workflows

| Prompt | Expected Action |
|---|---|
| Scan my code changes | Runs a SAST scan on code changes. Code changes are detected via git. A short form of this scan is `/blackduck:scan sast`. Links your local project to an existing project in Polaris to ??? |
| Scan for 3rd party vulnerabilities | Runs a SCA scan on the project. A short form of this scan is `/blackduck:scan sca`. Links your local project to an existing project in Polaris to ??? |
| Show my last scan results | Displays issues from the last scan |
| Show issues from the default Polaris branch | Displays issues from the Polaris default branch of the application and project linked to |
| Show more details on issue X | Displays full details on any given issue already in context |
| Show me only SAST issues | Filters issues based on criteria |


## Support

- [Black Duck](https://www.blackduck.com/)
- [Community Portal](https://community.blackduck.com)
- [Email](mailto:support@blackduck.com)
