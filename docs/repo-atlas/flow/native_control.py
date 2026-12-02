"""Build source-span flowcharts for the repository's four native/script grammars and NSIS macro."""

import base64
import gzip
import importlib
import json
import re
import sys
from bisect import bisect_right
from pathlib import Path
from tree_sitter import Language, Parser

LANGS = {".py": "python", ".swift": "swift", ".ps1": "powershell", ".sh": "bash"}
DEFS = {
    "function_definition",
    "function_declaration",
    "function_statement",
    "init_declaration",
    "lambda_literal",
    "lambda",
}
BLOCK = {
    "source_file",
    "module",
    "program",
    "block",
    "statements",
    "function_body",
    "compound_statement",
    "script_block",
    "statement_block",
    "statement_list",
    "script_block_body",
    "do_group",
    "else_clause",
    "else_statement",
}
IGNORE = {"comment", "multiline_comment", "shebang", "line_comment"}
PARSERS = {
    language_name: Parser(
        Language(importlib.import_module("tree_sitter_" + language_name).language())
    )
    for language_name in LANGS.values()
}


def emit(root, key, value):
    raw = gzip.compress(
        json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode(), mtime=0
    )
    (root / (key + ".js")).write_text(
        "flowReceive("
        + json.dumps(key)
        + ","
        + json.dumps(base64.b64encode(raw).decode())
        + ");\n"
    )


def compile_native(src, lang):
    raw = src.encode()
    # Tree-sitter records UTF-8 bytes. Browser ranges use UTF-16 code units.
    offsets = [0]
    u16 = 0
    lines = [0]
    for c in src:
        m = len(c.encode())
        offsets.extend([u16] * (m - 1))
        u16 += len(c.encode("utf-16-le")) // 2
        offsets.append(u16)
        if c == "\n":
            lines.append(u16)
    tree = PARSERS[lang].parse(raw)
    root = tree.root_node
    if root.has_error:
        raise ValueError("Tree-sitter could not parse " + lang)

    def text(n):
        return raw[n.start_byte : n.end_byte].decode()

    def field(n, k):
        return n.child_by_field_name(k)

    def kids(n):
        return [c for c in n.named_children if c.type not in IGNORE]

    def first(xs):
        return next(iter(xs), None)

    defs = [root]
    outer = [0]
    labels = ["模块初始化"]
    alias = [[]]
    ids = {root.id: 0}

    def discover(n, parent):
        if n.type in DEFS:
            name = field(n, "name") or first(
                c for c in kids(n) if c.type == "function_name"
            )
            i = len(defs)
            defs.append(n)
            outer.append(parent)
            ids[n.id] = i
            parent = i
            labels.append(
                text(name)
                if name
                else ("init" if n.type == "init_declaration" else "闭包")
            )
            off = offsets[name.start_byte] if name else None
            ln = bisect_right(lines, off) if name else 0
            alias.append([[ln, off - lines[ln - 1] + 1]] if name else [])
        for c in kids(n):
            discover(c, parent)

    for c in kids(root):
        discover(c, 0)
    out = []
    for idx, fn in enumerate(defs):
        nodes = []
        edges = []

        def add(k, n, title="", point=None, target=None):
            a, b = offsets[n.start_byte], offsets[n.end_byte]
            if point is not None:
                a = b = point
            nodes.append([k, a, b, title, target])
            return len(nodes) - 1

        def link(a, b, label=""):
            edges.append([a, b, label])

        done = add("end", fn, "完成", offsets[fn.end_byte])
        fail = add("error", fn, "异常离开", offsets[fn.end_byte])

        def seq(seq_nodes, nxt, env):
            for n in reversed(seq_nodes):
                nxt = stmt(n, nxt, env)
            return nxt

        def expr(n, nxt, env):
            if not n:
                return nxt
            if n.id in ids and n.id != fn.id:
                a = add("callback", n, "定义 " + labels[ids[n.id]], target=[ids[n.id]])
                link(a, nxt)
                return a
            children = kids(n)
            if n.type in {
                "call",
                "call_expression",
                "command",
                "invokation_expression",
            }:
                target = (
                    field(n, "function")
                    or field(n, "name")
                    or field(n, "command_name")
                    or first(children)
                )
                title = text(target)[:120] if target else n.type
                a = add("call", n, title)
                link(a, nxt)
                if "trap" in env:
                    link(a, env["trap"], "可能抛错")
                nxt = a
            for child in reversed(children):
                nxt = expr(child, nxt, env)
            return nxt

        def stmt(n, nxt, env):
            if not n:
                return nxt
            t = n.type
            ch = kids(n)
            if n.id in ids and n.id != fn.id:
                a = add("callback", n, "定义 " + labels[ids[n.id]], target=[ids[n.id]])
                link(a, nxt)
                return a
            if t in BLOCK:
                return seq(ch, nxt, env)
            if t in {"if_statement", "elif_clause", "elseif_clause", "guard_statement"}:
                cond = field(n, "condition") or first(ch)
                if not cond:
                    return nxt
                a = add("condition", cond, "guard" if t == "guard_statement" else "if")
                yes = field(n, "consequence") or first(
                    c
                    for c in ch
                    if c.type in {"block", "statements", "statement_block"}
                )
                alts = [
                    c
                    for c in ch
                    if c.type
                    in {
                        "else_clause",
                        "elif_clause",
                        "elseif_clause",
                        "else_statement",
                        "if_statement",
                    }
                ]
                if (
                    lang == "swift"
                    and len([c for c in ch if c.type == "statements"]) > 1
                ):
                    alts.append([c for c in ch if c.type == "statements"][-1])
                no = nxt
                for alt in reversed(alts):
                    no = stmt(alt, no, env)
                if lang == "bash":
                    body = [
                        c for c in ch if c.start_byte >= cond.end_byte and c not in alts
                    ]
                    branch = seq(body, nxt, env)
                else:
                    branch = stmt(yes, nxt, env)
                if t == "guard_statement":
                    link(a, nxt, "通过")
                    link(a, branch, "失败")
                else:
                    link(a, branch, "是")
                    link(a, no, "否")
                return a
            if t in {
                "for_statement",
                "for_in_statement",
                "foreach_statement",
                "while_statement",
                "until_statement",
            }:
                cond = (
                    field(n, "condition")
                    or field(n, "collection")
                    or field(n, "right")
                    or field(n, "value")
                    or n
                )
                gate = add("loop", cond, "循环条件 / 下一项")
                body = field(n, "body") or first(
                    c
                    for c in ch
                    if c.type in {"statements", "block", "statement_block", "do_group"}
                )
                other = first(c for c in ch if c.type == "else_clause")
                link(
                    gate,
                    stmt(body, gate, {**env, "break": nxt, "continue": gate}),
                    "进入",
                )
                link(gate, stmt(other, nxt, env), "退出")
                return gate
            if t in {"switch_statement", "case_statement"}:
                selector = field(n, "expr") or field(n, "value") or n
                gate = add("switch", selector, "选择分支")
                arms = [c for c in ch if c.type in {"case_item", "switch_entry"}]
                if not arms:
                    link(gate, nxt, "执行选择语句")
                    return gate
                has_default = False
                for arm in arms:
                    sub = kids(arm)
                    body = first(c for c in sub if c.type == "statements")
                    pattern = first(sub)
                    title = text(pattern)[:100] if pattern else "case"
                    has_default |= title in {"default", "*"}
                    content = stmt(body, nxt, env) if body else seq(sub[1:], nxt, env)
                    link(gate, content, title)
                if not has_default:
                    link(gate, nxt, "其余条件")
                return gate
            control = (
                text(n).split(maxsplit=1)[0].lower()
                if t
                in {
                    "return_statement",
                    "raise_statement",
                    "throw_statement",
                    "break_statement",
                    "continue_statement",
                    "control_transfer_statement",
                    "flow_control_statement",
                    "command",
                }
                else ""
            )
            kind = {
                "return": "return",
                "throw": "throw",
                "raise": "throw",
                "break": "break",
                "continue": "continue",
            }.get(control)
            if kind and (lang != "bash" or control in {"return", "break", "continue"}):
                a = add(kind, n)
                link(a, env.get(kind, fail))
                for child in reversed(ch):
                    a = expr(child, a, env)
                return a
            if t in {"try_statement", "do_statement"}:
                block = field(n, "body") or first(
                    c
                    for c in ch
                    if c.type in {"statements", "statement_block", "block"}
                )
                catches = []
                for c in ch:
                    if c.type in {"except_clause", "catch_block"}:
                        catches.append(c)
                    elif c.type == "catch_clauses":
                        catches.extend(kids(c))
                cleanup = first(c for c in ch if c.type == "finally_clause")
                clean_body = first(kids(cleanup)) if cleanup else None
                cached = {}

                def through(dest):
                    if not clean_body:
                        return dest
                    if dest not in cached:
                        gate = add(
                            "finally",
                            clean_body,
                            "进入 finally",
                            offsets[clean_body.start_byte],
                        )
                        cached[dest] = gate
                        link(gate, stmt(clean_body, dest, env))
                    return cached[dest]

                inner = {k: through(v) for k, v in env.items() if k != "trap"}
                trap = inner["throw"]
                inner["trap"] = trap
                ok = through(nxt)
                for c in reversed(catches):
                    sub = kids(c)
                    body = first(
                        v
                        for v in sub
                        if v.type in {"block", "statements", "statement_block"}
                    )
                    gate = add("catch", c, "捕获异常", offsets[c.start_byte])
                    link(gate, stmt(body, ok, inner), "匹配")
                    pattern = (
                        field(c, "value")
                        or field(c, "error")
                        or first(
                            v
                            for v in sub
                            if v.type in {"catch_type_list", "catch_type"}
                        )
                    )
                    if pattern:
                        link(gate, trap, "不匹配")
                    trap = gate
                other = first(c for c in ch if c.type == "else_clause")
                return stmt(
                    block,
                    stmt(other, ok, inner),
                    {**inner, "trap": trap, "throw": trap},
                )
            if lang == "bash" and t == "list" and len(ch) == 2:
                op = raw[ch[0].end_byte : ch[1].start_byte].strip()
                if op in (b"&&", b"||"):
                    gate = add("condition", ch[0], "检查退出状态")
                    link(gate, stmt(ch[1], nxt, env), "成功" if op == b"&&" else "失败")
                    link(gate, nxt, "失败" if op == b"&&" else "成功")
                    return stmt(ch[0], gate, env)
            if t in {"class_declaration", "class_definition", "decorated_definition"}:
                a = add("step", n, "定义 " + text(n).splitlines()[0][:80])
                link(a, nxt)
                return a
            if t == "command":
                return expr(n, nxt, env)
            a = add("step", n)
            link(a, nxt)
            return expr(n, a, env)

        body = field(fn, "body") or first(
            c for c in kids(fn) if c.type in {"script_block", "statements"}
        )
        start = stmt(
            root if idx == 0 else body,
            done,
            {"return": done, "throw": fail, "break": fail, "continue": fail},
        )
        begin = add("entry", fn, labels[idx], offsets[fn.start_byte])
        link(begin, start)
        info = [
            labels[idx],
            offsets[fn.start_byte],
            offsets[fn.end_byte],
            alias[idx],
            outer[idx],
        ]
        out.append([info, nodes, edges, begin])
    return lines, out


def main(work, output):
    root = output / "flow-data"
    counts = dict(files=0, bodies=0, nodes=0, edges=0)
    for r, repo in enumerate(("codeshell", "codeshell-services")):
        catalog = []
        base = work / repo
        for f, (name, _, __, kind) in enumerate(
            json.loads(gzip.decompress((base / "index/inventory.gz").read_bytes()))
        ):
            if kind != "其他代码":
                continue
            path = base / "snapshot" / name
            src = path.read_bytes().decode()
            if path.suffix == ".nsh":
                lines = [0] + [m.end() for m in re.finditer("\n", src)]
                a = src.index("SetOutPath")
                b = src.index("\n", a)
                m = src.index("!macro customUnInit")
                functions = [
                    [
                        ["模块初始化", 0, len(src), [], 0],
                        [
                            ["entry", 0, 0, "模块初始化", None],
                            ["callback", m, b, "定义 customUnInit", [1]],
                            ["end", len(src), len(src), "完成", None],
                        ],
                        [[0, 1, ""], [1, 2, ""]],
                        0,
                    ],
                    [
                        ["customUnInit", m, len(src), [], 0],
                        [
                            ["entry", m, m, "customUnInit", None],
                            ["step", a, b, "", None],
                            ["end", b, b, "完成", None],
                        ],
                        [[0, 1, ""], [1, 2, ""]],
                        0,
                    ],
                ]
            else:
                lines, functions = compile_native(src, LANGS[path.suffix])
            for j, (info, n, e, entry) in enumerate(functions):
                catalog.append([f, j, *info])
                counts["nodes"] += len(n)
                counts["edges"] += len(e)
            emit(root, f"g{r}-{f}", [src, lines, [g[1:] for g in functions]])
            counts["files"] += 1
            counts["bodies"] += len(functions)
        emit(root, "native-functions" + str(r), catalog)
    (root / "native-counts.json").write_text(json.dumps(counts))
    print(counts)


if __name__ == "__main__":
    main(*map(Path, sys.argv[1:]))
