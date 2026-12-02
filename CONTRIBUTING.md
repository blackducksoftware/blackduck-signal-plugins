# Contributing to Black Duck Claude Code Plugin

This document describes our development workflow for contributing to the Black Duck Claude Code Plugin.

## Development Workflow Overview

We use a **Release Branch + Release Candidate (RC)** workflow that allows:
- Continuous development on `main` 
- Stable release preparation on `release/` branches
- Thorough testing with release candidates
- Professional releases via GitLab automation

## Workflow Diagram

```
main (continued development)
├── release/v1.1 (stabilization branch)
    ├── v1.1.0-rc1 (testing tag)
    ├── v1.1.0-rc2 (testing tag, if needed)
    └── v1.1.0 (final release tag → GitLab Release)
```

## Complete Release Process

### 1. Prepare for Release

When ready to create a new release:

```bash
# Ensure main is up to date
git checkout main
git pull origin main

# Create release branch from main
git checkout -b release/v1.1
git push origin release/v1.1
```

### 2. Create Release Candidate

```bash
# From the release branch, create first RC
git checkout release/v1.1
git tag -a v1.1.0-rc1 -m "Release Candidate 1 for v1.1.0

- Enhanced scan skill with timeout parameter
- Improved error messages in fetch skill  
- Updated documentation"

git push origin v1.1.0-rc1
```

**What happens:**
- GitLab CI runs `validate_plugin` job using Claude Code CLI
- GitLab CI runs `build_release_candidate` job  
- Shows installation command for testers
- No official GitLab release is created (RCs are for testing only)

### 3. Testing Phase

**Communicate to testers:**
```markdown
🧪 **v1.1.0-rc1 is ready for testing!**

**Install:** 
```bash
claude-code install-plugin git+https://gitlab.com/yourorg/claude-code-plugin.git@v1.1.0-rc1
```

**What to test:**
- New timeout parameter in `/scan` skill
- Enhanced error messages
- Cross-platform compatibility

**Report issues:** [Create an issue](../../issues/new) with `RC Testing` label
```

### 4. Fix Issues (if needed)

If testing reveals bugs:

```bash
# Fix issues in release branch
git checkout release/v1.1
git commit -m "fix: resolve scan timeout validation issue"

# Create new RC
git tag -a v1.1.0-rc2 -m "Release Candidate 2 for v1.1.0

Fixed:
- Scan timeout validation issue
- Windows compatibility problem"

git push origin v1.1.0-rc2
```

### 5. Create Final Release

When RC testing passes:

```bash
# Create final release tag
git checkout release/v1.1
git tag -a v1.1.0 -m "Stable Release v1.1.0

New Features:
- Enhanced scan skill with timeout parameter
- Improved error messages in fetch skill
- Better cross-platform support

Bug Fixes:
- Fixed scan timeout validation
- Resolved Windows compatibility issues"

git push origin v1.1.0
```

**What happens:**
- GitLab CI runs `validate_plugin` job using Claude Code CLI
- GitLab CI runs `create_official_release` job
- Creates professional GitLab Release page with download assets  
- Includes installation instructions and changelog link

### 6. Continue Development

**Parallel development on main:**
```bash
# Switch back to main for new features
git checkout main

# Optional: merge release fixes back to main
git merge release/v1.1

# Continue with new features
git commit -m "feat: start implementing new validation skill"
git push origin main
```

### 7. Cleanup (Optional)

After release is stable:
```bash
# Delete release branch locally and remotely
git branch -d release/v1.1
git push origin --delete release/v1.1
```

## Version Numbering

We follow [Semantic Versioning](https://semver.org/):

### **PATCH (1.0.0 → 1.0.1)**
- Bug fixes
- Documentation updates
- Internal improvements
- Security patches

### **MINOR (1.0.0 → 1.1.0)**
- New skills added
- New features in existing skills
- New optional parameters
- Backward-compatible enhancements

### **MAJOR (1.0.0 → 2.0.0)**
- Breaking changes to skill interfaces
- Skill name changes
- Removing skills
- Changes to required parameters

### **Release Candidates**
- Format: `v1.1.0-rc1`, `v1.1.0-rc2`, etc.
- Used for testing before final release
- Increment RC number for each testing iteration

## GitLab CI Behavior

Our `.gitlab-ci.yml` automatically handles different scenarios:

### **Release Candidate Tags** (e.g., `v1.1.0-rc1`)
- ✅ Runs `validate_plugin` using Claude Code CLI
- ✅ Runs `build_release_candidate` 
- ❌ Does **not** create GitLab Release
- 📢 Shows installation command for testers

### **Final Release Tags** (e.g., `v1.1.0`)
- ✅ Runs `validate_plugin` using Claude Code CLI
- ✅ Runs `create_official_release` 
- ✅ Creates professional GitLab Release page with download assets
- 📦 Includes installation instructions and links to documentation

### **Regular Commits** (main, release branches, MRs)
- ✅ Runs `validate_plugin` using Claude Code CLI only
- ❌ No releases or announcements

## Changelog Maintenance

Always update `CHANGELOG.md` before tagging:

```markdown
## [Unreleased]
### Added
- New validation skill for security policies

## [1.1.0] - 2026-10-07
### Added
- Timeout parameter for scan skill
- Enhanced error messages in fetch skill

### Fixed
- Scan timeout validation issue
- Windows compatibility problems

### Changed
- Improved cross-platform support

## [1.0.0] - 2026-10-01
### Added
- Initial release with scan, init, and fetch skills
```

## Communication Guidelines

### **For Release Candidates**
```markdown
🧪 **v1.1.0-rc1 Ready for Testing**

**New Features:**
- Enhanced scan skill with timeout
- Better error messages

**Install:** `claude-code install-plugin git+https://repo@v1.1.0-rc1`

**Please test and report issues!** Target stable release: [Date]
```

### **For Stable Releases**
```markdown
🎉 **v1.1.0 Now Available!**

**What's New:** [Brief summary]

**Install:** `claude-code install-plugin git+https://repo@v1.1.0`

**Thanks** to everyone who tested the release candidates!

**Release Page:** [GitLab release URL]
```

## Plugin Validation

All commits, branches, and tags are automatically validated using the **Claude Code CLI** in GitLab CI. This ensures:

- ✅ **Plugin structure** is valid and will work for end users
- ✅ **MCP configuration** can be parsed correctly
- ✅ **Skills are discoverable** and properly formatted
- ✅ **Same validation** that users experience when installing

If Claude Code CLI validation fails, the entire pipeline fails - ensuring only working plugins are released.

## Development Rules

### **Main Branch**
- ✅ Always ready for new development
- ✅ Can receive new features anytime
- ✅ Should remain stable (no broken commits)
- ✅ Must pass Claude Code CLI validation
- ❌ Never directly release from main

### **Release Branches**
- ✅ Only bug fixes and final polish
- ✅ No new features
- ✅ Can receive multiple RC tags
- ✅ Must pass Claude Code CLI validation
- ❌ Don't merge back to main unless critical fixes

### **Tagging Rules**
- ✅ Always use annotated tags (`git tag -a`)
- ✅ Include meaningful commit messages
- ✅ Follow semantic versioning strictly
- ✅ Ensure plugin passes Claude CLI validation before tagging
- ❌ Don't delete tags once pushed (create new ones instead)

## Formatting and Linting

Run `npm run format` to format the hook's TypeScript (`plugins/blackduck/scripts/**/*.mts`) with Biome. Run `npm run format:check` to list files needing formatting without changing them, and `npm run lint` to check for lint findings, including warnings. Run both checks before committing; the pipeline does not run them.

Settings are in `biome.json`. `noNonNullAssertion` is disabled because tests use assertions for expected values and production uses follow earlier checks or indexing. Suppress an individual finding with `// biome-ignore <rule>: <reason>`.

To exclude the one-time reformat from `git blame`, run `git config blame.ignoreRevsFile .git-blame-ignore-revs`.

## Quick Reference Commands

```bash
# Format and check hook TypeScript
npm run format
npm run format:check
npm run lint

# Create release branch
git checkout main && git checkout -b release/v1.1 && git push origin release/v1.1

# Create RC
git tag -a v1.1.0-rc1 -m "RC1: [description]" && git push origin v1.1.0-rc1

# Create final release  
git tag -a v1.1.0 -m "Release v1.1.0: [description]" && git push origin v1.1.0

# Continue development
git checkout main && git commit -m "feat: new feature"
```

## Support and Questions

- **Issues:** [GitLab Issues](../../issues)
- **Discussions:** [GitLab Discussions](../../discussions) 
- **Documentation:** [README.md](./README.md)
- **Workflow Questions:** Tag maintainers in issues with `workflow` label

---

*This workflow ensures high-quality releases while maintaining development velocity. When in doubt, create an issue for discussion before making workflow changes.*