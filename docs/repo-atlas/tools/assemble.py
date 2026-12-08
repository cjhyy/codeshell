"""Assemble a local, static atlas. Source links refer to immutable Git blobs."""

import argparse
import base64
import bisect
import gzip
import json
import re
from pathlib import Path, PurePosixPath
from posixpath import normpath, join, dirname
from urllib.parse import unquote

from prepare import HERE, PINS
from entrypoints import entrypoints
from locked import locked_entries
from native import python_detail, swift_detail
from surfaces import desktop_surfaces
from poster import generate as generate_poster

TEXT_GROUP_SIZE = 128


def read_gz(path):
    return json.loads(gzip.decompress(path.read_bytes()))


def encoded(value):
    raw = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
    return base64.b64encode(gzip.compress(raw, compresslevel=6, mtime=0)).decode()


def read_paths(roots, paths):
    tracks = []
    for raw in (HERE.parent / "paths.txt").read_text().splitlines():
        if not raw or raw.startswith("#"):
            continue
        if raw.startswith("@"):
            key, title, group, description = map(str.strip, raw[1:].split("|", 3))
            tracks.append(
                dict(key=key, title=title, group=group, description=description, nodes=[])
            )
            continue
        parents, title, file, needle, note = map(str.strip, raw.split("|", 4))
        repo = int(file.startswith("services/"))
        if repo:
            file = file.removeprefix("services/")
        code = (roots[repo] / file).read_text().splitlines()
        line = next((i for i, x in enumerate(code, 1) if needle in x), None)
        if line is None:
            raise ValueError(f"{file} missing {needle}")
        nodes = tracks[-1]["nodes"]
        predecessors = [int(x) for x in parents.split(",") if x != "0"]
        if any(n <= 0 or n > len(nodes) for n in predecessors):
            raise ValueError(f"Invalid predecessor for {title}")
        nodes.append(
            [predecessors, title, repo, paths[repo][file], line, note, code[line - 1].strip()]
        )
    return tracks


def json_fields(text):
    """Positions of actual JSON object keys, preserving repeated values and nesting."""
    import json.decoder

    size = len(text)
    lines = [0] + [m.end() for m in re.finditer("\n", text)]
    fields = []

    def space(i):
        while i < size and text[i] in " \r\t\n":
            i += 1
        return i

    def read(i, trail):
        i = space(i)
        ch = text[i]
        if ch == '"':
            return json.decoder.scanstring(text, i + 1)
        if ch not in "{[":
            end = i
            while end < size and text[end] not in ",]} \t\r\n":
                end += 1
            if end == i:
                raise ValueError("invalid JSON value")
            return None, end
        obj = ch == "{"
        end_char = "}" if obj else "]"
        i = space(i + 1)
        index = 0
        while text[i] != end_char:
            start = i
            if obj:
                if text[i] != '"':
                    raise ValueError("invalid JSON key")
                key, i = json.decoder.scanstring(text, i + 1)
                i = space(i)
                if text[i] != ":":
                    raise ValueError("missing JSON colon")
                i += 1
            else:
                key = str(index)
            path = (*trail, key)
            value, i = read(i, path)
            if obj:
                lineno = bisect.bisect_right(lines, start)
                fields.append(
                    (
                        lineno,
                        start - lines[lineno - 1] + 1,
                        bisect.bisect_right(lines, i - 1),
                        path,
                        value,
                    )
                )
            i = space(i)
            if text[i] == ",":
                i = space(i + 1)
            elif text[i] != end_char:
                raise ValueError("missing JSON separator")
            index += 1
        return None, i + 1

    try:
        read(0, ())
    except (ValueError, IndexError, RecursionError):
        return []
    return sorted(fields, key=lambda f: (f[0], f[1]))


def non_js(name, text, ids):
    """Keep non-JS outlines and explicit repository-relative file references."""
    decl, mods, sites = [], [], []
    ext = PurePosixPath(name).suffix
    patterns = {
        ".swift": r"^\s*(?:\w+\s+)*(func|struct|enum|class|protocol)\s+(\w+)",
        ".sh": r"^\s*(?:function\s+)?([\w-]+)\s*\(\s*\)\s*\{",
        ".ps1": r"^\s*function\s+([\w-]+)",
        ".md": r"^#{1,6}\s+(.+?)\s*#*\s*$",
        ".css": r"^\s*([^@{}][^{}]{0,180})\s*\{\s*$",
        ".html": r"<(?:script|link)\b[^>]*?(?:src|href)=[\"']([^\"']+)",
        ".yml": r"^\s*(?:-\s*)?(?:uses|run|name|on):\s*(.{1,180})$",
        ".yaml": r"^\s*(?:-\s*)?(?:image|command|entrypoint|build):\s*(.{1,180})$",
    }
    pattern = re.compile(patterns[ext]) if ext in patterns else None
    docs_link = re.compile(
        r"\]\(<?([^\s)>#]+)(?:#[^\s)>]*)?>?\)|(?:src|href)=[\x22\x27]([^\x22\x27]+)|url\([\x22\x27]?([^\s\)\x22\x27]+)|@import\s+[\x22\x27]([^\x22\x27]+)"
    )
    for ln, line in enumerate(text.splitlines(), 1):
        if pattern and (match := pattern.search(line)):
            label = match.group(match.lastindex).strip()
            decl.append([ln, match.start(match.lastindex) + 1, ln, ext.lstrip("."), label[:200]])
        if ext in {".md", ".css", ".svg", ".html"}:
            for m in docs_link.finditer(line):
                raw = next(x for x in m.groups() if x)
                target = normpath(join(dirname(name), unquote(raw.split("?")[0])))
                if target in ids:
                    mods.append([ln, "文件链接", raw, ids[target]])
    if ext == ".json":
        for ln, col, end, trail, value in json_fields(text):
            decl.append([ln, col, end, "JSON", ".".join(trail)])
            if isinstance(value, str) and len(value) < 500:
                target = normpath(join(dirname(name), value))
                if target in ids:
                    mods.append([ln, "清单文件引用", value, ids[target]])
            if not name.endswith("package.json") or not isinstance(value, str):
                continue
            field = trail[0]
            if field == "scripts" and len(trail) == 2:
                sites.append([ln, "包脚本", trail[1], value, 1])
            if field in {"main", "module", "types", "exports", "bin"}:
                kind = {"exports": "包导出", "bin": "命令入口"}.get(field, "包入口")
                sites.append([ln, kind, " / ".join(trail), value, 1])
                target = normpath(join(dirname(name), value))
                if target in ids:
                    mods.append([ln, kind, value, ids[target]])
    names = [d[-1] for d in decl]
    return dict(
        names=names,
        declarations=[[*d[:-1], i] for i, d in enumerate(decl)],
        refs=[],
        modules=mods,
        sites=sites,
    )


def unit(name, repo):
    parts = name.split("/")
    if len(parts) >= 3 and parts[0] in {"packages", "apps"}:
        return "/".join(parts[:2])
    return parts[0] if len(parts) > 1 else "根目录"


def shard_name(key):
    if key.startswith("f") and "-" in key:
        repo, index = key.split("-")
        return f"{repo}-{int(index) // 32}"
    return key


def emit(work, out):
    out.mkdir(parents=True, exist_ok=True)
    roots, ids = [], []
    summary, blobs = {}, {}
    cross_imports = {}
    for r, (repo, rev) in enumerate(PINS.items()):
        base = work / repo
        root = base / "snapshot"
        idx = base / "index"
        inv = read_gz(idx / "inventory.gz")
        paths = {f[0]: i for i, f in enumerate(inv)}
        roots.append(root)
        ids.append(paths)
        summary_data = read_gz(idx / "summary.gz")
        edges = summary_data["edges"]
        defs = summary_data["defs"]
        sites = summary_data["callsites"]
        counts = summary_data["totals"]
        non_js_counts = {"files": 0, "refs": 0, "resolved": 0, "calls": 0, "blocks": 0}
        text_group = []
        for i, (p, size, lines, category) in enumerate(inv):
            value = read_gz(idx / f"{i}.gz") if category == "JS/TS" else None
            txt = (root / p).read_bytes().decode("utf-8") if category != "资源" else ""
            if category != "资源":
                text_group.append([i, txt])
            if (i + 1) % TEXT_GROUP_SIZE == 0 or i + 1 == len(inv):
                blobs[f"text{r}-{i // TEXT_GROUP_SIZE}"] = encoded(text_group)
                text_group = []
            if value is None:
                if p.endswith(".py"):
                    value = python_detail(p, txt, i, paths)
                elif p.endswith(".swift"):
                    value = swift_detail(root, p, txt, i)
                if value is None:
                    value = non_js(p, txt, paths)
                if value.get("refs"):
                    non_js_counts["files"] += 1
                    non_js_counts["refs"] += len(value["refs"])
                    non_js_counts["resolved"] += sum(v[4] >= 0 for v in value["refs"])
                    non_js_counts["calls"] += len(value.get("calls", []))
                    non_js_counts["blocks"] += len(value.get("blocks", []))
                for ln, kind, raw, target in value["modules"]:
                    if target >= 0:
                        edges.append([i, target, ln, kind])
                for family in value["sites"]:
                    ln, kind, expr, key, fixed = family
                    sites.append([kind, key, i, ln, expr, fixed])
                defs.extend(
                    [value["names"][j], i, ln, kind]
                    for ln, col, end, kind, j in value["declarations"]
                )
            if category == "JS/TS":
                dynamic_import_lines = {c[0] for c in value.get("calls", []) if c[3] == "import"}
                for ln, kind, token, dest in value["modules"]:
                    if r == 1 and token.startswith("@cjhyy/code-shell") and dest < 0:
                        cross_imports.setdefault(token, []).append([i, ln, kind])
                    if kind in {"import", "require", "resolve"} and (
                        kind != "import" or ln in dynamic_import_lines
                    ):
                        sites.append(["动态加载", token, i, ln, kind, int(dest >= 0)])
                        value["sites"].append([ln, "动态加载", kind, token, int(dest >= 0)])
            incoming = idx / f"r{i}.gz"
            value["incoming"] = read_gz(incoming) if incoming.is_file() else []
            # Text is inert compressed data, including documents and negative test fixtures.
            if category == "资源":
                blobs[f"b{r}-{i}"] = base64.b64encode(
                    gzip.compress((root / p).read_bytes(), compresslevel=6, mtime=0)
                ).decode()
            value["text"] = txt
            blobs[f"f{r}-{i}"] = encoded(value)
        between = {}
        for a, b, line, k in edges:
            from_unit, to_unit = unit(inv[a][0], repo), unit(inv[b][0], repo)
            if from_unit != to_unit and k != "文件链接":
                key = (from_unit, to_unit)
                entry = between.setdefault(key, [0, a, b, line])
                entry[0] += 1
        summary[str(r)] = dict(
            repo=repo,
            rev=rev,
            inventory=inv,
            counts=counts,
            native=non_js_counts,
            edgeCount=len(edges),
            groups=[[a, b, *v] for (a, b), v in sorted(between.items())],
            searchCount=len(defs),
            siteCount=len(sites),
        )
        routes = read_gz(idx / "routes.gz")
        summary[str(r)]["routeCount"] = len(routes)
        blobs[f"routes{r}"] = encoded(routes)
        blobs[f"edges{r}"] = encoded(edges)
        blobs[f"defs{r}"] = encoded(defs)
        blobs[f"sites{r}"] = encoded(sites)
    libs = [read_gz(work / repo / "index" / "libs.gz") for repo in PINS]
    assert len({lib["version"] for lib in libs}) == 1
    blobs["libs"] = encoded(
        dict(
            version=libs[0]["version"],
            license=libs[0]["license"],
            files={name: body for lib in libs for name, body in lib["files"].items()},
        )
    )
    stories = read_paths(roots, ids)
    locked = locked_entries(roots, ids, cross_imports, json_fields)
    surfaces = desktop_surfaces(roots[0], ids[0], work / "codeshell/index")
    data = encoded(
        dict(
            repos=list(summary.values()),
            stories=stories,
            locked=locked,
            surfaces=surfaces,
            features=read_gz(work / "codeshell/index/features.gz"),
            textGroupSize=TEXT_GROUP_SIZE,
            entrypoints=entrypoints(roots, ids, json_fields),
        )
    )
    template = (HERE / "viewer.html").read_text()
    css = (HERE / "viewer.css").read_text()
    js = "\n".join(
        (HERE / name).read_text()
        for name in [
            "map.js",
            "bindings.js",
            "references.js",
            "search.js",
            "dependencies.js",
            "viewer.js",
        ]
    )
    template = template.replace("/* ATLAS_CSS */", css).replace("/* ATLAS_JS */", js)
    root_content = (HERE.parent / "mimi.html").read_bytes()
    # Embedded secondary figure is opened as a standalone HTML document on demand.
    blobs["mimi"] = base64.b64encode(gzip.compress(root_content, mtime=0)).decode()
    generate_poster(work, out)
    blobs["poster"] = base64.b64encode(
        gzip.compress((out / "repo-map.svg").read_bytes(), mtime=0)
    ).decode()
    (out / "mimi.html").write_bytes(root_content)
    before, after = template.split("<!-- ATLAS_DATA -->")

    def element(key, value):
        return f'<script type="application/octet-stream" id="d-{key}">{value}</script>\n'

    # The compact entry loads classic JS shards so it also works on file://.
    # Retain a one-file edition for moving the atlas between computers.
    groups = {}
    for key, val in blobs.items():
        groups.setdefault(shard_name(key), {})[key] = val
    assets = out / "data"
    assets.mkdir(exist_ok=True)
    for group, values in groups.items():
        payload = json.dumps(values, separators=(",", ":"))
        (assets / (group + ".js")).write_text("globalThis.atlasReceive(" + payload + ");\n")
    primary = before + element("inventory", data) + after
    (out / "index.html").write_text(primary)
    for file, title, route in [
        ("server.html", "Server 与独立服务架构", "server"),
        ("mimi-chat.html", "桌面 Mimi 如何聊天", "story?k=mimi"),
    ]:
        destination = "index.html#" + route
        (out / file).write_text(
            f'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>{title}</title><meta http-equiv="refresh" content="0;url={destination}"><a href="{destination}">{title}</a></html>\n'
        )
    with (out / "atlas-full.html").open("w") as target:
        target.write(before)
        target.write(element("inventory", data))
        for key, val in blobs.items():
            target.write(element(key, val))
        target.write(after)
    print(
        "Rendered",
        len(stories),
        "curated paths,",
        sum(len(t["nodes"]) for t in stories),
        "anchored steps,",
        sum(len(r["inventory"]) for r in summary.values()),
        "files,",
        (out / "index.html").stat().st_size,
        "bytes",
        flush=True,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("work", type=Path)
    parser.add_argument("out", type=Path)
    opt = parser.parse_args()
    emit(opt.work.resolve(), opt.out.resolve())
