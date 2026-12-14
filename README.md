# Black Duck Claude Code Plugin

Signal Agentic Fix finds and fixes your security vulnerabilities without leaving Claude Code. This plugin connects to Black Duck Polaris to scan your code and dependencies, surface vulnerabilities, and fix them before they can be exploited.

## Features

- **Static analysis (SAST)**: Scan your uncommitted code changes for security flaws before you commit.
- **Dependency analysis (SCA)**: Scan your project's open-source dependencies for known vulnerabilities and license risks.
- **Background scans find and fix issues**: SAST scans run automatically as Claude edits, without interrupting your work.
- **Burn down your backlog**: Fetch issues from your Polaris backlog and fix them without leaving Claude Code.
- **Backed by your Polaris project**: Your local repository is linked to a Polaris project, so scans use your existing triage history and policies.


## Prerequisites

- Black Duck Polaris with access enabled
- Claude installed
- Node 24+

## Quick Start

1. In Claude Code, add the marketplace and install the plugin:

   ```
   /plugin marketplace add blackducksoftware/blackduck-signal-plugins
   /plugin install blackduck@blackduck
   ```

2. In the **Configure Black Duck** dialog, enter your **Polaris server URL** (for example `https://<your-polaris-host>`) and your **Polaris access token**, then save.

3. Ask Claude to scan:

   ```
   Scan my code changes
   Scan project for component vulnerabilities
   ```

## Configuration

The plugin has two required settings, **Polaris server URL** and **Polaris access token**. Claude Code asks for both when you install the plugin, and they apply to every project.

To change them later:

1. Run `/plugin` and open the **Installed** tab.
2. Select `blackduck`, then **Configure options**.

If you closed the install dialog without saving, the plugin is listed under **Needs attention** until both are set.

Claude Code stores your access token the same way it stores your Claude Code login. It is never saved in the plugin's files.

## Installing and updating

From a shell instead of Claude Code:

```bash
claude plugin marketplace add blackducksoftware/blackduck-signal-plugins
claude plugin install blackduck@blackduck
```

The marketplace tracks the `stable` branch, which holds released versions only, so you install once and keep
receiving releases. To pick up a new release, run `/plugin marketplace update blackduck`, or turn on auto-update for the
`blackduck` marketplace under Marketplaces in `/plugin`.

Install from this marketplace **or** the claude.ai plugin directory, not both. With both installed, only one
copy's hooks load.

To enable the plugin for everyone on a project, commit this to `.claude/settings.json`:

```json
{
  "extraKnownMarketplaces": {
    "blackduck": {
      "source": { "source": "github", "repo": "blackducksoftware/blackduck-signal-plugins", "ref": "stable" }
    }
  },
  "enabledPlugins": { "blackduck@blackduck": true }
}
```

While the GitHub repository is private you need read access and working git credentials: run
`gh auth login` and then `gh auth setup-git` (or use an SSH key loaded in ssh-agent).

## Typical Workflows

| Prompt | Expected Action |
|---|---|
| Scan my code changes | Runs a SAST scan on code changes. Code changes are detected via git. A short form of this scan is `/blackduck:scan sast`. Links your local project to an existing Polaris project to save results there and reuse its triage history and policies. The first scan asks which application and project to use, then remembers it. |
| Scan for 3rd party vulnerabilities | Runs a SCA scan on the project. A short form of this scan is `/blackduck:scan sca`. Links your local project to an existing Polaris project to save results there and reuse its triage history and policies. The first scan asks which application and project to use, then remembers it. |
| Show my last scan results | Displays issues from the last scan |
| Show issues from the default Polaris branch | Displays issues from the Polaris default branch of the application and project linked to |
| Show more details on issue X | Displays full details on any given issue already in context |
| Show me only SAST issues | Filters issues based on criteria |


## Support

- [Black Duck](https://www.blackduck.com/)
- [Community Portal](https://community.blackduck.com)
- [Email](mailto:support@blackduck.com)
