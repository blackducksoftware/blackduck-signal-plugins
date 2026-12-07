#!/usr/bin/env bash
# A git repository with one committed file that is then modified, and one new untracked file,
# so the SAST scan has exactly these two changed files to scan.
set -euo pipefail
git init -q
mkdir -p src/db
printf 'export const orders = [];\n' > src/db/orders.js
git add .
git -c user.email=eval@example.invalid -c user.name=eval commit -qm "initial"
printf 'export const orders = [];\nexport function find(id) { return id; }\n' > src/db/orders.js
printf 'export const feature = true;\n' > src/new-feature.js
