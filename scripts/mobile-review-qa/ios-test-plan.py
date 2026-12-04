"""Give only the XCTest runner the demo Host's unconsumed loopback pairing URL."""
import os
import plistlib
import re
import sys
from pathlib import Path

source, pairing_file, destination = map(Path, sys.argv[1:])
link = pairing_file.read_text().strip()
if not re.fullmatch(r"http://127\.0\.0\.1:7788/mobile/?\?pairing=[A-Za-z0-9_-]{43}", link):
    raise ValueError("Invalid local fixture pairing URL")
with source.open("rb") as stream:
    plan = plistlib.load(stream)
targets = [
    target for config in plan.get("TestConfigurations", [])
    for target in config.get("TestTargets", []) if target.get("BlueprintName") == "ReviewUITests"
]
if not targets and "ReviewUITests" in plan:  # Legacy single-configuration format
    targets = [plan["ReviewUITests"]]
if len(targets) != 1:
    raise ValueError("Expected one ReviewUITests target in the Xcode test plan")
targets[0].setdefault("EnvironmentVariables", {})["CODESHELL_REVIEW_PAIR"] = link
with os.fdopen(os.open(destination, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as stream:
    plistlib.dump(plan, stream)
