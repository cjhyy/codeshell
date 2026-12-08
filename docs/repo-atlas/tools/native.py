"""Supplement the JS compiler graph with Python ASTs and macOS Swift source positions."""

import ast
import re
import shutil
import subprocess
from pathlib import PurePosixPath


def utf16(text):
    return len(text.encode("utf-16-le")) // 2


def column(line, byte_offset):
    return 1 + utf16(line.encode()[:byte_offset].decode(errors="ignore"))


def python_detail(file, source, file_id, ids):
    tree = ast.parse(source, filename=file)
    lines = source.splitlines()
    names = []
    interned = {}
    decl = []
    refs = []
    calls = []
    blocks = []
    mods = []
    scope_for = {}
    owner = {None: None}
    bindings = {}
    special = {}

    def intern(name):
        if name not in interned:
            interned[name] = len(names)
            names.append(name)
        return interned[name]

    def declare(scope, name, node, byte_offset=None, kind=None):
        ln = node.lineno
        col = column(lines[ln - 1], byte_offset if byte_offset is not None else node.col_offset)
        loc = (ln, col)
        bindings.setdefault((scope, name), set()).add(loc)
        decl.append([ln, col, node.end_lineno, kind or type(node).__name__, intern(name)])

    def locate(scope, node):
        scope_for[node] = scope
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            ln = lines[node.lineno - 1]
            start = ln.index(
                node.name, ln.index("class " if isinstance(node, ast.ClassDef) else "def ") + 4
            )
            declare(scope, node.name, node, len(ln[:start].encode()))
            owner[node] = scope
            # Function defaults/decorators are evaluated in the surrounding scope.
            for decorator in node.decorator_list:
                locate(scope, decorator)
            if isinstance(node, ast.ClassDef):
                for expr in node.bases + node.keywords:
                    locate(scope, expr)
            else:
                for expr in [*node.args.defaults, *node.args.kw_defaults, node.returns]:
                    if expr:
                        locate(scope, expr)
                for arg in [
                    *node.args.posonlyargs,
                    *node.args.args,
                    *node.args.kwonlyargs,
                    node.args.vararg,
                    node.args.kwarg,
                ]:
                    if arg:
                        declare(node, arg.arg, arg)
                        scope_for[arg] = node
            for stmt in node.body:
                locate(node, stmt)
            return
        if isinstance(
            node, (ast.Lambda, ast.ListComp, ast.DictComp, ast.SetComp, ast.GeneratorExp)
        ):
            owner[node] = scope
            scope = node
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            declare(scope, node.id, node)
        if isinstance(node, (ast.Global, ast.Nonlocal)):
            special.setdefault(scope, set()).update(node.names)
        for child in ast.iter_child_nodes(node):
            locate(scope, child)

    locate(None, tree)

    def resolve(scope, name):
        while True:
            if name in special.get(scope, ()):
                return [-1, 0, 0]
            hits = bindings.get((scope, name))
            if hits:
                # Multiple assignments have multiple source sites; retain ambiguity.
                return [file_id, *next(iter(hits))] if len(hits) == 1 else [-1, 0, 0]
            if scope is None:
                return [-1, 0, 0]
            scope = owner[scope]
            if isinstance(scope, ast.ClassDef):
                scope = owner[scope]

    parent = {c: n for n in ast.walk(tree) for c in ast.iter_child_nodes(n)}

    def visit(n, up=-1):
        if hasattr(n, "lineno"):
            line = n.lineno
            col = column(lines[line - 1], n.col_offset)
            scope = scope_for.get(n)
            if isinstance(n, (ast.Import, ast.ImportFrom)):
                imports = (
                    [n.module or ""] if isinstance(n, ast.ImportFrom) else [a.name for a in n.names]
                )
                for spec in imports:
                    local = PurePosixPath(file).parent / (spec.replace(".", "/") + ".py")
                    mods.append([line, "Python import", spec, ids.get(str(local), -1)])
            if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load):
                iscall = isinstance(parent.get(n), ast.Call) and parent[n].func is n
                refs.append(
                    [line, col, "调用" if iscall else "引用", intern(n.id), *resolve(scope, n.id)]
                )
            if isinstance(n, ast.Call):
                expr = ast.get_source_segment(source, n.func) or type(n.func).__name__
                dest = resolve(scope, n.func.id) if isinstance(n.func, ast.Name) else [-1, 0, 0]
                calls.append([line, col, "call", expr[:160], *dest])
            if isinstance(
                n,
                (
                    ast.If,
                    ast.IfExp,
                    ast.Match,
                    ast.For,
                    ast.AsyncFor,
                    ast.While,
                    ast.Try,
                    ast.ExceptHandler,
                    ast.Return,
                    ast.Yield,
                    ast.Await,
                    ast.Raise,
                    ast.With,
                    ast.Break,
                    ast.Continue,
                ),
            ):
                blocks.append([line, col, n.end_lineno, type(n).__name__, up])
                up = len(blocks) - 1
        for child in ast.iter_child_nodes(n):
            visit(child, up)

    visit(tree)
    return dict(
        names=names,
        declarations=decl,
        refs=refs,
        calls=calls,
        blocks=blocks,
        modules=mods,
        sites=[],
    )


def swift_detail(root, file, source, file_id):
    compiler = shutil.which("swiftc")
    xcrun = shutil.which("xcrun")
    if not compiler or not xcrun:
        return None
    sdk = subprocess.check_output([xcrun, "--sdk", "macosx", "--show-sdk-path"], text=True).strip()
    cmd = [compiler, "-frontend", "-dump-ast", "-sdk", sdk]
    if "@main" in source:
        cmd.append("-parse-as-library")
    proc = subprocess.run([*cmd, file], cwd=root, text=True, capture_output=True)
    if proc.returncode:
        raise RuntimeError(f"{file}: Swift source indexing failed\n" + proc.stderr[:1400])
    lines = source.splitlines()
    names = []
    interned = {}
    refs = []
    decl = []
    blocks = []
    calls = []
    modules = []
    seen = set()

    def intern(name):
        if name not in interned:
            interned[name] = len(names)
            names.append(name)
        return interned[name]

    pos = re.compile(r"location=[^\s]+?\.swift:(\d+):(\d+)")
    region = re.compile(r"range=\[[^\]]+?\.swift:(\d+):(\d+) - line:(\d+):(\d+)\]")
    dest = re.compile(r' decl="[^"]*@' + re.escape(file) + r':(\d+):(\d+)"')
    for row in proc.stdout.splitlines():
        match = re.match(r"\s*\((\w+)", row)
        if not match or re.match(r"\s*\(\w+ implicit\b", row):
            continue
        kind = match[1]
        span = region.search(row)
        loc = pos.search(row)
        if not span:
            continue
        first, rawcol, end, last = map(int, span.groups())
        ln, cc = map(int, loc.groups()) if loc else (first, rawcol)
        col = column(lines[ln - 1], cc - 1)
        cur = lines[ln - 1].encode()[cc - 1 :].decode(errors="ignore")
        name = re.match(r"[\w$]+", cur)
        if kind in {"declref_expr", "member_ref_expr", "other_constructor_ref_expr"} and name:
            key = (ln, col, name[0])
            if key in seen:
                continue
            seen.add(key)
            target = dest.search(row)
            binding = [-1, 0, 0]
            if target:
                dl, dc = map(int, target.groups())
                binding = [file_id, dl, column(lines[dl - 1], dc - 1)]
            refs.append(
                [
                    ln,
                    col,
                    "调用" if "function_ref=single" in row else "引用",
                    intern(name[0]),
                    *binding,
                ]
            )
        elif kind.endswith("_decl"):
            tail = row[span.end() :]
            if kind == "import_decl":
                m = re.search(r'module="([^"]+)"', tail)
                if m:
                    modules.append([ln, "Swift import", m[1], -1])
                continue
            m = re.match(r'\s+"([^"]+)"', tail)
            if not m:
                continue
            name = m[1].split("(")[0]
            idx = lines[first - 1].find(name, max(0, rawcol - 1))
            if idx >= 0:
                decl.append([first, utf16(lines[first - 1][:idx]) + 1, end, kind, intern(name)])
        elif kind in {"call_expr", "constructor_ref_call_expr"} and name:
            calls.append([ln, col, "call", name[0], -1, 0, 0])
        elif kind in {
            "if_stmt",
            "switch_stmt",
            "case_stmt",
            "guard_stmt",
            "for_each_stmt",
            "return_stmt",
            "throw_stmt",
            "while_stmt",
            "do_catch_stmt",
            "await_expr",
        }:
            blocks.append([first, column(lines[first - 1], rawcol - 1), end, kind, -1])
    local = {(ln, col): [j, dl, dc] for ln, col, k, n, j, dl, dc in refs if j >= 0}
    for row in calls:
        row[4:] = local.get((row[0], row[1]), [-1, 0, 0])
    return dict(
        names=names,
        declarations=decl,
        refs=refs,
        calls=calls,
        blocks=blocks,
        modules=modules,
        sites=[],
    )
