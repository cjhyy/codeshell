"""Join flow steps using explicit registries, handlers and literal Electron contracts."""

import base64
import gzip
import json
import re
from collections import defaultdict
from pathlib import Path


def enrich(stories, links, files, ids, roots, atlas, work, catalog, at, node, scene):
    def step(key, title, src, kind="step"):
        s = stories[key]
        r, f, line_number, *_ = src
        s["n"].append(
            dict(
                t=title,
                s=src,
                k=kind,
                code=(roots[r] / files[r][f])
                .read_text()
                .splitlines()[line_number - 1]
                .strip()[:180],
            )
        )
        return len(s["n"]) - 1

    for edge in stories["cloud"]["e"]:
        if edge[:2] == [9, 10]:
            edge[2:] = ["对照主仓实现", "ref"]
    desktop = "packages/desktop/src/main/pet/pet-dispatch-service.ts"
    m = stories["mimi"]
    decision = step(
        "mimi",
        "模型是否使用外部运行时？",
        at(desktop, "if (parseExternalRuntimeModelKey(model))", 1096),
        "condition",
    )
    ready = step(
        "mimi",
        "外部运行时已装配？",
        at(desktop, "if (!this.options.externalRuntime)", 1096),
        "condition",
    )
    failed = step(
        "mimi",
        "报告外部 provider 不可用",
        at(desktop, "不可用，请检查安装", 1096),
        "error",
    )
    condition = step(
        "mimi",
        "消息是 /clear？",
        at(desktop, 'if (command.message.trim().toLowerCase() === "/clear")'),
        "condition",
    )
    m["e"] = [e for e in m["e"] if e[:2] not in ([9, 10], [9, 11], [10, 12], [10, 13])]
    m["e"] += [
        [9, condition, "聊天命令"],
        [condition, 10, "否"],
        [condition, 11, "是"],
        [10, decision, "选择模型"],
        [decision, 12, "否"],
        [decision, ready, "是"],
        [ready, 13, "是"],
        [ready, failed, "否"],
    ]
    m["xy"] = [
        [0, 0],
        [1, 0],
        [2, 0],
        [3, 0],
        [2, 1],
        [3, 1],
        [4, 0.55],
        [5, 0.55],
        [6, 0],
        [6, 1.45],
        [4, 2.18],
        [5, 3.35],
        [2, 2.18],
        [2, 3.4],
        [1, 2.18],
        [0, 2.18],
        [1, 4.65],
        [0, 4.05],
        [3, 2.18],
        [3, 3.4],
        [4, 3.4],
        [5, 2.18],
    ]
    ipc = "packages/desktop/src/main/pet/pet-ipc.ts"
    result = step(
        "mimi", "Host 收到本轮结果", at(desktop, "if (!response.ok)", 1976), "condition"
    )
    ipcend = step("mimi", "IPC 返回调度结果", at(ipc, "return result;", 480), "return")
    balloon = step(
        "mimi",
        "气泡结束待发送状态",
        at(
            "packages/desktop/src/renderer/pet/PetDesktopWindow.tsx",
            "pending: false",
            252,
        ),
        "end",
    )
    workbench = step(
        "mimi",
        "工作台核销发送状态",
        at(
            "packages/desktop/src/renderer/pet/PetStateProvider.tsx",
            "pendingChatRequestsRef.current.delete",
            209,
        ),
        "end",
    )
    receipt = step(
        "mimi",
        "广播 Host 动作回执",
        at(ipc, "window.webContents.send(PET_CHAT_EVENT_CHANNEL, receiptEvent)"),
        "storage",
    )
    m["xy"] += [[2, 4.4], [3, 5.45], [4, 5.45], [3, 6.45], [1, 5.55]]
    m["e"] += [
        [13, result, "外部返回"],
        [14, result, "原生完成"],
        [result, ipcend, "完成调度"],
        [result, receipt, "产生动作回执时"],
        [receipt, 16, "窗口订阅"],
        [ipcend, balloon, "气泡发起"],
        [ipcend, workbench, "工作台发起"],
    ]
    for j in (12, 13):
        m["n"][j]["k"] = "call"
    err = step(
        "mimi",
        "向发送端返回运行错误",
        at(desktop, 'code: "worker-error", message: response.message', 1976),
        "error",
    )
    m["xy"].append([2, 6.45])
    m["e"] += [[result, err, "运行失败"], [err, ipcend, "错误结果"]]
    o = stories["overview"]["n"]
    o[2]["s"] = m["n"][decision]["s"]
    http_nodes = stories["http-request"]["n"]
    o[14] = dict(http_nodes[19], t="请求环境信息？", drill="http-request")
    o[15] = dict(http_nodes[20], t="返回环境信息", drill="http-request")
    o.append(dict(http_nodes[21], t="尝试业务处理器", drill="http-request"))
    stories["overview"]["xy"].append([5, 4])
    stories["overview"]["e"].append([14, len(o) - 1, "其他 API"])
    for edge in stories["overview"]["e"]:
        if edge[:2] == [14, 15]:
            edge[2] = "是"
    for link in links:
        if link[0] == "overview" and link[1] == 14:
            link[3] = 19
    links.append(["overview", len(o) - 1, "http-request", 21, "展开该流程"])
    o[3]["k"] = "call"
    o[8]["ex"] = "带 clientMessageId 时，外部运行时在返回前写入回执。"
    o[16]["k"] = "step"
    hh = "packages/server/src/serve/headless-server.ts"
    h = stories["http-request"]

    def add(title, marker, kind="step", after=800):
        return step("http-request", title, at(hh, marker, after), kind)

    # Distinguish both serveStatic call sites and every exit of the authentication gate.
    h["n"][10]["s"] = at(hh, "await serveStatic(req, res)", 886)
    o[17]["s"] = h["n"][10]["s"]
    gate = add("口令检查已处理响应", "if (!passcode.gate", "end")
    public = add("公开处理器已响应，或连接已关闭", "links?.handlePublic", "end")
    closed = add("服务关闭或响应已销毁", "if (closing || res.destroyed) return", "end")
    method = add(
        "静态请求是 GET 或 HEAD？",
        'if (req.method !== "GET" && req.method !== "HEAD")',
        "condition",
        874,
    )
    deny = add("返回 405", "hubJson(res, 405", "end", 874)
    stat = add("返回公共静态页面", "await serveStatic(req, res)", "end", 875)
    discard = add("删除草稿附件，返回 204", "await uploads!.discard", "end")
    accepted = add("业务处理器已响应", "if (await configuration!.handle", "end")
    h["e"] += [
        [9, gate, "未通过"],
        [11, public, "已处理或关闭"],
        [12, method, "否"],
        [13, closed, "连接已关闭"],
        [method, deny, "否"],
        [method, stat, "是"],
        [22, discard, "DELETE 上传"],
        [21, accepted, "已处理"],
    ]
    h["xy"] = [
        [0, 0],
        [1, 0],
        [1, 1],
        [2, 0],
        [3, 0],
        [3, 1],
        [4, 0],
        [4, 1],
        [5, 0],
        [6, 0],
        [7, 0],
        [5, 2],
        [4, 2],
        [3, 2],
        [2, 2],
        [2, 3],
        [1, 2],
        [1, 3],
        [0, 2],
        [0, 4],
        [0, 5],
        [1, 4],
        [2, 4],
        [3, 4],
        [3, 5],
        [0, 1],
        [6, 1],
        [5, 3],
        [3, 3],
        [4, 4],
        [4, 5],
        [5, 4],
        [2, 5],
        [1, 5],
    ]
    h["n"][21]["t"] = "按顺序匹配业务处理器"

    def ws(title, needle, after=900, kind="step"):
        return node(title, at(hh, needle, after), kind)

    socket = [
        ws("收到 WebSocket 升级", "const upgrade =", 800, "entry"),
        ws(
            "服务关闭或连接已断开？",
            "if (closing || socket.destroyed)",
            901,
            "condition",
        ),
        ws("销毁连接", "socket.destroy()", 902, "end"),
        ws("验证会话、来源或口令", "const allowed ="),
        ws("匹配 /ws 且获准？", 'pathname !== "/ws"', 900, "condition"),
        ws("拒绝升级", "401 Unauthorized", 900, "end"),
        ws("标签数达到限制？", "if (tabs.size", 900, "condition"),
        ws("返回繁忙状态", "429 Too Many Requests", 900, "end"),
        ws("完成握手、登记连接", "wss.handleUpgrade"),
        ws("Hub 推送 hello 与审批快照", '"serve/hello"'),
        ws("连接接收消息", 'ws.on("message"', 900, "entry"),
        ws("同一连接依次处理消息", "then(() => handleMessage(data))"),
        ws("检查连接、认证和帧", "const handleMessage ="),
        ws("解析 JSON-RPC", "parsed = JSON.parse"),
        ws("校验协议版本", 'parsed.jsonrpc !== "2.0"', 900, "condition"),
        ws("丢弃无效帧", '"not jsonrpc"', 900, "end"),
        ws("由 Host 处理会话读取？", "if (hostReply)", 900, "condition"),
        ws("Host 直接回包", '"host-session-query"', 900, "end"),
        ws("应用请求策略", "if (policyReply)", 900, "condition"),
        ws("返回策略结果", '"request-policy"', 900, "end"),
        ws("登记请求与原标签页", "pendingWorkerResponses.set", 1000),
        ws("建立或复用 worker", "bridge.ensureWorker"),
        ws("提交 worker 帧", "bridge.injectWorkerMessage"),
        ws(
            "收到 worker 回复，找回原请求",
            "const route = pendingWorkerResponses.get",
            525,
        ),
        ws("恢复原请求 ID 并回包", '"worker-response"', 525, "end"),
    ]
    ws_edges = [
        [0, 1, ""],
        [1, 2, "是"],
        [1, 3, "否"],
        [3, 4, ""],
        [4, 5, "否"],
        [4, 6, "是"],
        [6, 7, "是"],
        [6, 8, "否"],
        [8, 9, "Hub 模式"],
        [8, 10, "注册监听", "ref"],
        [10, 11, "收到帧"],
        [11, 12, ""],
        [12, 13, "检查通过"],
        [13, 14, "解析成功"],
        [14, 15, "无效"],
        [14, 16, "普通请求"],
        [16, 17, "是"],
        [16, 18, "否"],
        [18, 19, "有策略响应"],
        [18, 20, "需转交且有 ID"],
        [20, 21, "准备成功"],
        [21, 22, "worker 可用"],
        [22, 23, "收到响应"],
        [23, 24, "路由存在"],
    ]
    scene(
        "ws-request",
        "WebSocket 如何把请求送入 worker 并回到原标签页",
        "运行路径",
        socket,
        ws_edges,
    )
    links.append(["server", 6, "ws-request", 0, "升级连接"])
    links.append(["ws-request", 22, "engine", 0, "worker 分派 RPC"])
    # One node per awaited handler. The return on true is short-circuiting.
    chain = [
        ("配置", "configuration"),
        ("Link", "links"),
        ("面板", "panels"),
        ("技能", "skills"),
        ("MCP", "mcp"),
        ("会话管理", "sessionManagement"),
        ("工作区文件", "files"),
        ("模型跟踪", "modelTraces"),
    ]
    sn = [
        node(
            title + " 处理本请求？",
            at(hh, "if (await " + variable + "!.handle", 848),
            "condition",
        )
        for title, variable in chain
    ]
    sn += [
        node(
            "完成响应，退出 handleHttp",
            at(hh, "if (await configuration!.handle", 848),
            "end",
        ),
        node("继续匹配上传路由", at(hh, "const upload =", 848)),
    ]
    edges = [[i, 8, "已处理"] for i in range(8)] + [
        [i, i + 1 if i < 7 else 9, "未处理"] for i in range(8)
    ]
    scene("http-handlers", "Hub 依次询问八个业务处理器", "运行路径", sn, edges)
    links.append(["http-request", 21, "http-handlers", 0, "处理器顺序"])
    links[:] = [
        e
        for e in links
        if e[:3] != ["hub", 6, "http-request"] and e[:3] != ["mimi", 9, "delegate"]
    ]
    links.append(["hub", 6, "http-handlers", 5, "会话管理请求"])
    links.append(["delegate", 6, "engine", 2, "原生 worker 接纳"])
    for e in links:
        if e[0] == "overview" and e[1] == 2:
            e[3] = decision
    # Attach the reviewed two-entry Mimi sequence at the actual dispatch step.
    root = Path(__file__).parent
    spec = json.loads((root / "workflow.json").read_text())
    anchors = json.loads((root / "workflow-sources.json").read_text())["anchors"]
    indices = {n["id"]: i for i, n in enumerate(spec["nodes"])}
    seq = [
        node(
            n["label"],
            [0, ids[0][anchors[n["id"]]["path"]], anchors[n["id"]]["line"], 1],
            "entry" if n["id"] in ["bubble", "main"] else "step",
            n["sublabel"],
        )
        for n in spec["nodes"]
    ]
    scene(
        "mimi-routing",
        spec["meta"]["title"],
        "运行路径",
        seq,
        [
            [
                indices[e["from"]],
                indices[e["to"]],
                ({"native": "原生", "external": "外部"}.get(e["to"], "")),
            ]
            for e in spec["edges"]
        ],
    )
    links.append(["external-mimi", 12, "mimi", result, "交还本轮结果"])
    links.append(["mimi", 14, "engine", 2, "继续看原生执行"])
    links.append(["mimi", result, "delegate", 2, "产生委派时"])
    links.append(["mimi", 6, "mimi-routing", 2, "两个窗口在此汇合"])

    for j, surface in enumerate(catalog["surfaces"]):
        s = stories["ui-" + str(j)]
        links.append(["desktop", 8, s["id"], 0, "进入 " + surface["key"]])
        top = s["n"][-1]
        if surface.get("components"):
            for name, site, d, line_number in surface["components"][1:]:
                child = step(s["id"], "渲染 " + name, [0, d, line_number, 1], "call")
                parent = next(
                    i for i, n in enumerate(s["n"]) if n["t"] == "进入渲染分支"
                )
                s["e"].append([parent, child, "分支内组件"])
        else:
            f = surface["target"]
            index = json.loads(
                gzip.decompress(
                    (work / "codeshell/index" / (str(f) + ".gz")).read_bytes()
                )
            )
            decl = next(
                (
                    v
                    for v in index["declarations"]
                    if index["names"][v[-1]] == surface["component"]
                    and v[3] in ("Function", "Variable", "Class")
                ),
                None,
            )
            if decl:
                top["s"] = [0, f, decl[0], decl[1]]
        if "enabled" in surface:
            f, line_number = surface["register"]
            src = (roots[0] / files[0][f]).read_text().splitlines()
            p = next(
                (
                    n
                    for n in range(line_number, min(len(src), line_number + 55))
                    if src[n].strip().startswith("enabled: ")
                ),
                None,
            )
            if p is not None:
                g = step(
                    s["id"],
                    "面板可用？ " + surface["enabled"],
                    [0, f, p + 1, 1],
                    "condition",
                )
                reg = next(
                    i for i, n in enumerate(s["n"]) if n["t"].startswith("登记 ")
                )
                for edge in s["e"]:
                    if edge[0] == reg:
                        edge[0] = g
                        edge[2] = "可用"
                s["e"].append([reg, g, "显示前"])
                end = step(s["id"], "隐藏此面板", [0, f, p + 1, 1], "end")
                s["e"].append([g, end, "不可用"])
    roots_for_tools = {"Coding 工具": 4, "Mimi 工具": 5, "Core 内置工具": 8}
    for j, (kind, name, _, _) in enumerate(catalog["features"]):
        s = stories["tool-" + str(j)]
        entry = next(
            (
                i
                for i, n in enumerate(s["n"])
                if n["t"] in ["装载", "注册到 TUI", "并入核心命令组"]
            ),
            0,
        )
        if kind in roots_for_tools:
            links.append(
                ["capability", roots_for_tools[kind], s["id"], entry, "装配 " + name]
            )
        if "命令" in kind:
            links.append(["tooling", 5, s["id"], entry, "注册 " + name])

    # A literal sender is paired only with handlers of the matching Electron direction.
    # Files containing tests and fixtures cannot contribute production IPC edges.
    def ipc_roles(expr):
        expr = re.sub(r"\s+", "", expr).replace("?.", ".")
        for method, role in [
            ("ipcRenderer.invoke", "invoke"),
            ("ipcMain.handle", "handle"),
            ("ipcRenderer.send", "send"),
            ("ipcMain.on", "listen"),
            ("ipcMain.once", "listen"),
            ("webContents.send", "broadcast"),
            ("ipcRenderer.on", "receive"),
            ("ipcRenderer.once", "receive"),
        ]:
            if expr == method or expr.endswith("." + method):
                return role

    raw = (atlas / "data/sites0.js").read_text()
    sites = json.loads(
        gzip.decompress(
            base64.b64decode(
                json.loads(raw[raw.index("(") + 1 : raw.rindex(")")])["sites0"]
            )
        )
    )
    buckets = defaultdict(list)
    for kind, key, f, line_number, expr, fixed in sites:
        path = files[0][f]
        role = ipc_roles(expr)
        if (
            kind == "Electron IPC"
            and fixed
            and role
            and path.startswith("packages/desktop/src/")
            and not re.search(
                r"(^|/)(__tests__|__fixtures__|tests?)/|\.(?:test|spec)\.", path
            )
        ):
            buckets[key].append((role, f, line_number))
    roles = {
        "invoke": "Renderer 发起请求",
        "handle": "Main 处理请求",
        "send": "Renderer 发送事件",
        "listen": "Main 接收事件",
        "broadcast": "Main 广播事件",
        "receive": "Renderer 接收事件",
    }
    for key, bindings in sorted(buckets.items()):
        pairs = [
            (i, j)
            for i, (a, _, _) in enumerate(bindings)
            for j, (b, _, _) in enumerate(bindings)
            if (a, b)
            in [("invoke", "handle"), ("send", "listen"), ("broadcast", "receive")]
        ]
        if not pairs:
            continue
        used = sorted(set(n for pair in pairs for n in pair))
        remap = {n: i for i, n in enumerate(used)}
        ns = [
            node(
                roles[bindings[i][0]],
                [0, bindings[i][1], bindings[i][2], 1],
                "entry"
                if bindings[i][0] in ("invoke", "send", "broadcast")
                else "call",
                key,
            )
            for i in used
        ]
        es = [[remap[i], remap[j], "按通道派发"] for i, j in pairs]
        sid = "ipc-" + str(len([s for s in stories if s.startswith("ipc-")]))
        scene(sid, key, "Electron 跨进程调用", ns, es)
        if key == "pet:dispatch":
            links.append(["mimi", 6, sid, remap[pairs[0][0]], "IPC 两端"])
    # Preserve every exact runtime source anchor shared by two levels as a drill-down.
    by_file = defaultdict(list)
    for s in list(stories.values()):
        if s["g"] != "运行路径":
            continue
        for j, n in enumerate(s["n"]):
            by_file[tuple(n["s"][:3])].append((s["id"], j))
    existing = {tuple(e[:4]) for e in links}
    for s in list(stories.values()):
        if s["g"] in ("运行路径", "总览"):
            continue
        for i, n in enumerate(s["n"]):
            for a, j in by_file.get(tuple(n["s"][:3]), []):
                point = (a, j, s["id"], i)
                if point not in existing:
                    existing.add(point)
                    links.append([*point, "同一源码步骤"])
