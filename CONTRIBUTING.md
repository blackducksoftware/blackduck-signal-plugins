# Contributing to Black Duck Claude Code Plugin

This document describes our development workflow for contributing to the Black Duck Claude Code Plugin.

## Development Workflow Overview

Day-to-day work happens on `main`, the GitLab default branch. Releases live on `stable`. Users install from
`stable`, which is the only branch mirrored to GitHub (GitLab also mirrors every tag; see
[Release infrastructure](#release-infrastructure)).

| Branch | Purpose |
|---|---|
| `main` | Day-to-day work. GitLab default branch; merge requests land here. `plugin.json` has no `version`. |
| `release-X.Y.Z` | One per release, cut from `main` (a hotfix is cut from the previous tag). Only Maintainers can push to it (the `release-*` protection). |
| `stable` | The latest release. Only CI pushes to it, and it only moves forward (never force-pushed). |
| other branches | Feature and work-in-progress branches; merge into `main`. |

## Workflow Diagram

```
main (day-to-day work, GitLab default)
 └── release-1.2.0 (cut from main; test with Artifactory 1.2.0-build.N)
      └── finish_release button: "Release 1.2.0" commit (version + changelog) → tag v1.2.0
                                                                              │ same pipeline: promote_to_stable
stable (releases only) ◄───────────────────────────────────────────────────────┘ → mirrored to GitHub

Hotfix: release-1.2.1 is cut from tag v1.2.0, not from main.
```

## Testing

### Unit tests

```bash
npm test
```

Runs the hook and script tests in `test/blackduck/` and the release tool tests in `test/release/`.

### Install smoke test

```bash
npm run smoke:install -- ./                                                   # this checkout
npm run smoke:install -- 'git@gitlab.tools.duckutil.net:sig-desktop/claude-code-plugin.git#stable' 1.2.0   # stable, expecting 1.2.0
```

Installs the plugin the way a user does (`claude plugin marketplace add <source>`, then
`claude plugin install blackduck@blackduck`) into a throwaway Claude Code config (`CLAUDE_CONFIG_DIR` in a temp
folder, removed afterwards), and checks with `claude plugin list --json` that `blackduck@blackduck` is installed,
enabled and, when a version is given, at that version. `main` has no `version`, so give none for a checkout of
`main`. It needs the `claude` CLI but no Claude login; your own Claude Code config is not touched. The source is
anything `claude plugin marketplace add` takes: a folder, `owner/repo` on GitHub, or a git URL with `#ref`. Like
`release:finish`, it runs on macOS and Linux (on Windows, use WSL): it starts `claude` directly, which on Windows
finds only a native `claude.exe`, not the `claude.cmd` that an npm install adds.
The CI job `smoke_install` runs it on this checkout for merge requests, `main`, release branches and tags; on a
release commit or tag it also checks the version.

### Skill evals

```bash
npm run eval
```

Runs the `claude plugin eval` suite in `evals/blackduck/`. The suite lives outside the plugin folder so that users
never install it, but `claude plugin eval` reads cases only from inside the plugin root. So `tools/eval/run.mts`
copies `plugins/blackduck/` to a temporary folder with the suite as its `evals/`, runs the evals there, copies the
results back and removes the copy. Each case starts a headless Claude
session with the plugin loaded, gives it a request the way a user would phrase it (for example "Run a
security scan on the changes I have made in this repo"), and grades what happened:

- **Tool calls:** the skills call the plugin's own `black-duck` MCP server tools, in the right order and
  with the right arguments (for example, `list_issues` with the scan's branch ID and exactly the
  expected filter, never with `applicationId`, and a branch lookup that never puts a `+` in its filter).
- **Results:** an LLM judge checks the issue tables against `references/results-table.md`.

The session loads only the plugin's servers, so an eval cannot show that no other Polaris MCP server is
used. `npm test` checks that instead (`test/blackduck/polaris-server.test.mts`): no skill or reference names
another Polaris server or its tools, and `.mcp.json` configures only `black-duck`.

The MCP server is not started. Its tools are answered by mocks in `evals/blackduck/mocks/black-duck/`, built from
the shapes of real Polaris responses with made-up data, so the suite needs no credentials, network or
MCP build. A case can override a mock in its own `mocks/black-duck/` folder
(`scan-links-workspace` does, to start from an unlinked workspace).

What the script passes to `claude plugin eval`, and why:

- `--model claude-sonnet-5-5 --judge-model claude-haiku-5-5`: pinned, so scores do not depend on the
  operator's default model and can be compared between runs and between people. Pass `-- --model <id>`
  to try another model.
- `--scaffold`: the scan cases create a git repository with changed files (`scaffold.sh`).
- `--allow-tools "Read(...)"`: lets the session read the plugin's own files (`references/`,
  `skills/scan/changed-files.md`) in the temporary copy. Without it the skills cannot read their instructions.
- `--allow-tools "Bash(git diff *)" "Bash(git ls-files *)"`: the read-only git commands the scan skill
  uses to find changed files.
- `--ablation none`: no second run without the plugin, which would only show that the skills are needed.

Each run uses model credits on your account: the default 3 runs of each case cost a few dollars. Add
options after `--`, for example `npm run eval -- --case scan-my-changes --runs 1` or
`npm run eval -- --max-cost-usd 5`. Results and an HTML report are copied to `evals/blackduck/results/` (ignored by
git), one folder per run. The suite needs a machine with Claude Code's sandbox
support (macOS, Linux with bubblewrap and socat, or WSL2 on Windows).

The evals are not run by CI, and nothing under `evals/` is part of the plugin, the Artifactory zip or a release.

## Complete Release Process

Every release, including a hotfix, is a new `release-X.Y.Z` branch and a new `vX.Y.Z` tag, and **must bump
`version`**: Claude Code only delivers an update when the `version` in `plugin.json` changes. Release
candidate tags are not used.

### Prerequisites

Creating the branch and running `finish_release` need nothing installed: the release jobs run on the GitLab
runner. Only the local fallback, `npm run release:finish`, runs on your machine. It is supported on macOS and Linux
(on Windows, use WSL) and needs Maintainer access, permission to create tags (see
[Creating a tag by hand](#creating-a-tag-by-hand)) and the GitLab CLI, logged in to our server:

```bash
brew install glab                                # macOS; Linux: your package manager
glab auth login --hostname gitlab.tools.duckutil.net
```

Other systems: see https://gitlab.com/gitlab-org/cli#installation. It refuses to run without `glab`.

### 1. Start the release

Create the branch in GitLab (Code, Branches, New branch), or with `git push`:

| Release | Branch | Create from |
|---|---|---|
| Minor or major, `X.Y.0` | `release-X.Y.0` | `main` |
| Patch (hotfix), `X.Y.Z` with Z above 0 | `release-X.Y.Z` | the tag of the release it patches, `vX.Y.(Z-1)`, or its branch `release-X.Y.(Z-1)` (the same commit). Only 0.3.0 and later are patched |

Only Maintainers can create or push release branches (the `release-*` protection; see
[Release infrastructure](#release-infrastructure)), so fixes reach a release branch through a Maintainer.

Nothing checks where the branch starts when it is created; finishing does, before it changes anything. It reads the
release tags from `origin`, not your clone, and refuses:

- a patch release that does not contain `vX.Y.(Z-1)` (one cut from `main` would ship unreleased work), whose
  `vX.Y.(Z-1)` does not exist, or that contains a later release (one cut from `stable` after a newer release would
  ship that release under the older number);
- a minor or major release that is not above the highest release, or that contains any release (cut from a
  release tag or branch instead of `main`). Release commits exist only on release branches and `stable`, never on
  `main`.

If the branch started from the wrong place, delete it and create it again. A branch named anything other than
`release-X.Y.Z` gets no `finish_release` button. The hyphen matters: the shared CI templates run their scans,
versioning, SBOM and release dashboard jobs only on branches matching `release-…` (releases before 0.3.0 used
`release/X.Y.Z`, which they skip).

Releases before 0.3.0 (`v0.1.0`, `v0.1.1`, `v0.2.0`) are not patched: a fix goes into a new release from `main`.

### 2. Stabilize and test

- Commit only fixes and final polish on the release branch. No new features.
- Fix on `main` first, then cherry-pick to the release branch (for a hotfix, cherry-pick the fix onto the
  branch cut from the tag).
- CI runs `validate_plugin`, `type_check`, `test_suite` and `smoke_install` and the shared full scans
  (`polaris_sast_full_scan`, `polaris_sca_full_scan`, `blackduck_sca_service_scan`) on the branch, and publishes
  Artifactory builds `X.Y.Z-build.N`. Test with those. **These jobs must pass before you finish the release** (the
  full list is in step 3).
- Write `CHANGELOG.md` entries under `## [Unreleased]` on `main` as you go. For a hotfix, write the entry on the
  hotfix release branch, under `## [Unreleased]`, before `release:finish`.

### 3. Finish the release

In GitLab, open the newest pipeline of `release-X.Y.Z` (CI/CD, Pipelines) and run the manual **`finish_release`**
job. It is enabled once `validate_plugin`, `type_check`, `test_suite`, `smoke_install`, `publish_to_artifactory` and
the shared full scans `polaris_sast_full_scan`, `polaris_sca_full_scan` and `blackduck_sca_service_scan` have passed
(`release:finish` checks the same list). A scan passes when it ran, whatever it found: the shared templates do not
fail a scan on findings. The scans take several minutes, and if Polaris or Black Duck is down the button stays locked
until a retried scan passes. Only the deployers of the protected `stable` environment can run it. GitLab asks you to confirm
before it starts. Like the MCP's
`publish_to_npm`, one click does the rest: when it succeeds, `smoke_install_release`, `promote_to_stable`,
`mirror_to_github` and `changelog_to_main` follow in the same pipeline (steps 4 and 5).

If the button is disabled ("older than the latest deployment"), another release deployed to `stable` after this
pipeline started: GitLab's "Prevent outdated deployment jobs" setting blocks older pipelines' deployment jobs. Run a
new pipeline for the branch (Build, Pipelines, Run pipeline, `release-X.Y.Z`) and use its button.

The job runs `tools/release/finish.mts`, the script behind `npm run release:finish`, as the release bot, the `release` project access token (see
[Release infrastructure](#release-infrastructure)). Running `npm run release:finish` locally on the release branch
does the same and stays available as the fallback; its tag starts a tag pipeline that promotes it instead.

Either way, finishing:
1. sets `version` in `plugins/blackduck/.claude-plugin/plugin.json`;
2. moves `[Unreleased]` in `CHANGELOG.md` into `[X.Y.Z] - <today>`;
3. commits `Release X.Y.Z` and pushes;
4. creates and pushes the annotated tag `vX.Y.Z`.

Its pushes never carry other tags, whatever `push.followTags` says: every tag reaches GitHub. It also refuses an
`origin` that fetches from or pushes to anywhere other than the GitLab project (a `url.<base>.insteadOf`,
`pushInsteadOf` or `pushurl` rule), so it cannot check one place and push to another.

`release:finish` takes no arguments (`--help` and anything else print the usage and stop). Re-running it after a
partial failure continues where it stopped; in GitLab, retry the failed `finish_release` job. Before it writes anything it refuses to run if you are not on a release
branch, tracked files have uncommitted changes, the branch differs from `origin` (run `git pull --rebase`, or push
your commits), a local tag differs from `origin`'s, or the tag already exists elsewhere. It also refuses unless the
latest pipeline for the commit being released (the branch head before the `Release X.Y.Z` commit; on a resumed
run, the release commit's parent) **passed the required jobs**: `validate_plugin`, `type_check`, `test_suite`,
`smoke_install` and `publish_to_artifactory`, each `success`. The jobs are judged, not the pipeline's status, so a
pipeline waiting on its `finish_release` button, or one whose `finish_release` job failed, does not stop it. The
release commit's own pipeline starts when it is pushed and is not waited for; it only validates, and has no
`finish_release` button.

In GitLab the job does not ask about pipelines: it `needs` the checks, which have passed by then. Instead it refuses
unless the commit it releases is the one its pipeline ran for. If the branch has moved on since, run
`finish_release` in the branch's newest pipeline. It pushes the tag with `ci.skip`, so the tag starts no pipeline of
its own; that pipeline would promote the release a second time.

If the commit fails (a hook or commit signing), `plugin.json` and `CHANGELOG.md` are restored and
nothing is pushed. If a run stopped after pushing the release commit and commits were then pushed on top of it,
finishing refuses: those commits are not part of the release. Remove them from the branch (they belong in the next
patch release) and run it again.

### 4. Automatic promotion

After `finish_release`, `smoke_install_release` installs the tagged release commit the way a user does and checks
it reports `X.Y.Z`. Then `promote_to_stable` runs in the same pipeline (after a local `release:finish`, the tag's
pipeline runs `smoke_install` and `promote_tag_to_stable`, the same jobs). It moves `stable` to the release without
force-pushing:
a fast-forward when `stable` is an ancestor of the tag (for example, a hotfix cut from the tag `stable` already
sits on), otherwise a merge commit with the release's exact contents. After a normal release `stable` is a merge
commit, so the next hotfix usually gets a merge commit too. A patch to an older release (for example `1.1.5` while
`stable` is `1.2.0`) leaves `stable` alone.
Then `mirror_to_github` sends `stable` to GitHub. GitLab runs the push mirror on a push but ignores pushes within
a few minutes of its last run, and the release commit's and tag's pushes start that run, so `stable`'s own push would
not reach GitHub until something else was pushed. The job asks GitLab to run the mirror until it does and waits for the
run, which can take about five minutes; it fails if the mirror reports an error or nothing ran within 10 minutes (then
use Update now under Settings, Repository, Mirroring repositories, or retry the job). Once it passes, GitHub users get
the release on `/plugin marketplace update blackduck`.

`main` has no `version`, so the version on `stable` says which release it is.

### 5. After a release

Finishing changes only the release branch, so `main`'s changelog still lists the released entries under
`[Unreleased]`. After `promote_to_stable`, the `changelog_to_main` job (`changelog_tag_to_main` after a local
`release:finish`) opens a merge request to `main` from the branch `changelog/X.Y.Z`, as `svc-cloudops-dev`, the
account of the `sig-desktop` group's `GITLAB_TOKEN` (see [Release infrastructure](#release-infrastructure)), so its
pipeline runs as that account and can read the CI templates `.gitlab-ci.yml` includes. It:

1. inserts the release's `## [X.Y.Z] - <date>` section, from the release commit's `CHANGELOG.md`, below
   `## [Unreleased]` (in version order, so a patch of an older release goes below newer releases);
2. removes from `main`'s `[Unreleased]` the entries that section lists, word for word;
3. changes nothing but `CHANGELOG.md`, so the `version` line of `plugin.json` never reaches `main`.

**Review and merge it.** An entry reworded on the release branch does not match, so it stays under `[Unreleased]`:
remove it in the merge request. Entries merged to `main` after the release branch was cut stay, as they should.
Running the job again replaces the branch from the newest `main` and keeps the open merge request; it does nothing
once `main` has the section.

The job may fail without failing the release (the release is out by then). Then make the same change by hand, in a
merge request to `main`. Never merge the release branch itself, or `stable`, into `main`.

### Manual fallback

If neither `finish_release` nor `release:finish` can be used, do the same steps by hand (Maintainer access
required, and permission to create tags: see [Creating a tag by hand](#creating-a-tag-by-hand)):

1. `git fetch origin && git checkout -b release-X.Y.Z origin/main && git push -u origin release-X.Y.Z`
   (hotfix: branch from the previous tag `vX.Y.(Z-1)` instead). Wait for the branch pipeline to pass.
2. Set `"version": "X.Y.Z"` in `plugins/blackduck/.claude-plugin/plugin.json`, move `[Unreleased]` into
   `[X.Y.Z] - <today>` in `CHANGELOG.md`, commit `Release X.Y.Z` and push.
3. `git tag -a vX.Y.Z -m "Release X.Y.Z" && git push origin vX.Y.Z`.

## Release infrastructure

One-time GitLab and GitHub configuration the release process relies on. Changing any of it needs Maintainer
(GitLab) or admin (GitHub) access.

| Setting | Where | Value | Why |
|---|---|---|---|
| Default branch | GitLab, Settings, Repository, Branch defaults | `main` | MRs and the default-branch CI jobs |
| `stable` protection | GitLab, Settings, Repository, Protected branches | push: the `release` token's bot user only (no role, no deploy key); merge: No one; force push: off | Only CI moves `stable` |
| `release-*` protection | same | Allowed to merge and Allowed to push and merge: **Maintainers**; force push: off | Developers cannot push to or create release branches, so a release contains only what Maintainers put there; and whoever started a release pipeline is a `stable` deployer, so its later jobs run. Releases before 0.3.0 used `release/X.Y.Z` branches and a `release/*` rule; those branches and rules can be deleted, as a release is its protected tag and `stable` |
| `ARTIFACTORY_AUTH_TOKEN` | GitLab, Settings, CI/CD, Variables | environment scope `*`; Protected or not both work, since `main` and `release-*` are protected branches | `publish_to_artifactory` uploads `X.Y.Z-build.N` and `-dev.N` builds with it |
| Tag protection | GitLab, Settings, Repository, Protected tags | `v*` and `*`, allowed to create: the `release` token's bot user only (No one else) | Every tag reaches GitHub (see below), and a final tag moves `stable`, so no tag is created by accident. See [Creating a tag by hand](#creating-a-tag-by-hand) |
| Protected environment `stable` | GitLab, Operate, Environments, Protected environments | deploy: the release owners (Maintainers); tier production | `finish_release` and the promotion jobs run in it. Only its deployers can start them, and only jobs in it get its variables. This and the `release-*` protection guard the release |
| Project access token `release` | GitLab, Settings, Access tokens | role Maintainer, scopes `api` and `write_repository`, expires 2027-12-10 | Its bot user (`project_11192_bot_...`) is the identity the release jobs commit, push, create the protected tag and move `stable` with. Its pushes start pipelines, unlike the job token's. It reaches this project only |
| `RELEASE_GITLAB_TOKEN` | GitLab, Settings, CI/CD, Variables | the token above; Masked and hidden, Protected, environment scope `stable` | Read by the release jobs and no other job: only jobs on protected refs (`release-*`, `main`, release tags) in the `stable` environment get it |
| `GITLAB_TOKEN` (group) | `sig-desktop` group, Settings, CI/CD, Variables; owned by CloudOps | the `svc-cloudops-dev` Service Account (Developer here) | `changelog_to_main` pushes `changelog/X.Y.Z` and opens the merge request with it. The release bot cannot read the private CI templates this project includes (`altair/altair-build-common`, `clops/gitlab-ci-pop-analysis`, `releng/common-gitlab-ci`), so pipelines it starts fail; `svc-cloudops-dev` can. The bot's own pushes (the release commit, `stable`) carry `ci.skip` for that reason. Without `GITLAB_TOKEN`, the job falls back to the release bot, and the merge request's pipeline then needs **Run pipeline** by hand |
| Push mirror | GitLab, Settings, Repository, Mirroring repositories | GitHub `blackducksoftware/blackduck-signal-plugins`, branch regex `^stable$` | Only releases reach GitHub |
| GitHub default branch | GitHub, Settings, General | `stable` | `/plugin marketplace add` without a ref gets releases |

GitHub gets `stable` and **every tag**: the branch regex filters branches only, and a GitLab push mirror always
mirrors all tags. All tags are protected (`v*` and `*`) so that only the release bot can create them: a tag pushed
by mistake would be public on GitHub too, with the commits it points at.

### Creating a tag by hand

Only the release bot creates tags, through `finish_release`. If a release has to be finished another way (`npm run
release:finish` locally, or the [manual fallback](#manual-fallback)), a Maintainer adds themselves first:

1. In GitLab, Settings, Repository, Protected tags, edit `v*` and `*` and add yourself under "Allowed to create",
   next to `release`.
2. Finish the release. Push only the release tag `vX.Y.Z`.
3. Remove yourself again from both, so `release` is the only one left.

### Rotating the release token

Before it expires (2027-12-10), or if it may have leaked:

1. In Settings, Access tokens, rotate the `release` token (or create a new one with the same role, scopes and
   name). Rotating keeps the same bot user, so `stable`'s push list stays valid; a new token gets a new bot user,
   which must replace the old one there.
2. Replace the value of `RELEASE_GITLAB_TOKEN` with it.
3. Revoke the old token if it was not rotated.

A release run while the token is expired or revoked fails at its first push or API call and changes nothing on
`stable`; rotate the token and retry the job.

### If `promote_to_stable` fails

The job checks everything before it pushes, so a failure leaves `stable` where it was. Fix the cause, then retry
the job; re-running after a success is a no-op.

| Log message | Cause | Fix |
|---|---|---|
| `RELEASE_GITLAB_TOKEN unavailable: needs the protected stable environment` | The job did not get the variable | The variable must have environment scope `stable`, the job must have `environment: stable`, and it must run on a protected ref (a `release-*` branch or a release tag) |
| `Authentication failed` or `HTTP Basic: Access denied` | The token expired or was revoked | Rotate it (see above) |
| push rejected, `not allowed to push` | The `release` bot user is not in `stable`'s Allowed to push and merge | Add it (see the table above) |
| push rejected, `non-fast-forward` | `stable` moved during the job | Retry the job |
| `is not the head of release-X.Y.Z` | A commit landed on the release branch after the tag | Release the extra commit as the next patch release; the tagged release is unchanged |
| `Cannot fetch release-X.Y.Z` | The tag has no matching `release-X.Y.Z` branch | Tag only release branches named for their version |
| `plugin.json at vX.Y.Z has version ..., expected X.Y.Z` | The release commit didn't set the version | Cut a new patch release with the version set; never move a published tag |
| `promote: skipped` | The tag is not newer than `stable` (older line, or already promoted) | Nothing to do |

If CI can't be used, a Maintainer can run the same promotion locally after temporarily allowing themselves to
push to `stable`: `node tools/release/promote.mts vX.Y.Z` from a checkout of `main`. Restore the protection
afterwards.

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
Not used. Test release branches with their Artifactory `X.Y.Z-build.N` builds.

## GitLab CI Behavior

Our `.gitlab-ci.yml` handles these cases:

- **Pipelines run only** for merge requests, the default branch (`main`), `release-*` branches and tags.
  `validate_plugin` (Claude Code CLI), `type_check` and `test_suite` run on all of them. On a final tag
  `validate_plugin` also checks that the `version` in `plugin.json` matches the tag.
- **`release-X.Y.Z` branches:** `publish_to_artifactory` publishes `X.Y.Z-build.N` for testing. The shared templates
  also run their full scans (Polaris SAST and SCA, Black Duck SCA, the signal and AI code scan triggers), the
  `version` job, `sbom_generation` and the release dashboard update. `version` gives `X.Y.Z`
  (`node tools/release/build-version.mts --scan`), which the scans and the SBOM record as the release's version.
- **Black Duck and SBOM versions:** the `version` job writes `version.txt` and passes the same value as
  `BD_SCA_VERSION_NAME`, which Black Duck uses as the version name as is (no project prefix). On `main` it is
  `main-<count>-<short hash>`, with no release number, because `sbom_generation` takes every Black Duck version whose
  name contains the release number. SBOMs are generated only on release branches (our `.gitlab-ci.yml` overrides
  `sbom_generation`'s rules).
- **Default branch (`main`):** `publish_to_artifactory` publishes `<next minor>-dev.N`, for example `1.3.0-dev.N` after
  v1.2.0 (or `0.1.0-dev.N` before the first release), so it sorts above the last release. The shared full scans run
  too, with version `main-<count>-<short hash>`, but no SBOM.
- **Merge requests, `main`, release branches and tags:** `smoke_install` installs the plugin from the checkout into a
  throwaway Claude Code config and checks it is installed and enabled, and on a release commit or tag that it
  reports its version (`npm run smoke:install -- ./ [X.Y.Z]`; no Claude login needed).
- **`release-X.Y.Z` branches, until released:** the manual `finish_release` job (environment `stable`) finishes the
  release and tags it, `smoke_install_release` installs the tag, then `promote_to_stable` moves `stable`
  (fast-forward or merge commit, never a force-push)
  and checks that `stable` matches the tag; it skips older patch releases. Then `mirror_to_github` makes sure the
  GitHub mirror sends it, and `changelog_to_main` opens the changelog merge request to `main`. The release commit's own pipeline has none of these jobs.
- **Final tags (`vX.Y.Z`):** only after a local `release:finish` (the `finish_release` job's tag starts no pipeline):
  `smoke_install`, `promote_tag_to_stable`, `mirror_tag_to_github` and `changelog_tag_to_main`, the same jobs.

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

When announcing a release, say what changed and how to get it:

```markdown
**v1.1.0 is available.**

**What's new:** [Brief summary; link to CHANGELOG.md]

**Update:** run `/plugin marketplace update blackduck` in Claude Code.
```

## Plugin Validation

All commits, branches, and tags are automatically validated using the **Claude Code CLI** in GitLab CI. This ensures:

- ✅ **Plugin structure** is valid and will work for end users
- ✅ **MCP configuration** can be parsed correctly
- ✅ **Skills are discoverable** and properly formatted
- ✅ **Same validation** that users experience when installing

If Claude Code CLI validation fails, the entire pipeline fails - ensuring only working plugins are released.

## Development Rules

### **`main`**
- Day-to-day work; MRs land here (GitLab default branch)
- Must pass Claude Code CLI validation
- Has no `version` in `plugin.json`; only the release commit adds it
- Fixes for a release go here first, then are cherry-picked to the release branch

### **Release Branches**
- One `release-X.Y.Z` per release, cut from `main` (hotfix: from the previous tag)
- Only bug fixes and final polish; no new features
- Only Maintainers push to release branches (`release-*` protection); a released branch is never reused
- Never merge a release branch or `stable` into `main`

### **`stable`**
- Releases only; only CI pushes, never merge requests or force-pushes
- Never commit to it directly

### **Tagging Rules**
- Final tags only: `vX.Y.Z`, annotated; the `finish_release` job creates them (or `npm run release:finish`)
- Never push any other tag: every tag is mirrored to GitHub
- Every release bumps `version`
- Don't delete tags once pushed (create a new release instead)

## Formatting and Linting

Run `npm run format` to format the TypeScript in `plugins/blackduck/scripts`, `test/` and `tools/` with Biome. Run `npm run format:check` to list files needing formatting without changing them, and `npm run lint` to check for lint findings, including warnings. Run both checks before committing; the pipeline does not run them.

Settings are in `biome.json`. `noNonNullAssertion` is disabled because tests use assertions for expected values and production uses follow earlier checks or indexing.

## Quick Reference Commands

```bash
# Format and check hook TypeScript
npm run format
npm run format:check
npm run lint

# Release: create release-1.2.0 from main (a hotfix release-1.2.1 from tag v1.2.0) in GitLab,
# then run finish_release in its pipeline. Local fallback (Maintainers, glab logged in), on the release branch:
npm run release:finish
```

## Support and Questions

- **Issues:** [Issues](../../issues)
- **Discussions:** [GitLab Discussions](../../discussions) 
- **Documentation:** [README.md](./README.md)
- **Workflow Questions:** Tag maintainers in issues with `workflow` label

---

*This workflow ensures high-quality releases while maintaining development velocity. When in doubt, create an issue for discussion before making workflow changes.*