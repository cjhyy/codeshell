#!/bin/zsh -f
# run-trial.sh WORKTREE CONNECTION SCENARIOS REPEAT NEW_JSONL
set -eu
set -o pipefail
umask 077
if (( $# != 5 )); then
  print -u2 'Usage: run-trial.sh WORKTREE CONNECTION SCENARIOS REPEAT NEW_JSONL'
  exit 2
fi
here=${0:A:h}
pet=${1:A}/packages/pet
connection=$2
scenarios=$3
repeat=$4
out=${5:a}
settings=$HOME/.code-shell/settings.json
if [[ ! -d "$pet" || -z "$connection" || -z "$scenarios" || "$repeat" != <1-> ]]; then
  print -u2 'Expected a built worktree, connection id, scenario list and positive repeat count.'
  exit 2
fi
if [[ -e "$out" || -L "$out" ]]; then
  print -u2 'Choose a new output file for each trial.'
  exit 2
fi
scratch=$(mktemp -d "${TMPDIR:-/tmp}/mimi-trial.XXXXXXXX")
runner=''
cleanup() {
  if [[ -n "$runner" ]]; then rm -rf -- "$runner"; fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
runner=$(mktemp -d "$pet/.mimi-trial.XXXXXXXX")
mkdir -p "$scratch/home" "$scratch/tmp"
cp "$here/mimi-trial.ts" "$runner/trial.ts"
cd "$scratch"
# Only the selected connection goes through the anonymous pipe. The isolated
# Engine gets neither a settings file nor inherited provider keys.
python3 -I - "$settings" "$connection" <<'PY' | env -i PATH="$PATH" HOME="$scratch/home" TMPDIR="$scratch/tmp" CODE_SHELL_HOME="$scratch/home/.code-shell" bun run --no-install --no-env-file "$runner/trial.ts" "$connection" "$scenarios" "$repeat" "$out"
import json, sys

try:
    with open(sys.argv[1], encoding="utf-8") as f:
        settings = json.load(f)
    conn = next(c for c in settings["modelConnections"] if c["id"] == sys.argv[2])
    cred = next(c for c in settings["credentials"] if c["id"] == conn["credentialId"])
    if conn["catalogId"] != "openrouter" or cred["catalogId"] != "openrouter" or conn.get("tag", "text") != "text":
        raise ValueError
    if not all(isinstance(v, str) and v.strip() for v in (conn["model"], cred["apiKey"])):
        raise ValueError
    value = conn.get("paramValues", {}).get("reasoning")
    reasoning = None
    if isinstance(value, bool):
        reasoning = {"mode": "on" if value else "off"}
    elif isinstance(value, str):
        reasoning = {"mode": "effort", "effort": value}
    elif isinstance(value, int):
        reasoning = {"mode": "budget", "budgetTokens": value}
    json.dump(dict(model=conn["model"], reasoning=reasoning,
                   apiKey=cred["apiKey"]), sys.stdout)
except (OSError, KeyError, ValueError, TypeError, StopIteration):
    sys.exit("Cannot read the selected OpenRouter connection and API key from user settings.")
PY
python3 -I "$here/summarize.py" --model "$connection" --scenarios "$scenarios" --repeat "$repeat" "$out"
