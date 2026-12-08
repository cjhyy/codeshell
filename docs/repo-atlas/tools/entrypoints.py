"""Trace workspace public entry declarations and build inputs back to tracked files."""

import json
import posixpath
import re


def entrypoints(roots, ids, fields):
    rows = []

    def add(repo, group, name, proof, line, output, source, source_line=1):
        rows.append(
            [repo, group, name, ids[repo][proof], line, output, ids[repo][source], source_line]
        )

    for repo, (root, paths) in enumerate(zip(roots, ids)):
        manifests = [
            p
            for p in paths
            if re.fullmatch(r"(?:(?:packages/[^/]+|apps/mobile)/)?package\.json", p)
        ]
        for file in manifests:
            txt = (root / file).read_text()
            pkg = json.loads(txt)["name"]
            directory = posixpath.dirname(file)
            config = posixpath.join(directory, "tsconfig.json")
            compiler = (
                json.loads((root / config).read_text())["compilerOptions"]
                if directory.startswith("packages/") and config in paths
                else {}
            )
            for ln, _, _, trail, val in fields(txt):
                if not isinstance(val, str):
                    continue
                kind = trail[0]
                if repo == 1 and kind == "scripts" and trail[1].startswith("start:"):
                    add(repo, "服务进程", trail[1], file, ln, val, val.removeprefix("node "))
                    continue
                if kind not in {"main", "bin", "exports"} or (
                    kind == "exports" and trail[-1] in {"types", "typings"}
                ):
                    continue
                name = (
                    trail[-1]
                    if kind == "bin"
                    else pkg + (trail[1][1:] if kind == "exports" else "")
                )
                group = {"main": "包主入口", "bin": "命令行", "exports": "公共导出"}[kind]
                target = posixpath.normpath(posixpath.join(directory, val))
                line = 1
                if target not in paths:
                    if file == "package.json":
                        source = "scripts/build-meta.ts"
                        snippet = (
                            "await writeFile(cliPath,"
                            if kind == "bin"
                            else 'await writeFile(resolve(dist, "index.js"),'
                        )
                        line = next(
                            i
                            for i, x in enumerate((root / source).read_text().splitlines(), 1)
                            if snippet in x
                        )
                        target = source
                    elif directory == "packages/desktop" and kind == "main":
                        target = directory + "/src/main/index.ts"
                    else:
                        out_dir = posixpath.normpath(
                            posixpath.join(directory, compiler.get("outDir", "dist"))
                        )
                        src_dir = posixpath.normpath(
                            posixpath.join(directory, compiler.get("rootDir", "src"))
                        )
                        suffix = posixpath.relpath(target, out_dir)
                        stem = posixpath.splitext(posixpath.join(src_dir, suffix))[0]
                        target = next(
                            (
                                stem + ext
                                for ext in (".ts", ".tsx", ".mts", ".cts", ".js")
                                if stem + ext in paths
                            ),
                            None,
                        )
                if target is None or target not in paths:
                    raise ValueError(f"Unmapped declared package entry {file} {trail} {val}")
                add(repo, group, name, file, ln, val, target, line)

    root = roots[0]
    desktop = "packages/desktop/"
    for file, subdir, suffix in [
        ("scripts/build-main.ts", "main", ".mjs"),
        ("scripts/build.ts", "preload", ".cjs"),
    ]:
        path = desktop + file
        src = (root / path).read_text()
        for m in re.finditer(
            r'(?:^\s*)(?:"([^"]+)"|(\w+)):\s*resolve\(\s*root,\s*"(src/[^"]+\.ts)"', src, re.M
        ):
            key = m[1] or m[2]
            add(
                0,
                "桌面构建入口",
                key,
                path,
                src.count("\n", 0, m.start(3)) + 1,
                "out/" + subdir + "/" + key + suffix,
                desktop + m[3],
            )
    for html, group in [
        ("packages/desktop/src/renderer/index.html", "工作台渲染"),
        ("packages/desktop/src/renderer/mimi-companion.html", "桌面 Mimi 伴随窗口"),
        ("packages/desktop/src/mobile/index.html", "手机遥控网页"),
        ("packages/web/app/index.html", "Headless 浏览器客户端"),
    ]:
        for ln, text in enumerate((root / html).read_text().splitlines(), 1):
            m = re.search(r'<script type="module" src="([^"]+)"', text)
            if m:
                source = posixpath.normpath(
                    posixpath.join(posixpath.dirname(html), m[1].lstrip("/"))
                )
                add(0, "网页入口", group, html, ln, m[1], source)
    for script, source, name in [
        (
            "scripts/build-chrome-extension.ts",
            "src/chrome-extension/service-worker.ts",
            "浏览器扩展 Service Worker",
        ),
        (
            "scripts/build-computer-use-app.ts",
            "src/main/computer-use/native/computer-use.swift",
            "macOS 电脑操控辅助进程",
        ),
    ]:
        file = desktop + script
        line = next(
            j
            for j, t in enumerate((root / file).read_text().splitlines(), 1)
            if '"' + source + '"' in t
        )
        add(0, "桌面构建入口", name, file, line, source, desktop + source)
    return rows
