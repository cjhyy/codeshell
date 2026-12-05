#!/usr/bin/env bash
# Invoke from the release checkout, including when recovery tooling lives in its parent.
set -euo pipefail
test -s bun.lock || { echo 'Missing root bun.lock' >&2; exit 1; }

git ls-files -z -- ':(glob)**/bun.lock' ':(glob)**/package-lock.json' | (
  result=0
  count=0
  while IFS= read -r -d '' lockfile; do
    count=$((count + 1))
    echo "Auditing $lockfile"
    if [[ ! -s "$lockfile" ]]; then
      echo "Missing tracked lockfile: $lockfile" >&2
      result=1
      continue
    fi
    directory=$(dirname -- "$lockfile")
    case "$lockfile" in
      bun.lock|*/bun.lock)
        (cd -- "$directory" && bun audit --audit-level=high) || result=1 ;;
      package-lock.json|*/package-lock.json)
        (cd -- "$directory" && npm audit --package-lock-only --include=dev --audit-level=high --ignore-scripts) || result=1 ;;
    esac
  done
  (( count > 0 )) || { echo 'No tracked dependency lockfiles' >&2; exit 1; }
  exit "$result"
)
