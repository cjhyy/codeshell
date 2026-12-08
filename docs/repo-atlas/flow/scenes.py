"""Compose source-anchored business workflows and their deeper registration/handler paths."""

import json
import gzip
import base64
import re
import sys
from pathlib import Path
from functools import lru_cache


def generate(work, atlas):
    repos = ["codeshell", "codeshell-services"]
    roots = [work / p / "snapshot" for p in repos]
    catalog = json.loads(
        gzip.decompress(
            base64.b64decode(
                re.search(
                    'id="d-inventory">([^<]+)', (atlas / "index.html").read_text()
                )[1]
            )
        )
    )
    files = [[f[0] for f in repo["inventory"]] for repo in catalog["repos"]]
    ids = [{p: i for i, p in enumerate(tree)} for tree in files]

    @lru_cache(maxsize=256)
    def source(r, i):
        return (roots[r] / files[r][i]).read_text().splitlines()

    def at(path, needle, offset=0, r=0):
        i = ids[r][path]
        hits = [
            n for n, line in enumerate(source(r, i), 1) if n > offset and needle in line
        ]
        if not hits:
            raise ValueError((path, needle))
        return [r, i, hits[0], 1]

    def node(title, src, kind="step", note=""):
        return dict(t=title, s=src, k=kind, ex=note)

    stories = {}

    def scene(key, title, group, nodes, edges, **extra):
        for j, n in enumerate(nodes):
            r, i, line_number, *_ = n["s"]
            n["code"] = (
                source(r, i)[line_number - 1].strip()[:180] if source(r, i) else ""
            )
        s = dict(id=key, t=title, g=group, n=nodes, e=edges, **extra)
        stories[key] = s
        return s

    for case in catalog["stories"]:
        nodes = []
        edges = []
        for j, (parents, title, r, i, line_number, note, snip) in enumerate(
            case["nodes"]
        ):
            kind = "entry" if not parents else "step"
            if title in ["原生 worker", "外部运行时", "Docker 模式", "/clear 分支"]:
                kind = "branch"
            if any(t in title for t in ["持久化", "落盘", "存储", "回执"]):
                kind = "storage"
            nodes.append(node(title, [r, i, line_number, 1], kind, note))
            for before in parents:
                label = ""
                if case["key"] == "mimi":
                    label = {
                        (3, 4): "发送时",
                        (10, 12): "/clear",
                        (11, 13): "原生",
                        (11, 14): "外部",
                        (15, 16): "流事件",
                        (8, 17): "聊天事件",
                    }.get((before, j + 1), "")
                edges.append([before - 1, j, label])
        s = scene(case["key"], case["title"], "运行路径", nodes, edges)
    # Host port configuration belongs to startup. A dispatch uses the bound port.
    mimi = stories["mimi"]
    mimi["e"] = [e for e in mimi["e"] if e[:2] != [7, 8]]
    mimi["e"] += (
        [[7, 9, "派发命令"], [8, 9, "启动时绑定", "ref"]]
        if [8, 9, ""] not in mimi["e"]
        else [[7, 9, "派发命令"]]
    )
    for e in mimi["e"]:
        if e[:2] == [8, 9]:
            e[2:] = ["启动时绑定", "ref"]

    def existing(key, idx, title=None, kind=None):
        v = stories[key]["n"][idx - 1].copy()
        if title:
            v["t"] = title
        if kind:
            v["k"] = kind
        v["drill"] = key
        return v

    hh = "packages/server/src/serve/headless-server.ts"
    ph = "packages/desktop/src/main/pet/pet-dispatch-service.ts"

    def h(needle, title, kind="step", off=800):
        return node(title, at(hh, needle, off), kind)

    scene(
        "http-request",
        "一个 HTTP 请求如何得到响应",
        "运行路径",
        [
            h("void handleHttp(req, res)", "接收 HTTP 请求", "entry"),
            h("if (closing)", "服务正在关闭？", "condition"),
            h("hubJson(res, 503", "返回 503", "end"),
            h("const pathname", "解析请求路径"),
            h('pathname === "/health"', "GET /health？", "condition"),
            h('status: "ok"', "返回健康状态", "end"),
            h(
                'pathname === "/api/v1/cloud-browser/capabilities"',
                "云浏览能力探测？",
                "condition",
            ),
            h("if (req.url !== pathname)", "校验查询与方法并返回", "end"),
            h("if (hubAuth)", "使用 Hub 认证？", "condition"),
            h("if (!passcode.gate", "通过口令检查？", "condition"),
            h("await serveStatic(req, res)", "提供静态页面", "end", 875),
            h("await links?.handlePublic", "尝试公开 Link、资源和账号处理器"),
            h('if (pathname.startsWith("/api/"))', "进入 /api/？", "condition"),
            h("const session = await hubAuth.authenticate", "读取登录会话"),
            h("if (!session)", "存在有效会话？", "condition"),
            h("hubJson(res, 401", "返回 401", "end"),
            h("if (!hubAuth.isOriginAllowed", "来源获准？", "condition"),
            h("hubJson(res, 403", "返回 403", "end"),
            h("responses.track(session.id, res)", "绑定响应与会话"),
            h('pathname === "/api/v1/environment"', "GET environment？", "condition"),
            h("hubJson(res, 200, environment)", "写回环境信息", "end"),
            h("if (await configuration!.handle", "依次尝试业务处理器"),
            h("const upload =", "检查上传路由"),
            h("await uploads!.accept", "接收上传", "end"),
            h("hubJson(res, 404", "未命中，返回 404", "end", 859),
            h("void handleHttp(req, res).catch", "处理异常，返回 500", "error"),
        ],
        [
            [0, 1, ""],
            [1, 2, "是"],
            [1, 3, "否"],
            [3, 4, ""],
            [4, 5, "是"],
            [4, 6, "否"],
            [6, 7, "是"],
            [6, 8, "否"],
            [8, 9, "否"],
            [9, 10, "通过"],
            [8, 11, "是"],
            [11, 12, "尚未处理"],
            [12, 13, "是"],
            [14, 15, "否"],
            [13, 14, "连接仍有效"],
            [14, 16, "是"],
            [16, 17, "否"],
            [16, 18, "是"],
            [18, 19, ""],
            [19, 20, "是"],
            [19, 21, "否"],
            [21, 22, "全部未处理"],
            [22, 23, "PUT 上传"],
            [22, 24, "其他"],
            [0, 25, "处理失败", "error"],
        ],
    )
    # Show the two independent entrypoints in the first viewport.
    overview = [
        existing("mimi", 4, "桌宠 / 工作台发送", "entry"),
        existing("mimi", 7, "调用 pet:dispatch"),
        node("选择本轮运行时", at(ph, "private async requestRoutedRun"), "condition"),
        existing("mimi", 13, "提交 agent/run"),
        existing("engine", 3, "会话接纳并排队"),
        existing("loop", 3, "执行模型与工具循环"),
        existing("external-mimi", 5, "建立外部会话"),
        existing("external-mimi", 10, "发给 Codex / Claude"),
        existing("external-mimi", 13, "保存运行回执", "storage"),
        existing("mimi", 18, "渲染聊天行", "end"),
        existing("http-request", 1, "收到 HTTP 请求", "entry"),
        existing("http-request", 4, "解析 URL 与方法"),
        existing("http-request", 9, "Hub 或口令模式？", "condition"),
        existing("http-request", 14, "读取 Hub 登录会话"),
        existing("http-request", 22, "分派到业务处理器"),
        existing("http-request", 21, "写回 HTTP 响应", "end"),
        existing("http-request", 10, "执行口令检查"),
        existing("http-request", 11, "提供静态页面", "end"),
    ]
    overview[2]["drill"] = "mimi"
    coords = [
        [0, 1],
        [1, 1],
        [2, 1],
        [3, 0],
        [4, 0],
        [5, 0],
        [3, 2],
        [4, 2],
        [5, 2],
        [6, 1],
        [0, 4],
        [1, 4],
        [2, 4],
        [3, 3],
        [4, 3],
        [5, 3],
        [3, 5],
        [4, 5],
    ]
    scene(
        "overview",
        "CodeShell 运行总览",
        "总览",
        overview,
        [
            [0, 1, ""],
            [1, 2, "Host 派发"],
            [2, 3, "原生"],
            [3, 4, ""],
            [4, 5, ""],
            [5, 9, "流事件"],
            [2, 6, "外部"],
            [6, 7, ""],
            [7, 8, ""],
            [8, 9, "回执"],
            [10, 11, ""],
            [11, 12, "业务请求"],
            [12, 13, "Hub API"],
            [13, 14, "通过检查"],
            [14, 15, "命中端点"],
            [12, 16, "口令"],
            [16, 17, "通过"],
        ],
        xy=coords,
    )
    for j, s in enumerate(catalog["surfaces"]):

        def anchor(k):
            return [0, *s[k], 1]

        nodes = []
        edges = []

        def step(t, k):
            if k in s:
                nodes.append(node(t, anchor(k)))
                return True

        lazy = "按需" in s["style"]
        settings = "随父" in s["style"]
        if not lazy and not settings:
            step("静态引入 " + s["component"], "load")
        if "register" in s:
            step("登记 " + s["key"], "register")
        if "mode" in s:
            step("选择视图 " + s["key"], "mode")
        step("进入渲染分支", "render")
        if lazy:
            step("首次渲染时 import()", "load")
        nodes.append(
            node(
                "运行 " + s["component"],
                [0, s["target"], s.get("components", [[0, 0, 0, 1]])[0][3], 1],
                "call",
            )
        )
        edges = [[i - 1, i, ""] for i in range(1, len(nodes))]
        scene(
            "ui-" + str(j), s["key"] + " · " + s["component"], "桌面功能", nodes, edges
        )
    for j, (r, k, name, i, line_number, output, d, dl) in enumerate(
        catalog["entrypoints"]
    ):
        scene(
            "entry-" + str(j),
            name + " · " + k,
            "加载入口",
            [
                node("声明 " + name, [r, i, line_number, 1], "entry"),
                node("载入 " + output, [r, d, dl, 1], "call"),
            ],
            [[0, 1, "解析入口", "load"]],
        )
    for j, (kind, name, note, anchors) in enumerate(catalog["features"]):
        nodes = [node(label, [0, *point], "step", note) for label, point in anchors]
        roles = [a[0] for a in anchors]

        def prior(names):
            return next((roles.index(s) for s in names if s in roles), 0)

        edges = []
        if kind == "功能开关":
            edges = [[0, i, "读取配置", "ref"] for i in range(1, len(nodes))]
        else:
            start = prior(["装载", "注册到 TUI", "并入核心命令组"])
            reg = prior(["注册", "命令声明"])
            if start != reg:
                edges.append([start, reg, "接入目录", "load"])
            for i, label in enumerate(roles):
                if i in [start, reg]:
                    continue
                edges.append(
                    [
                        reg,
                        i,
                        "调用时" if label == "执行" else label,
                        "call" if label == "执行" else "ref",
                    ]
                )
        scene("tool-" + str(j), name + " · " + kind, "工具与命令", nodes, edges)
    for r, repo in enumerate(repos):
        rs = json.loads(gzip.decompress((work / repo / "index/routes.gz").read_bytes()))
        for j, (i, line_number, condition, keys, start, end) in enumerate(rs):
            name = " · ".join(keys)
            nodes = [
                node("检查请求条件", [r, i, line_number, 1], "condition", condition),
                node("进入命中分支", [r, i, start, 1], "step"),
                node(
                    "继续外层控制流",
                    [r, i, line_number, 1],
                    "continue",
                    "未命中时的下一步由外层函数决定。",
                ),
            ]
            scene(
                f"route-{r}-{j}",
                name,
                "Server 路由",
                nodes,
                [[0, 1, "条件成立"], [0, 2, "未成立"]],
                branchLines=[start, end],
            )
    links = [
        ["mimi", 12, "engine", 2, "agent/run"],
        ["mimi", 13, "external-mimi", 0, "外部会话"],
        ["engine", 4, "loop", 0, "运行引擎"],
        ["server", 5, "http-request", 0, "收到请求"],
        ["server", 9, "project", 0, "项目控制"],
        ["cloud", 1, "accounts", 0, "账号服务"],
        ["cloud", 2, "links", 0, "Link 启动"],
        ["desktop", 1, "mimi", 0, "用户点击时"],
        ["mimi", 9, "delegate", 2, "选择委派时"],
        ["hub", 6, "http-request", 21, "请求到达时"],
    ]
    for j, n in enumerate(overview):
        target = n.get("drill")
        if target:
            candidate = next(
                (i for i, k in enumerate(stories[target]["n"]) if k["s"] == n["s"]), 0
            )
            links.append(["overview", j, target, candidate, "展开该流程"])
    from enrich import enrich

    enrich(stories, links, files, ids, roots, atlas, work, catalog, at, node, scene)
    return dict(
        stories=list(stories.values()),
        links=links,
        files=files,
        revisions=[d["rev"] for d in catalog["repos"]],
    )


if __name__ == "__main__":
    work, atlas, dest = map(Path, sys.argv[1:])
    dest.write_text(
        json.dumps(generate(work, atlas), ensure_ascii=False, separators=(",", ":"))
    )
