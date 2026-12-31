#!/usr/bin/env bash
# Regenerates the i18n catalogs from the merged source and commits any changes.
# rebuild-local runs this after the overlay merges: rerere can replay catalog
# resolutions recorded at other points in the merge order, leaving stale keys.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

if [ -n "$(git status --porcelain)" ]; then
  echo "ERROR: the working tree has uncommitted changes; commit or stash them first." >&2
  git status --short >&2
  exit 1
fi

for pkg in apps/*/package.json; do
  if node -e 'const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(p.scripts && p.scripts["i18n:generate"] ? 0 : 1)' "$pkg"; then
    app=$(dirname "$pkg")
    echo "== $app: i18n:generate"
    (cd "$app" && ../../node_modules/.bin/vp run i18n:generate)
  fi
done

changed=$(git status --porcelain --untracked-files=all | cut -c4-)
catalog_re='^apps/[^/]+/src/i18n/translations/[^/]+\.json$'
outside=""
while IFS= read -r path; do
  [ -n "$path" ] || continue
  if ! [[ $path =~ $catalog_re ]]; then
    outside="$outside  $path"$'\n'
  fi
done <<< "$changed"
if [ -n "$outside" ]; then
  echo "ERROR: regeneration changed files outside the i18n catalogs; nothing committed:" >&2
  printf '%s' "$outside" >&2
  git status --short --untracked-files=all >&2
  exit 1
fi

if [ -z "$changed" ]; then
  echo "catalogs already match the source; nothing to commit"
  exit 0
fi

set --
while IFS= read -r path; do
  set -- "$@" "$path"
done <<< "$changed"

./node_modules/.bin/vp fmt "$@"
git add -- "$@"
bash scripts/git-commit-retry.sh -m "chore(i18n): regenerate catalogs after overlay merges"
git show --stat --format=%h HEAD
