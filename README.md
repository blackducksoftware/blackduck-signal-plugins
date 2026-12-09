# Black Duck Claude Code Plugin

A Claude Code plugin that integrates Black Duck Polaris security scanning capabilities directly into your development workflow.

## Features

- **Security Scanning**: Run SAST and SCA scans on your code
- **Vulnerability Management**: View and manage security findings
- **Workspace Integration**: The first scan links your workspace to a Polaris application and project
- **Real-time Analysis**: Get security insights as you develop

## Available Skills

### `/scan` - Run Security Scans  
Execute SAST (Static Application Security Testing) and SCA (Software Composition Analysis) scans on your code and dependencies. The first scan in a workspace asks which Polaris application and project to save the results to, and remembers the choice. Ask to change the project at any time to switch.

### `/fetch` - View Security Issues
List and examine security issues, vulnerabilities, and findings from your scan results.

## Installation

### Latest Stable Version
```bash
claude-code install-plugin git+https://github.com/yourorg/claude-code-plugin.git@v1.0.0
```

### Development Version (may be unstable)
```bash
claude-code install-plugin git+https://github.com/yourorg/claude-code-plugin.git@main
```

### Specific Version
```bash
claude-code install-plugin git+https://github.com/yourorg/claude-code-plugin.git@v1.1.0
```

## Prerequisites

- Black Duck Polaris account and access
- Your Polaris server URL and access token, entered as plugin settings (see Configuration)
- Claude Code 2.1.207 or later. Earlier versions may not pass the plugin settings to the security hook or the MCP server, and the plugin then has no Polaris server URL or access token.

## Quick Start

1. Install the plugin (see Installation section above)
2. Navigate to your project directory
3. Run a security scan (the first time, you are asked which Polaris application and project to use):
   ```bash
   claude-code /scan
   ```
4. View the results:
   ```bash
   claude-code /fetch
   ```

## Configuration

The plugin has two settings, **Polaris server URL** and **Polaris access token**. Both are required. They apply to every project and every session, and the MCP servers and the security hook use the same values.

**At install.** Installing the plugin from `/plugin` opens a **Configure Black Duck** dialog for both settings, each marked required. If you close it without saving, the plugin stays installed but is listed under **Needs attention** with an error that an option isn't set, and it works only once you set both as described next.

**Set or change them.** In Claude Code, run `/plugin`, open the **Installed** tab, select `blackduck`, then **Configure options**. Restart Claude Code afterwards. From a terminal, `claude plugin configure blackduck@<marketplace>` lists the settings, and piping a JSON object of the values to it with `--values-stdin` sets them. That needs Claude Code 2.1.285 or later. `/config` lists the server URL, so you can change it there too, from Claude Code 2.1.269. It does not list the access token. Prefer `/plugin` for the access token. When scripting, give `--values-stdin` its JSON from a file with mode 0600 or from a prompt that does not echo (for example `read -s`). Never put it on the command line as a literal, where it lands in shell history.

The shell variables `POLARIS_SERVER_URL` and `POLARIS_ACCESS_TOKEN` are no longer read. A value set there is ignored.

**Where they are stored.** Both paths are under `CLAUDE_CONFIG_DIR` when it is set.
- The server URL is in `~/.claude/settings.json`, under `pluginConfigs`.
- The access token is never written to `settings.json`. Claude Code stores it in the macOS Keychain. On Linux it is in `~/.claude/.credentials.json`, mode 0600. On Windows it is in `%USERPROFILE%\.claude\.credentials.json`, which only your user profile can read.

On Linux and Windows the token is plain text in that file, protected only by file permissions. That is the same protection Claude Code gives its own login.

The token reaches the Black Duck MCP server and the security hook only through their process environment. It is never written to plugin files, and the hook log redacts it.

## Hook logs

The security hook keeps a log of what it did in each Claude Code session, so you can see what it scanned and why a Stop was or was not blocked.

**Where.** Logs are under `<BLACKDUCK_HOME or ~/.blackduck>/hook/logs/`. Each Polaris application and project that `/scan` has linked a workspace to has its own folder, `<application>--<project>--<hash>/`. Sessions in a workspace that is not linked share the `no-project/` folder.

**Files.** Each folder holds:
- `hook.log`, every entry at or above the log level;
- `hook-error.log`, errors only;
- up to five rotated copies of each, gzipped, made when a file reaches 20 MB.

A folder with no writes for a year is removed.

**Level.** Set `BLACKDUCK_HOOK_LOG_LEVEL` to `error`, `warn`, `info` or `debug`. The default is `info`, which records the result of each hook event, each Stop and each turn, and the outcome of each Sigma install and scan, using only paths, counts and statuses. `debug` adds how each result was reached, including Sigma's full console output and result.

A `debug` log can hold the code that was scanned and any credentials in it. Review it before you share it.

**Outcome feed.** `BLACKDUCK_SAST_OUTCOMES_FILE`, set to an absolute path, names a file to which the hook appends one JSON line for each finding it showed Claude and how it ended. It is separate from the logs above.

## Hook state

The security hook keeps its working files in `<BLACKDUCK_HOME or ~/.blackduck>/hook/state/`: the changes it has recorded, a copy of each changed file's earlier version, and short-lived scan files.

The folder is readable only by you on macOS and Linux, and folders unused for 7 days are removed.

If the hook cannot write this folder, it says so when the session starts and at the end of each turn, and changes are not scanned.

## Version History

See [CHANGELOG.md](CHANGELOG.md) for detailed version history and changes.

## Support

- Create an issue in this repository
- Contact the Black Duck support team
- Check the [Black Duck Polaris documentation](https://sig-product-docs.synopsys.com/bundle/polaris/page/user_guide/topics/c_polaris_user_guide.html)

## Contributing

This plugin is actively developed. Contributions and feedback are welcome!

## License

Copyright (c) 2026 Black Duck Software, Inc. All rights reserved worldwide.