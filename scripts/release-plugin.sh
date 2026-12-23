#!/usr/bin/env bash
# Commits the built plugin on top of origin/release and prints the commit; --push publishes it.
set -euo pipefail
cd "$(dirname "$0")/.."

git fetch -q origin release
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cp -r plugin/.claude-plugin plugin/skills dist LICENSE package.json package-lock.json "$out"
# Claude Code installs the dependencies from these two files when it installs the plugin.
(cd "$out" && npm pkg delete devDependencies scripts files && npm install --package-lock-only --ignore-scripts --no-audit --no-fund >/dev/null)

export GIT_INDEX_FILE="$out/.git-index"
git --work-tree="$out" add -A -- .claude-plugin skills dist LICENSE package.json package-lock.json
tree=$(git write-tree)
if [ "$tree" = "$(git rev-parse 'origin/release^{tree}')" ]; then
  echo 'The release branch already has this build.' >&2
  git rev-parse origin/release
  exit 0
fi
commit=$(git commit-tree "$tree" -p origin/release -m "Release $(git rev-parse --short=12 HEAD)")
if [ "${1:-}" = --push ]; then git push -q origin "$commit:refs/heads/release"; fi
echo "$commit"
