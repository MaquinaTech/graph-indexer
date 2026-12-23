#!/usr/bin/env bash
# Builds the Claude Code plugin and pushes it to the branch `claude-plugin` of origin, as one commit on top of the last one.
# It is in the folder `integrations/claude-code` of that branch: the plugin directory ties a listing to its folder for good.
# Nothing is pushed when nothing changed, and it stops at uncommitted files, at a version older than the one published and at
# other contents under the same version, which Claude Code would not give to whoever has it installed. The working tree and the
# current branch are not touched.
set -euo pipefail
cd "$(dirname "$0")/../.."
folder=integrations/claude-code
version=$(node -p "require('./package.json').version")
dirty=$(git status --porcelain -- bin src vendor integrations assets/logo.jpg LICENSE package.json)
[ -z "$dirty" ] || { echo "not committed, so not published:"; echo "$dirty"; exit 1; }
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
node integrations/claude-code/build.mjs "$work/tree/$folder"

parent=""
if git ls-remote --exit-code --heads origin claude-plugin >/dev/null; then
  git fetch -q origin claude-plugin
  parent=$(git rev-parse FETCH_HEAD)
fi
export GIT_INDEX_FILE="$work/index"
git --work-tree="$work/tree" add -A --force .
tree=$(git write-tree)
if [ -n "$parent" ] && [ "$(git rev-parse "$parent^{tree}")" = "$tree" ]; then echo "claude-plugin already holds $version"; exit 0; fi
if [ -n "$parent" ]; then
  published=$(git show "$parent:$folder/.claude-plugin/plugin.json" | node -p "JSON.parse(require('fs').readFileSync(0, 'utf8')).version")
  [ "$published" != "$version" ] || { echo "claude-plugin holds another $version: raise the version"; exit 1; }
  newest=$(printf '%s\n' "$published" "$version" | sort -V | tail -1)
  [ "$newest" = "$version" ] || { echo "claude-plugin holds $published, newer than $version: not changed"; exit 0; }
fi
GIT_AUTHOR_NAME=$(git log -1 --format=%an); GIT_AUTHOR_EMAIL=$(git log -1 --format=%ae)
export GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
commit=$(git commit-tree "$tree" ${parent:+-p "$parent"} -m "Claude Code plugin $version")
git push origin "$commit:refs/heads/claude-plugin"
