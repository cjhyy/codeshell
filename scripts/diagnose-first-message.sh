#!/usr/bin/env bash
# Diagnostic branch only: start the app and send its first message until one gets no reply.
set -uo pipefail
mkdir -p /tmp/first-message
failed=0
for round in $(seq 1 "${ROUNDS:-90}"); do
  out=/tmp/first-message/round-$round
  # Every third round competes for the processor, as a busy machine would.
  busy=()
  if [ $((round % 3)) -eq 0 ]; then
    for _ in 1 2 3 4; do timeout 60 sh -c 'while :; do :; done' & busy+=($!); done
  fi
  start=$(date +%s)
  DIAGNOSE_FIRST=$out timeout 150 node packages/desktop/scripts/smoke-panels.mjs > "$out.log" 2>&1
  code=$?
  for pid in "${busy[@]}"; do kill "$pid" 2>/dev/null; done
  echo "round $round exit $code $(( $(date +%s) - start ))s busy=${#busy[@]}"
  if [ "$code" -eq 0 ]; then rm -f "$out".*; else failed=$((failed + 1)); tail -c 60000 "$out.log"; fi
  pkill -f codeshell-smoke- 2>/dev/null
  rm -rf /tmp/codeshell-smoke-*
  [ "$failed" -ge 3 ] && break
done
echo "failed rounds: $failed"
exit 0
