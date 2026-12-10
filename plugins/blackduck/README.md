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

## Configuration

Set up your Polaris environment variables:
```bash
POLARIS_SERVER_URL="https://your-polaris-instance.com"
POLARIS_ACCESS_TOKEN="your-polaris-access-token"
```

## Quick Start
```
# set environment variables

/plugin marketplace add blackducksoftware/blackduck-signal-plugins
/plugin install blackduck@blackduck

Scan my code changes
Scan project for component vulnerabilities
```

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
