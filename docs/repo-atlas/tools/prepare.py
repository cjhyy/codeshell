"""Freeze the two Git trees and build offline indices from their tracked contents."""

import argparse
import gzip
import json
import re
import subprocess
from pathlib import Path

HERE = Path(__file__).resolve().parent
PINS = {
    "codeshell": "0687094c6da8b6c4c181c6c8b99afee015d0e610",
    "codeshell-services": "8134da6ffcc294139415cd929e75300ebea85a95",
}


def git(repo, *args):
    return subprocess.check_output(["git", "-C", str(repo), *args])


def pack(file, value):
    file.write_bytes(
        gzip.compress(
            json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode(),
            compresslevel=6,
            mtime=0,
        )
    )


def extract(repo, revision, folder):
    folder.mkdir(parents=True, exist_ok=True)
    with subprocess.Popen(
        ["git", "-C", str(repo), "archive", revision], stdout=subprocess.PIPE
    ) as archive:
        subprocess.run(["tar", "-x", "-C", str(folder)], stdin=archive.stdout, check=True)
        if archive.wait():
            raise RuntimeError("git archive failed")


def inventory(repo, revision, folder, out):
    items = git(repo, "ls-tree", "-rz", "-l", revision).split(b"\0")
    files, rows = [], []
    for item in filter(None, items):
        head, raw = item.split(b"\t", 1)
        mode, kind, oid, size = head.split()
        name = raw.decode()
        files.append(name)
        if kind != b"blob":
            rows.append([name, 0, 0, "子模块"])
            continue
        source = (folder / name).read_bytes()
        if len(source) != int(size):
            raise ValueError(f"Git object size mismatch {name}")
        explicit_text = re.search(
            r"\.(?:[cm]?[jt]sx?|json|md|txt|log|css|html|svg|py|swift|sh|ps1|toml|ya?ml)$",
            name,
            re.I,
        )
        binary = b"\0" in source[:8192] and not explicit_text
        try:
            txt = "" if binary else source.decode("utf-8")
        except UnicodeDecodeError:
            binary, txt = True, ""
        lines = txt.count("\n") + int(bool(txt) and not txt.endswith("\n"))
        category = "资源" if binary else "文本"
        if re.search(r"\.[cm]?[jt]sx?$", name, re.I):
            category = "JS/TS"
        elif name.endswith((".py", ".swift", ".sh", ".ps1", ".nsh")):
            category = "其他代码"
        elif name.endswith((".md", ".txt", ".log")):
            category = "文档/记录"
        elif name.endswith((".json", ".jsonl", ".lock", ".toml", ".yml", ".yaml")):
            category = "配置/数据"
        elif name.endswith((".css", ".svg", ".html")):
            category = "界面资源"
        rows.append([name, int(size), lines, category])
    (out / "paths.json").write_text(json.dumps(files))
    pack(out / "inventory.gz", rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("main", type=Path)
    parser.add_argument("services", type=Path)
    parser.add_argument("work", type=Path)
    parser.add_argument("--only", choices=PINS)
    args = parser.parse_args()
    for key, repo in zip(PINS, [args.main, args.services]):
        if args.only and key != args.only:
            continue
        base = args.work.resolve() / key
        folder, out = base / "snapshot", base / "index"
        out.mkdir(parents=True, exist_ok=True)
        extract(repo, PINS[key], folder)
        inventory(repo, PINS[key], folder, out)
        subprocess.run(
            [
                "node",
                "--max-old-space-size=9216",
                str(HERE / "index-code.cjs"),
                str(folder),
                str(out / "paths.json"),
                str(out),
            ],
            check=True,
        )
        subprocess.run(
            ["node", str(HERE / "route-index.cjs"), key, str(folder), str(out)], check=True
        )
        if key == "codeshell":
            subprocess.run(
                ["node", str(HERE / "feature-registry.cjs"), str(folder), str(out)], check=True
            )


if __name__ == "__main__":
    main()
