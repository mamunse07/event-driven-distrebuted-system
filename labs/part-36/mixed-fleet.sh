#!/usr/bin/env bash
# Part 36.6 lab — prepares the OLD code (a git ref, default: the Part 35 commit given as $1) in a worktree that
# resolves its OWN @shopflow packages, then runs mixed-fleet.js. Needs the git history (a clone, not the archive).
set -euo pipefail
REF=${1:?git ref of the old release, e.g. the Part 35 commit}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
WT=$(mktemp -d)/old
trap 'git -C "$ROOT" worktree remove --force "$WT" >/dev/null 2>&1 || true' EXIT
git -C "$ROOT" worktree add -q --detach "$WT" "$REF"
mkdir -p "$WT/node_modules/@shopflow"
for e in "$ROOT"/node_modules/* "$ROOT"/node_modules/.bin; do
  n=$(basename "$e"); [ "$n" = "@shopflow" ] && continue; ln -s "$e" "$WT/node_modules/$n"
done
for l in "$ROOT"/node_modules/@shopflow/*; do ln -s "$(readlink "$l")" "$WT/node_modules/@shopflow/$(basename "$l")"; done
for d in "$ROOT"/packages/*/ "$ROOT"/services/*/; do
  rel=${d#"$ROOT"/}; [ -d "$d/node_modules" ] && [ -d "$WT/$rel" ] && ln -s "$d/node_modules" "$WT/$rel/node_modules"
done
node "$ROOT/labs/part-36/mixed-fleet.js" "$WT"
