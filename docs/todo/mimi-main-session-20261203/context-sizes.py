#!/usr/bin/env python3
"""Summarize locally measured foreground Mimi requests. Emits percentages only."""
import argparse
import heapq
import json
import statistics
from pathlib import Path

GROUPS = ("system", "tools", "messages", "ledger", "volatile", "other")


def samples(directory, limit):
    def records():
        for path in sorted(directory.glob("*.log")):
            with path.open(encoding="utf-8") as source:
                for number, line in enumerate(source, 1):
                    if '"pet.turn.context_sizes"' not in line:
                        continue
                    row = json.loads(line)
                    if row.get("msg") != "pet.turn.context_sizes":
                        continue
                    data = row["d"]
                    sizes, sections, added = data["sizes"], data["sections"], data["added"]
                    if (set(sizes) != set(GROUPS) or data["total"] <= 0
                            or any(type(n) is not int or n < 0 for values in (sizes, sections, added) for n in values.values())
                            or sum(sizes.values()) != data["total"] or sum(sections.values()) != sizes["ledger"]
                            or sum(added.values()) != data["newLedger"] or data["newLedger"] > sizes["ledger"]
                            or any(n > sections.get(k, 0) for k, n in added.items())):
                        raise ValueError(f"Invalid request accounting at {path.name} line {number}")
                    yield row["t"], data["requestId"], data
    latest = heapq.nlargest(limit, records(), key=lambda item: item[:2])
    if not latest:
        raise ValueError("No native Mimi context size events in the selected log directory")
    if len({request for _, request, _ in latest}) != len(latest):
        raise ValueError("Duplicate logical request in the selected logs")
    return [data for _, _, data in latest]


def summarize(rows):
    total = sum(row["total"] for row in rows)
    groups = {key: [r["sizes"][key] for r in rows] for key in GROUPS}
    for key in sorted({k for row in rows for k in row["sections"]}):
        groups["ledger/" + key] = [r["sections"].get(key, 0) for r in rows]
    groups["newLedger"] = [r["newLedger"] for r in rows]
    for key in sorted({k for row in rows for k in row["added"]}):
        groups["newLedger/" + key] = [r["added"].get(key, 0) for r in rows]
    for key, values in groups.items():
        shares = [100 * value / row["total"] for value, row in zip(values, rows)]
        print(f"| {key} | {100 * sum(values) / total:.2f}% | {statistics.median(shares):.2f}% | {max(shares):.2f}% |")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="Directory containing the local daily log files")
    parser.add_argument("--last", type=int, default=100, help="Most recent foreground requests to include")
    args = parser.parse_args()
    if args.last < 1:
        parser.error("--last must be positive")
    try:
        summarize(samples(args.directory, args.last))
    except (KeyError, ValueError, OSError) as error:
        parser.exit(1, f"{error}\n")
