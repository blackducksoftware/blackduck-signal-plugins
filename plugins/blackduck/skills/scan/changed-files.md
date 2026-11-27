# Find the changed files (SAST scan)

Run every command in this file from the **workspace path** (the path you pass to `run_polaris_sast_scan`), not the repository root.

Run each command as its own separate Bash call. Do not chain them with `;`, `&&` or `|`, and do not wrap them in `{ }` groups or subshells. Combine the results yourself.

```bash
git diff HEAD --name-only --relative -z --diff-filter=d --ignore-submodules
```

```bash
git ls-files -z --others --exclude-standard
```

Combine both outputs into one list, without duplicates. Each output is a NUL-separated list of plain paths.

- **Repository with no commits yet:** `git diff HEAD` fails. Use this in its place, and still run the `git ls-files` command:

  ```bash
  git diff --cached --name-only --relative -z --diff-filter=d --ignore-submodules
  ```

## Comparing against a git reference branch (only when asked)

"Branch" in this section always means a **git** branch or ref in the user's local repository, used only with `git diff`.

Do this **only when the user asks** to compare against a git reference branch or ref, for example "scan everything that differs from `main` branch" or "compare against `origin/develop`". A plain `/scan` never does this, and never offer it on your own.

- The user must name the git ref. Never guess or default one. If they ask for a comparison without naming a ref, ask which one.
- Also run, as its own separate Bash call from the workspace path, with the ref the user named:

  ```bash
  git diff <ref>...HEAD --name-only --relative -z --diff-filter=d --ignore-submodules
  ```

  Combine its output with the lists above, without duplicates. It adds the files changed on the current git branch since it diverged from the ref, including committed changes.
- If the command fails (for example, the ref does not exist), report git's error and ask the user for a valid ref. Do not substitute another one.
