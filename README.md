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

In Claude Code:

```
/plugin marketplace add blackducksoftware/blackduck-signal-plugins
/plugin install blackduck@blackduck
```

Or from a shell:

```bash
claude plugin marketplace add blackducksoftware/blackduck-signal-plugins
claude plugin install blackduck@blackduck
```

The marketplace tracks the `stable` branch, which holds released versions only. To pick up a new release, run
`/plugin marketplace update`, or turn on auto-update for the `blackduck` marketplace under Marketplaces in `/plugin`.

## Prerequisites

- Black Duck Polaris account and access
- `POLARIS_SERVER_URL` and `POLARIS_ACCESS_TOKEN` environment variables configured
- Claude Code CLI installed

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

Set up your Polaris environment variables:
```bash
export POLARIS_SERVER_URL="https://your-polaris-instance.com"
export POLARIS_ACCESS_TOKEN="your-access-token"
```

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