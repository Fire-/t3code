#!/usr/bin/env bash
# Runs `git commit` with the given arguments, and runs it again when Droid-Shield refused it only
# because Droid never picked up the review. Shield's hook waits 10 s for Droid to acknowledge its
# request; when nothing does, nothing was reviewed, and the next attempt normally goes through.
# Any other refusal ends it at once, a Shield finding included, and so does a third miss.
set -uo pipefail

attempts=3
for ((attempt = 1; ; attempt++)); do
  if out=$(git commit "$@" 2>&1); then
    printf '%s\n' "$out"
    exit 0
  else
    status=$?
  fi
  printf '%s\n' "$out" >&2
  if [[ $out != *"Droid-Shield: Droid did not pick up the review"* ]] || ((attempt >= attempts)); then
    exit "$status"
  fi
  echo "Droid-Shield never reviewed this commit; committing again (attempt $((attempt + 1)) of $attempts)." >&2
done
