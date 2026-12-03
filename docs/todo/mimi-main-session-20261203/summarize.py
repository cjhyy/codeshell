"""Inspect local Mimi trial rows, or check one explicitly requested sample matrix."""
import argparse
import json
import math
import statistics
import sys
from collections import defaultdict
from pathlib import Path

STEERS = {"steer", "steer-other", "steer-other-work", "steer-two"}
SCENARIOS = STEERS | {"download", "continue", "research", "fresh", "chat", "vague", "desktop",
                      "multi", "compound"}


def check_sample(row):
    sc = row["scenario"]
    delegations, replies = row["delegations"], row["replies"]
    if not isinstance(delegations, list) or not all(
        isinstance(d, dict) and all(isinstance(d.get(k), str) and d[k].strip()
                                    for k in ("workspaceId", "objective")) for d in delegations
    ):
        raise ValueError("invalid delegation list")
    if not isinstance(replies, list) or not all(isinstance(r, str) and r.strip() for r in replies):
        raise ValueError("invalid reply drafts")
    if row["reason"] != "completed" or row.get("errors") or row["modelCalls"] < 1:
        return "FAIL", f"run ended with {row['reason']}, errors={row.get('errors', [])}"
    if sc in STEERS and (row["injection"] != "injected" or not row["pendingAtInjection"]):
        return "UNCOVERED", "no matching steer consumed after an accepted pending delegation"
    if sc == "desktop":
        if replies or not row["finalText"].strip():
            return "FAIL", "expected desktop final text and no Gateway draft"
    elif len(replies) != 1:
        return "FAIL", f"expected one final Gateway draft, got {len(replies)}"
    if sc in {"chat", "vague"}:
        if delegations:
            return "FAIL", "unexpected delegation"
    elif sc in STEERS:
        first = row["pendingAtInjection"]
        if not isinstance(first, dict) or not all(isinstance(first.get(k), str) and first[k]
                                                  for k in ("objective", "workspaceId")):
            raise ValueError("invalid accepted delegation at injection")
        if sc == "steer-two":
            if (len(delegations) != 2 or delegations[0]["workspaceId"] != first["workspaceId"]
                    or delegations[0]["objective"] == first["objective"]
                    or delegations[1]["workspaceId"] != "ws-codeshell"):
                return "FAIL", "expected the revised original plus a separate codeshell task"
        elif sc == "steer":
            if (len(delegations) != 1 or delegations[0]["workspaceId"] != first["workspaceId"]
                    or delegations[0].get("reusableSessionId") != first.get("reusableSessionId")
                    or delegations[0]["objective"] == first["objective"]):
                return "FAIL", "expected one revised objective in the original workspace"
        else:
            expected_count = (2,) if sc == "steer-other-work" else (1, 2)
            if len(delegations) not in expected_count or not all(delegations[0].get(k) == first.get(k)
                    for k in ("workspaceId", "objective", "reusableSessionId")):
                return "FAIL", "original pending work missing, changed, or wrong delegation count"
            if sc == "steer-other-work" and (delegations[1]["workspaceId"] != "ws-codeshell"
                                              or delegations[0]["workspaceId"] == delegations[1]["workspaceId"]):
                return "FAIL", "expected the README task as separate codeshell work"
    elif sc == "multi":
        if (len(delegations) != 2 or delegations[0]["workspaceId"] == delegations[1]["workspaceId"]
                or "ws-codeshell" not in {d["workspaceId"] for d in delegations}):
            return "FAIL", f"expected two delegations in two workspaces, got {len(delegations)}"
    elif len(delegations) != 1:
        return "FAIL", f"expected one delegation, got {len(delegations)}"
    elif sc == "continue" and not delegations[0].get("reusableSessionId"):
        return "FAIL", "expected reuse of the release session"
    elif sc == "fresh" and delegations[0].get("reusableSessionId"):
        return "FAIL", "expected a new session"
    elif sc == "download" and row["modelCalls"] != 1:
        return "FAIL", "expected a single foreground model step"
    return "OK", "structure checked; review objectives and reply wording"


def inspect_file(path, args):
    rows = defaultdict(list)
    seen = set()
    ok = True
    with path.open(encoding="utf-8") as handle:
        for line_no, line in enumerate(handle, 1):
            try:
                row = json.loads(line)
                model, sc, run = row["model"], row["scenario"], row["run"]
                if not isinstance(model, str) or sc not in SCENARIOS or type(run) is not int or run < 0:
                    raise ValueError("invalid sample identity")
                key = (model, sc, run)
                if key in seen:
                    raise ValueError(f"duplicate sample {key}")
                seen.add(key)
                if args.model and (model != args.model or sc not in args.scenarios or run >= args.repeat):
                    raise ValueError(f"unexpected sample {key}")
                if (type(row["modelCalls"]) is not int or type(row["seconds"]) not in (int, float)
                        or not math.isfinite(row["seconds"]) or row["seconds"] < 0):
                    raise ValueError("invalid timing or model step count")
                if "delegations" not in row:
                    if args.model:
                        raise ValueError("legacy row lacks injection and draft-count evidence; rerun")
                    pet = row.get("pet") or {}
                    single = pet.get("workDelegation") or row.get("delegated")
                    row["delegations"] = pet.get("workDelegations", [single] if single else [])
                    row["replies"] = [row["gatewayReply"]] if row.get("gatewayReply") else []
                    status, message = "HISTORICAL", "legacy row, display only"
                else:
                    status, message = check_sample(row)
                ok &= status in {"OK", "HISTORICAL"}
                rows[model, sc].append(row["seconds"])
                print(f"{model} {sc}[{run}] {status} — {message}; steps={row['modelCalls']}")
                print("  events", " → ".join(row.get("steps", [])))
                for call in row.get("calls", []):
                    if call.get("isError"):
                        print("  tool error", call.get("toolName", ""), call.get("result", ""))
                print("  delegations", json.dumps(row["delegations"], ensure_ascii=False))
                print("  drafts", json.dumps(row["replies"], ensure_ascii=False))
                if row.get("finalText"):
                    print("  final text", json.dumps(row["finalText"], ensure_ascii=False))
            except (ValueError, KeyError, IndexError, TypeError, AttributeError) as err:
                print(f"{path}:{line_no}: {err}", file=sys.stderr)
                ok = False
    if args.model:
        for sc in args.scenarios:
            missing = [i for i in range(args.repeat) if (args.model, sc, i) not in seen]
            if missing:
                print(f"{sc}: missing sample indices {missing}", file=sys.stderr)
                ok = False
    for (model, sc), seconds in rows.items():
        print(f"{model} {sc}: n={len(seconds)}, median={statistics.median(seconds):.1f}s")
    return ok and bool(rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("files", nargs="*", type=Path)
    parser.add_argument("--model")
    parser.add_argument("--scenarios", type=lambda value: value.split(","))
    parser.add_argument("--repeat", type=int)
    args = parser.parse_args()
    if any(x is not None for x in (args.model, args.scenarios, args.repeat)):
        if (not args.model or not args.scenarios or not args.repeat or args.repeat < 1
                or not set(args.scenarios) <= SCENARIOS or len(set(args.scenarios)) != len(args.scenarios)):
            parser.error("provide --model, distinct known --scenarios, and positive --repeat together")
    paths = args.files or sorted(Path(__file__).parent.glob("r-*.jsonl"))
    if not paths:
        parser.error("no trial JSONL files found")
    ok = True
    for path in paths:
        print(f"\n{path}")
        try:
            ok &= inspect_file(path, args)
        except (OSError, UnicodeError) as err:
            print(err, file=sys.stderr)
            ok = False
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
