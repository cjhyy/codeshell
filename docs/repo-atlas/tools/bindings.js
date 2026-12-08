// Inventory of source locations, grouped by contract spelling. Identical
// strings are candidates for inspection, never inferred runtime edges.
const bindingFamilies = {
  服务端路由: ["路由条件", "路由匹配", "HTTP 路径", "路径字面量"],
  "桌面 IPC": ["Electron IPC", "通道调用"],
  协议与事件: ["协议方法", "协议声明", "协议帧", "事件"],
  能力与工具: ["开关", "开关定义", "工具定义"],
  加载与装配: ["装配调用", "动态加载", "包导出", "包入口", "命令入口", "包脚本"],
};
const surfaceScopes = [
  ["all", "两个仓库"],
  ["s:packages/server/src/", "Server · 全包"],
  ["s:packages/server/src/serve/", "Serve · Headless"],
  ["s:packages/server/src/hub/", "Hub · 服务"],
  ["s:packages/server/src/project-runtime/", "项目运行时"],
  ["s:packages/server/src/mobile-remote/", "手机远控"],
  ["s:packages/server/src/desktop-web/", "Desktop Web"],
  ["s:packages/server/src/links/", "Server · Link"],
  ["s:packages/server/src/panels/", "Server · Panel"],
  ["s:packages/desktop/", "Desktop"],
  ["s:packages/core/", "Core"],
  ["s:packages/web/", "Web"],
  ["s:apps/mobile/", "原生手机"],
  ["c:apps/account-server/", "云端 · Account"],
  ["c:apps/link-server/", "云端 · Link"],
  ["c:apps/device-relay/", "云端 · Device Relay"],
  ["c:apps/cloud-control/", "云端 · Cloud Control"],
];
async function bindingsPage(params) {
  let family = params.get("f") || "服务端路由",
    scope = params.get("s") || "all",
    query = params.get("q") || "",
    includeTest = params.get("test") === "1";
  if (!bindingFamilies[family]) family = "服务端路由";
  const all = await Promise.all(catalog.repos.map((v, i) => data("sites" + i)));
  const list = div(""),
    status = div("hint"),
    families = div("chips"),
    input = element("input", {
      class: "search",
      type: "search",
      value: query,
      placeholder: "输入通道、方法、路径或实现文件…",
      "aria-label": "筛选装配证据",
    });
  const test = element("input", { type: "checkbox", "aria-label": "包含测试与示例" });
  test.checked = includeTest;
  function sync() {
    history.replaceState(
      null,
      "",
      href("bindings", { f: family, s: scope, q: query, test: includeTest ? "1" : "0" }),
    );
  }
  function redraw() {
    const match = query.toLowerCase().trim(),
      records = [];
    all.forEach((rows, r) => {
      for (const [kind, key, id, line, expr, fixed] of rows) {
        if (!bindingFamilies[family].includes(kind)) continue;
        const p = filePath(r, id);
        if (
          !includeTest &&
          /(^|\/)(?:tests?|bench|evals|examples|docs|__tests__|__fixtures__)\/|(?:\.test|\.fixture|\.spec)\./.test(
            p,
          )
        )
          continue;
        if (scope !== "all" && (r !== (scope[0] === "s" ? 0 : 1) || !p.startsWith(scope.slice(2))))
          continue;
        if (match && !(key + " " + p + " " + expr + " " + kind).toLowerCase().includes(match))
          continue;
        records.push([r, id, line, kind, key, expr, fixed]);
      }
    });
    const grouped = new Map();
    for (const row of records) {
      const label = row[4] || row[5];
      if (!grouped.has(label)) grouped.set(label, []);
      grouped.get(label).push(row);
    }
    const groups = [...grouped].sort((a, b) => a[0].localeCompare(b[0], "en"));
    status.textContent =
      num(groups.length) +
      " 个不同名称 · " +
      num(records.length) +
      " 处证据。展开查看实现、消费者与测试中的对应行。";
    families.replaceChildren(
      ...Object.keys(bindingFamilies).map((k) =>
        button(
          k,
          () => {
            family = k;
            sync();
            redraw();
          },
          "chip" + (k === family ? " active" : ""),
        ),
      ),
    );
    paginate(
      list,
      groups,
      ([name, rows]) => {
        const details = element("details", { class: "panel" });
        details.append(
          element(
            "summary",
            {},
            badge(rows[0][3]),
            "　",
            name,
            "　",
            small(num(rows.length) + " 处"),
          ),
        );
        details.addEventListener("toggle", () => {
          if (!details.open || details.children.length > 1) return;
          const evidence = div("");
          paginate(
            evidence,
            rows,
            ([r, id, l, kind, key, expr, fixed]) =>
              entry(
                catalog.repos[r].repo + "/" + filePath(r, id) + ":" + l,
                expr + (fixed ? "" : " · 表达式，见上下文"),
                fileLink(r, id, l),
                kind,
              ),
            20,
          );
          details.append(evidence);
        });
        return details;
      },
      30,
    );
  }
  let timer;
  input.oninput = () => {
    query = input.value;
    sync();
    clearTimeout(timer);
    timer = setTimeout(redraw, 120);
  };
  test.onchange = () => {
    includeTest = test.checked;
    sync();
    redraw();
  };
  redraw();
  return [
    intro(
      "接口与功能装配",
      "从一个路径、IPC 通道、协议名或模块入口，查到它在哪些文件声明、注册、调用或监听。模板参数、正则和运行时表达式保留在证据中。",
    ),
    families,
    div(
      "toolbar",
      link("桌面功能加载表 →", "#surfaces", "action"),
      link("跨仓包版本 →", "#locked", "action"),
      link("服务端路由分支 →", "#routes", "action"),
      link("工具、命令与开关 →", "#tools", "action"),
      link("包导出与进程入口 →", "#entrypoints", "action"),
      select(
        surfaceScopes,
        scope,
        (s) => {
          scope = s;
          sync();
          redraw();
        },
        "限定实现范围",
      ),
      input,
      element("label", {}, test, " 包含测试与示例"),
    ),
    status,
    list,
  ];
}

function lockedPage(params) {
  const all = catalog.locked || {},
    spec =
      params.get("k") || Object.keys(all).find((s) => s.endsWith("/serve")) || Object.keys(all)[0],
    rec = all[spec];
  if (!rec) return [empty("没有这个跨仓入口。"), link("查看接口目录", "#bindings", "action")];
  const lockId = catalog.repos[1].inventory.findIndex((f) => f[0] === "package-lock.json");
  const remote = (file, line = 1) =>
    "https://github.com/cjhyy/codeshell/blob/" + rec.rev + "/" + file + "#L" + line;
  const list = div("");
  paginate(list, rec.uses, ([i, ln, k]) =>
    entry(filePath(1, i) + ":" + ln, spec, fileLink(1, i, ln), k),
  );
  const lines = rec.source.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const view = div(
    "source",
    lines.map((s, j) =>
      div("srcrow", ext(String(j + 1), remote(rec.path, j + 1)), element("code", {}, "　" + s)),
    ),
  );
  return [
    intro(
      "跨仓包版本",
      "服务仓通过发布包使用共享 Server。这里按 package-lock.json 查版本，再对照同版本标签的导出清单和源码。",
    ),
    div(
      "toolbar",
      select(
        Object.keys(all).map((k) => [k, k]),
        spec,
        (k) => (location.hash = href("locked", { k })),
        "跨仓包入口",
      ),
      link("接口与装配", "#bindings", "action"),
    ),
    div(
      "grid",
      panel(
        txt("h3", "服务仓锁定版本"),
        txt("p", rec.package + " @ " + rec.version),
        link("package-lock.json:" + rec.lockLine, fileLink(1, lockId, rec.lockLine)),
      ),
      panel(
        txt("h3", "同版本标签的导出"),
        txt("p", rec.output),
        ext(rec.manifest + ":" + rec.line, remote(rec.manifest, rec.line)),
      ),
      panel(
        txt("h3", "主仓快照中的对应文件"),
        rec.current != null
          ? link(rec.path, fileLink(0, rec.current))
          : small("此路径在当前主仓快照中没有对应文件。"),
      ),
    ),
    section("服务仓引用位置", list),
    section("标签源码 · " + rec.version, view, ext(rec.path, remote(rec.path))),
  ];
}

function surfacesPage(params) {
  const all = catalog.surfaces,
    group = params.get("g") || "全部",
    query = params.get("q") || "";
  const list = div(""),
    input = element("input", {
      class: "search",
      value: query,
      type: "search",
      placeholder: "如 pet_memory、terminal、credentials…",
      "aria-label": "筛选桌面功能",
    });
  const kinds = ["全部", ...new Set(all.map((s) => s.kind))];
  function draw() {
    const q = input.value.toLowerCase().trim();
    const rows = all.filter(
      (s) =>
        (group === "全部" || group === s.kind) &&
        (!q ||
          (s.key + " " + s.component + " " + s.style + " " + s.kind).toLowerCase().includes(q)),
    );
    const proof = (name, pos) =>
      pos ? link(name + " · L" + pos[1], fileLink(0, pos[0], pos[1]), "pill") : null;
    paginate(
      list,
      rows,
      (s) =>
        div(
          "panel",
          div("heading", txt("h3", s.key + "　→　" + s.component), badge(s.kind)),
          div(
            "toolbar",
            badge(s.style),
            s.enabled ? small("启用条件　" + s.enabled) : null,
            s.internal ? badge("专用导航") : null,
          ),
          div(
            "chips",
            proof("视图标识", s.mode),
            proof("登记", s.register),
            proof("渲染分支", s.render),
            proof("载入组件", s.load),
            link("打开实现 →", fileLink(0, s.target), "action"),
          ),
          s.components?.length
            ? div(
                "toolbar",
                small("分支中的组件"),
                s.components.map(([name, use, id, ln]) => link(name, fileLink(0, id, ln), "pill")),
              )
            : null,
        ),
      12,
    );
  }
  input.oninput = () => {
    history.replaceState(null, "", href("surfaces", { g: group, q: input.value }));
    draw();
  };
  draw();
  return [
    intro(
      "桌面功能加载表",
      "从功能标识追到注册位置、渲染分支、载入语句和组件实现。设置子页列出该条件分支中的组件。",
    ),
    div(
      "chips",
      kinds.map((g) => link(g, href("surfaces", { g }), "chip" + (g === group ? " active" : ""))),
    ),
    div(
      "toolbar",
      input,
      link("安装面板如何进入窗口 →", href("story", { k: "panel-window" }), "action"),
    ),
    list,
  ];
}

function entrypointsPage(params) {
  const rows = catalog.entrypoints,
    group = params.get("g") || "全部",
    query = params.get("q") || "";
  const list = div(""),
    filter = element("input", {
      class: "search",
      type: "search",
      value: query,
      "aria-label": "查找入口",
      placeholder: "如 /serve、session-index-worker、包名…",
    });
  const kinds = ["全部", ...new Set(rows.map((row) => row[1]))];
  function draw() {
    const q = filter.value.toLowerCase().trim();
    const selected = rows.filter(
      ([r, k, n, id, l, out, target]) =>
        (group === "全部" || k === group) &&
        (!q || [n, out, filePath(r, target)].some((x) => x.toLowerCase().includes(q))),
    );
    paginate(
      list,
      selected,
      ([r, k, name, id, ln, out, target, tl]) =>
        div(
          "panel",
          div("heading", txt("h3", name), badge(k)),
          txt("p", out),
          div(
            "toolbar",
            link(filePath(r, id) + ":" + ln, fileLink(r, id, ln), "pill"),
            small("→"),
            link(filePath(r, target) + ":" + tl, fileLink(r, target, tl), "pill"),
          ),
        ),
      18,
    );
  }
  filter.oninput = () => {
    history.replaceState(null, "", href("entrypoints", { g: group, q: filter.value }));
    draw();
  };
  draw();
  return [
    intro(
      "包导出与进程入口",
      "从发布包、可执行命令、网页脚本或桌面构建产物回到声明行和源码。根包的薄包装跳到生成它的语句。",
    ),
    div(
      "chips",
      kinds.map((g) =>
        link(g, href("entrypoints", { g }), "chip" + (g === group ? " active" : "")),
      ),
    ),
    div("toolbar", filter),
    list,
  ];
}

async function routesPage(params) {
  const r = Number(params.get("r")) === 1 ? 1 : 0,
    query = params.get("q") || "",
    rows = await data("routes" + r);
  const list = div(""),
    input = element("input", {
      class: "search",
      type: "search",
      value: query,
      "aria-label": "筛选服务路由分支",
      placeholder: "按路径、请求方法或源文件筛选",
    });
  function draw() {
    const q = input.value.toLowerCase().trim();
    const selected = rows.filter(([id, line, condition, paths]) =>
      [filePath(r, id), condition, ...paths].some((x) => x.toLowerCase().includes(q)),
    );
    paginate(
      list,
      selected,
      ([id, line, condition, paths, begin, end]) => {
        const item = element(
          "details",
          { class: "panel" },
          element(
            "summary",
            {},
            txt("b", paths.join(" · ")),
            "　",
            small(filePath(r, id) + ":" + line),
          ),
        );
        let open = false;
        item.ontoggle = async () => {
          if (!item.open || open) return;
          open = true;
          try {
            const d = await data("f" + r + "-" + id),
              calls = (d.calls || []).filter((c) => c[0] >= begin && c[0] <= end);
            const details = div(""),
              links = div(
                "toolbar",
                link("判断条件 · L" + line, fileLink(r, id, line), "pill"),
                link("分支语句 · L" + begin + "–" + end, fileLink(r, id, begin), "pill"),
              );
            paginate(
              details,
              calls,
              ([ln, col, kind, expr, to, dl, dc]) =>
                div(
                  "entry",
                  badge(kind),
                  div(
                    "grow",
                    link(expr + " · L" + ln + ":" + col, fileLink(r, id, ln, "source", { c: col })),
                    to >= 0
                      ? link(
                          "　→　" + filePath(r, to) + ":" + dl,
                          fileLink(r, to, dl, "source", { c: dc }),
                          "pill",
                        )
                      : null,
                  ),
                ),
              12,
            );
            item.append(
              txt("p", condition),
              links,
              small("这段源码内的 " + num(calls.length) + " 个调用、构造与标签表达式"),
              details,
            );
          } catch (error) {
            item.append(empty(error.message));
          }
        };
        return item;
      },
      24,
    );
  }
  input.oninput = () => {
    history.replaceState(null, "", href("routes", { r, q: input.value }));
    draw();
  };
  draw();
  return [
    intro(
      "服务端路由分支",
      "按真实 if 条件与 switch 分支查阅请求路径、方法表达式和处理代码。展开可看分支源码行范围中的调用，包含嵌套条件。",
    ),
    div(
      "toolbar",
      select(
        catalog.repos.map((repo, i) => [i, repo.repo]),
        r,
        (v) => (location.hash = href("routes", { r: v, q: input.value })),
        "路由仓库",
      ),
      input,
    ),
    list,
  ];
}

function toolsPage(params) {
  const all = catalog.features,
    group = params.get("g") || "全部",
    query = params.get("q") || "";
  const filter = element("input", {
      class: "search",
      type: "search",
      value: query,
      "aria-label": "查找工具、命令或开关",
      placeholder: "例如 DelegateWork、DriveAgent、/goal…",
    }),
    list = div("");
  const groups = ["全部", ...new Set(all.map((f) => f[0]))];
  function draw() {
    const q = filter.value.toLowerCase().trim(),
      selected = all.filter(
        ([k, n, note]) =>
          (k === group || group === "全部") && (!q || (n + " " + note).toLowerCase().includes(q)),
      );
    paginate(
      list,
      selected,
      ([kind, name, note, anchors]) =>
        div(
          "panel",
          div("heading", txt("h3", name), badge(kind)),
          note ? small(note) : null,
          div(
            "chips",
            anchors.map(([label, [id, ln, col]]) =>
              link(
                label + " · " + short(filePath(0, id)) + ":" + ln,
                fileLink(0, id, ln, "source", { c: col }),
                "pill",
              ),
            ),
          ),
        ),
      16,
    );
  }
  filter.oninput = () => {
    history.replaceState(null, "", href("tools", { g: group, q: filter.value }));
    draw();
  };
  draw();
  return [
    intro(
      "工具、命令与开关",
      "从 Core、Coding 和 Mimi 的代码目录追踪工具定义、注册、执行与预设条件。TUI 命令与功能开关可查到各自的注册和读取位置。",
    ),
    div(
      "chips",
      groups.map((g) => link(g, href("tools", { g }), "chip" + (g === group ? " active" : ""))),
    ),
    div("toolbar", filter),
    list,
  ];
}

function serverPage(params) {
  const keys = [
    "server",
    "hub",
    "project",
    "cloud",
    "accounts",
    "signup",
    "links",
    "phone-turn",
    "build",
  ];
  const paths = keys.map((k) => catalog.stories.find((s) => s.key === k));
  const active = paths.find((s) => s.key === params.get("k")) || paths[0];
  const graph = storyGraph(active);
  graph.open = true;
  const tiles = paths.map((s) =>
    element(
      "a",
      { class: "tile", href: href("server", { k: s.key }) },
      txt("b", s.title),
      txt("p", s.description),
    ),
  );
  const cloud = inventoryCards(1, [
    "apps/account-server",
    "apps/cloud-control",
    "apps/device-relay",
    "apps/link-server",
    "apps/shared",
  ]);
  return [
    intro(
      "Server 与独立服务架构",
      "从 Headless 进程或某个云服务开始，沿 HTTP、WebSocket、共享包和工作进程追到代码行。",
    ),
    div(
      "toolbar",
      link("主仓 Server 全部文件", href("tree", { r: 0, p: "packages/server/" }), "action"),
      link("独立服务仓全部文件", href("tree", { r: 1 }), "action"),
      link("主仓 HTTP 分支", "#routes?r=0", "action"),
      link("独立服务 HTTP 分支", "#routes?r=1", "action"),
      link("共享包锁定版本", "#locked", "action"),
    ),
    section(
      active.title,
      div("", graph, link("逐步读源码 →", href("story", { k: active.key }), "action")),
      select(
        paths.map((s) => [s.key, s.title]),
        active.key,
        (k) => (location.hash = href("server", { k })),
        "选择服务端流程",
      ),
    ),
    section("服务端功能路径", div("grid", tiles)),
    section("独立服务进程与共享代码", cloud),
    section(
      "组件依赖",
      div(
        "toolbar",
        link(
          "展开 Server 内部矩阵 →",
          href("matrix", { r: 0, p: "packages/server/src/" }),
          "action",
        ),
        link("展开独立服务矩阵 →", href("matrix", { r: 1 }), "action"),
        link("查看公开入口 →", href("entrypoints", { q: "code-shell-server" }), "action"),
      ),
    ),
  ];
}
