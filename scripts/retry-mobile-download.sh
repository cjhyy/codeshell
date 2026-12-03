#!/usr/bin/env bash
# CocoaPods and Gradle also download native build dependencies outside npm.
set -uo pipefail
log=$(mktemp)
trap 'rm -f "$log"' EXIT
for attempt in 1 2 3; do
  "$@" 2>&1 | tee "$log"
  result=${PIPESTATUS[0]}
  if [[ "$result" == 0 ]]; then exit 0; fi
  if [[ "$attempt" == 3 ]] || ! grep -Eiq 'curl: \((6|7|18|28|35|52|55|56|92)\)|connection (reset|timed out)|read timed out|temporary failure in name resolution|HTTP[^[:alnum:]]*(429|502|503|504)|Could not (GET|HEAD) .https?://|could not resolve plugin artifact .org\.gradle\.toolchains\.foojay' "$log"; then
    exit "$result"
  fi
  echo "Retrying native dependency download (attempt $((attempt + 1)) of 3)" >&2
  sleep "$((attempt * 2))"
done
