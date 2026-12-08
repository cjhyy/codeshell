"""Resolve service workspace imports against their lockfile and a same-version source tag."""

import json
import posixpath
from functools import lru_cache
from prepare import HERE, git

RELEASES = {"0.10.1": "e0152845d6d87d666c3566cc7da0d3de7610a745"}


def locked_entries(roots, paths, imports, json_fields):
    repo = HERE.parents[2]
    lock = (roots[1] / "package-lock.json").read_text()
    nodes = json.loads(lock)["packages"]
    lock_lines = {
        trail[1]: (ln, value)
        for ln, col, end, trail, value in json_fields(lock)
        if len(trail) == 3 and trail[0] == "packages" and trail[-1] == "version"
    }

    @lru_cache(maxsize=None)
    def manifest(package, rev):
        listing = git(repo, "ls-tree", "--name-only", rev + ":packages").decode().splitlines()
        for folder in listing:
            file = "packages/" + folder + "/package.json"
            raw = git(repo, "show", rev + ":" + file).decode()
            data = json.loads(raw)
            if data.get("name") == package:
                return file, raw, data
        return None

    result = {}
    for spec, uses in sorted(imports.items()):
        pkg = "/".join(spec.split("/")[:2])
        key = "node_modules/" + pkg
        version = nodes.get(key, {}).get("version")
        rev = RELEASES.get(version)
        if not rev:
            continue
        m = manifest(pkg, rev)
        if not m:
            continue
        path, raw, data = m
        if data["version"] != version:
            raise ValueError("Mismatched release manifest: " + pkg)
        sub = "." + spec[len(pkg) :]
        exports = data.get("exports", {}).get(sub)
        entry = exports if isinstance(exports, str) else (exports or {}).get("import")
        if not entry and sub == ".":
            entry = data.get("main")
        if not entry:
            continue
        from_file = posixpath.normpath(posixpath.join(posixpath.dirname(path), entry))
        tree = set(
            git(repo, "ls-tree", "-r", "--name-only", rev, "--", posixpath.dirname(path))
            .decode()
            .splitlines()
        )
        source = from_file.replace("/dist/", "/src/")
        candidates = (
            [source[:-3] + ".ts", source[:-3] + ".tsx", source]
            if source.endswith(".js")
            else [source]
        )
        target = next((p for p in candidates if p in tree), None)
        if not target:
            continue
        line = next(
            (
                ln
                for ln, _, _, trail, val in json_fields(raw)
                if val == entry and trail[:2] == ("exports", sub)
            ),
            1,
        )
        result[spec] = dict(
            package=pkg,
            version=version,
            rev=rev,
            path=target,
            manifest=path,
            line=line,
            output=entry,
            source=git(repo, "show", rev + ":" + target).decode(),
            lockLine=lock_lines[key][0],
            uses=uses,
            current=paths[0].get(target),
        )
    return result
