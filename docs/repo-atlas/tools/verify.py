"""Check the delivered shards against Git blobs and their cross-file reverse index."""

import argparse
import base64
import gzip
import hashlib
import json
import re
from collections import Counter
import xml.etree.ElementTree as ET
from urllib.parse import quote
from pathlib import Path
from prepare import PINS, git


def value(raw):
    return json.loads(gzip.decompress(base64.b64decode(raw, validate=True)))


def read_shard(path):
    script = path.read_text()
    return json.loads(script.removeprefix("globalThis.atlasReceive(").removesuffix(");\n"))


def editions(output, shell, inv):
    """Check that both editions contain the exact same data, including media."""
    pattern = re.compile(
        rb'<script type="application/octet-stream" id="d-([^"]+)">([^<]+)</script>'
    )
    payloads = {"inventory": hashlib.sha256(pattern.search(shell.encode())[2]).digest()}
    for key in (output / "data").glob("*.js"):
        for name, raw in read_shard(key).items():
            assert name not in payloads, name
            payloads[name] = hashlib.sha256(raw.encode()).digest()
    expected = {"inventory", "mimi", "libs", "poster"}
    for r, repo in enumerate(inv["repos"]):
        expected.update(key + str(r) for key in ("defs", "sites", "edges", "routes"))
        for start in range(0, len(repo["inventory"]), inv["textGroupSize"]):
            expected.add(f"text{r}-{start // inv['textGroupSize']}")
        for i, row in enumerate(repo["inventory"]):
            expected.add(f"f{r}-{i}")
            if row[3] == "资源":
                expected.add(f"b{r}-{i}")
    assert set(payloads) == expected
    total = len(payloads)
    with (output / "atlas-full.html").open("rb") as stream:
        for line in stream:
            match = pattern.search(line)
            if match:
                assert payloads.pop(match[1].decode()) == hashlib.sha256(match[2]).digest()
    assert not payloads
    raw = read_shard(output / "data/mimi.js")["mimi"]
    assert (
        gzip.decompress(base64.b64decode(raw, validate=True)) == (output / "mimi.html").read_bytes()
    )
    poster = read_shard(output / "data/poster.js")["poster"]
    assert (
        gzip.decompress(base64.b64decode(poster, validate=True))
        == (output / "repo-map.svg").read_bytes()
    )
    return total


def poster(output, inv):
    tree = ET.parse(output / "repo-map.svg")
    ns = {"svg": "http://www.w3.org/2000/svg"}
    files = {
        f"{r}-{i}": (r, i, repo, name)
        for r, repo in enumerate(inv["repos"])
        for i, (name, *rest) in enumerate(repo["inventory"])
    }
    original = len(files)
    for node in tree.findall(".//svg:g[@data-file]", ns):
        r, i, repo, path = files.pop(node.get("data-file"))
        assert node.findtext("svg:title", namespaces=ns) == path
        local, pinned = node.findall("svg:a", ns)
        assert local.get("href") == f"index.html#file?r={r}&i={i}&t=graph"
        assert "".join(t.text for t in local.findall("svg:text", ns)) == path.rsplit("/", 1)[-1]
        url = f"https://github.com/cjhyy/{repo['repo']}/blob/{repo['rev']}/{quote(path, safe='/')}"
        assert pinned.get("href").split("#")[0] == url
    assert not files
    return original


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("main", type=Path)
    parser.add_argument("services", type=Path)
    args = parser.parse_args()
    shell = (args.output / "index.html").read_text()
    inv = value(re.search(r'id="d-inventory">([^<]+)', shell)[1])
    library = value(read_shard(args.output / "data" / "libs.js")["libs"])
    assert library["version"] and library["license"]
    lib_lines = {name: source.splitlines() for name, source in library["files"].items()}
    report = {}
    for r, (repo_path, meta) in enumerate(zip([args.main, args.services], inv["repos"])):
        repo = meta["repo"]
        items = meta["inventory"]
        revision = PINS[repo]
        assert revision == meta["rev"]
        git_objects = {}
        for item in filter(None, git(repo_path, "ls-tree", "-rz", revision).split(b"\0")):
            header, name = item.split(b"\t", 1)
            git_objects[name.decode()] = header.split()[-1].decode()
        assert set(git_objects) == {x[0] for x in items} and len(git_objects) == len(items)
        counts = Counter()
        incoming = {}
        expected = {}

        def feed(table, id, dl, dc, source, ln, col, kind):
            if id not in table:
                table[id] = hashlib.sha256()
            table[id].update(f"{dl},{dc},{source},{ln},{col},{kind}\n".encode())

        def valid(i, ln):
            return 0 <= i < len(items) and 1 <= ln <= max(1, items[i][2])

        for i, (path, size, lines, category) in enumerate(items):
            if i % 32 == 0:
                code = (args.output / "data" / f"f{r}-{i // 32}.js").read_text()
                shard = json.loads(
                    code.removeprefix("globalThis.atlasReceive(").removesuffix(");\n")
                )
            d = value(shard[f"f{r}-{i}"])
            if i % inv["textGroupSize"] == 0:
                key = f"text{r}-{i // inv['textGroupSize']}"
                search_texts = dict(value(read_shard(args.output / "data" / (key + ".js"))[key]))
            if category != "资源":
                assert d["text"] == search_texts.pop(i), path
            if (i + 1) % inv["textGroupSize"] == 0 or i + 1 == len(items):
                assert not search_texts
            counts["files"] += 1
            if category == "资源":
                key = f"b{r}-{i}"
                compressed = read_shard(args.output / "data" / (key + ".js"))[key]
                raw = gzip.decompress(base64.b64decode(compressed, validate=True))
                counts["verbatim_binaries"] += 1
            else:
                raw = d["text"].encode()
                counts["verbatim_texts"] += 1
            digest = hashlib.sha1(f"blob {len(raw)}\0".encode() + raw).hexdigest()
            assert len(raw) == size and digest == git_objects[path], path
            assert all(
                valid(i, ln) and ln <= end <= max(1, lines) and col > 0 and 0 <= n < len(d["names"])
                for ln, col, end, kind, n in d["declarations"]
            ), path
            exterior = {}
            for ln, col, kind, label, *point in d.get("externalRefs", []):
                assert valid(i, ln) and col > 0 and label and (ln, col) not in exterior
                exterior[ln, col] = kind
                if kind == "lib":
                    dest_line, dest_col = point
                    assert 1 <= dest_line <= len(lib_lines[label]) and dest_col > 0
                    counts["standard_library"] += 1
                else:
                    assert kind == "import" and valid(point[0], point[1]) and point[2] > 0
                    counts["import_declarations"] += 1
            for ln, col, kind, n, j, dl, dc in d["refs"]:
                assert valid(i, ln) and col > 0 and 0 <= n < len(d["names"]), path
                counts["reference_sites"] += 1
                if (ln, col) in exterior:
                    assert j == -1
                if j != -1:
                    assert valid(j, dl) and dc > 0, (path, ln, j, dl)
                    counts["resolved"] += 1
                    if j != i:
                        feed(expected, j, dl, dc, i, ln, col, kind)
            for dl, dc, source, ln, col, kind in d["incoming"]:
                assert valid(source, ln) and valid(i, dl) and source != i, path
                feed(incoming, i, dl, dc, source, ln, col, kind)
            for ln, kind, s, j in d["modules"]:
                assert valid(i, ln) and (j == -1 or 0 <= j < len(items)), (path, ln)
            for ln, kind, expr, key, fixed in d["sites"]:
                assert valid(i, ln), (path, ln)
            for k, (ln, col, end, kind, parent) in enumerate(d.get("blocks", [])):
                assert valid(i, ln) and valid(i, end) and ln <= end and -1 <= parent < k, (path, ln)
            for ln, col, kind, expr, j, dl, dc in d.get("calls", []):
                assert valid(i, ln) and (j == -1 or valid(j, dl)), (path, ln)
            counts["blocks"] += len(d.get("blocks", []))
            counts["invocations"] += len(d.get("calls", []))
        assert expected.keys() == incoming.keys(), (
            repo,
            sorted(expected.keys() - incoming.keys()),
            sorted(incoming.keys() - expected.keys()),
        )
        for key in expected:
            assert expected[key].digest() == incoming[key].digest(), items[key][0]
        assert (
            counts["resolved"] == meta["counts"]["resolved"] + meta["native"]["resolved"]
            and counts["reference_sites"] == meta["counts"]["identifiers"] + meta["native"]["refs"]
        )
        assert (
            counts["blocks"] == meta["counts"]["controls"] + meta["native"]["blocks"]
            and counts["invocations"] == meta["counts"]["invocations"] + meta["native"]["calls"]
        )
        for key in ["edges", "sites", "defs"]:
            code = (args.output / "data" / f"{key}{r}.js").read_text()
            rows = value(
                json.loads(code.removeprefix("globalThis.atlasReceive(").removesuffix(");\n"))[
                    key + str(r)
                ]
            )
            if key == "edges":
                assert all(valid(a, line) and 0 <= b < len(items) for a, b, line, k in rows)
            elif key == "sites":
                assert all(valid(id, ln) for k, key_, id, ln, expr, fixed in rows)
            else:
                assert all(valid(v[1], v[2]) for v in rows)
        assert counts["standard_library"] == meta["counts"]["standardLibrary"]
        assert counts["import_declarations"] == meta["counts"]["importedBindings"]
        route_key = f"routes{r}"
        routes = value(read_shard(args.output / "data" / (route_key + ".js"))[route_key])
        for file, line, condition, paths, start, end in routes:
            assert (
                valid(file, line)
                and valid(file, start)
                and valid(file, end)
                and line <= start <= end
                and condition
                and paths
            )
        assert len(routes) == meta["routeCount"]
        counts["http_branches"] = len(routes)
        report[repo] = dict(counts)
    source_cache = {}
    for story in inv["stories"]:
        for pos, (parents, title, r, i, line, note, snippet) in enumerate(story["nodes"]):
            path = inv["repos"][r]["inventory"][i][0]
            repo = inv["repos"][r]["repo"]
            if (r, path) not in source_cache:
                source_cache[r, path] = (
                    git([args.main, args.services][r], "show", PINS[repo] + ":" + path)
                    .decode()
                    .splitlines()
                )
            assert source_cache[r, path][line - 1].strip() == snippet, (path, line)
            assert all(p <= pos for p in parents)

    def valid_anchor(r, anchor):
        id, line = anchor
        assert 0 <= id < len(inv["repos"][r]["inventory"])
        assert 1 <= line <= max(1, inv["repos"][r]["inventory"][id][2])

    surfaces = Counter()
    for row in inv["surfaces"]:
        surfaces[row["kind"]] += 1
        for field in ("mode", "register", "render", "load"):
            if field in row:
                valid_anchor(0, row[field])
        valid_anchor(0, [row["target"], 1])
        for name, point, target, line in row.get("components", []):
            valid_anchor(0, point)
            valid_anchor(0, [target, line])
    assert len(set((s["kind"], s["key"]) for s in inv["surfaces"])) == sum(surfaces.values())
    for kind, name, note, anchors in inv["features"]:
        assert kind and name and anchors
        for label, (id, line, col) in anchors:
            assert label and col > 0
            valid_anchor(0, [id, line])
    for r, kind, name, file, line, output, target, target_line in inv["entrypoints"]:
        valid_anchor(r, [file, line])
        valid_anchor(r, [target, target_line])
    for spec, record in inv["locked"].items():
        assert (
            git(args.main, "show", record["rev"] + ":" + record["path"]).decode()
            == record["source"]
        )
        lock_file = git(
            args.services, "show", PINS["codeshell-services"] + ":package-lock.json"
        ).decode()
        assert record["version"] in lock_file.splitlines()[record["lockLine"] - 1]
        assert record["uses"]
        for file, line, kind in record["uses"]:
            valid_anchor(1, [file, line])
        manifest = (
            git(args.main, "show", record["rev"] + ":" + record["manifest"]).decode().splitlines()
        )
        assert record["output"] in manifest[record["line"] - 1]
    print(
        json.dumps(
            dict(
                repositories=report,
                stories=len(inv["stories"]),
                anchors=sum(len(s["nodes"]) for s in inv["stories"]),
                surfaces=surfaces,
                entrypoints=len(inv["entrypoints"]),
                features=Counter(row[0] for row in inv["features"]),
                locked=list(inv["locked"]),
                poster_nodes=poster(args.output, inv),
                equivalent_edition_payloads=editions(args.output, shell, inv),
            ),
            ensure_ascii=False,
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
