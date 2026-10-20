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