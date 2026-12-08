"use strict";
const $ = (id) => document.getElementById(id);
const num = (n) => Number(n).toLocaleString("zh-CN");
const app = $("app");
const ns = "http://www.w3.org/2000/svg";
let catalog,
  navVersion = 0;
const cache = new Map();
function element(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined) node.setAttribute(k, v);
  }
  for (const child of kids.flat(Infinity))
    if (child !== null && child !== undefined) node.append(child);
  return node;
}
const div = (cls, ...kids) => element("div", { class: cls }, ...kids);
const txt = (tag, s) => element(tag, {}, s);
const badge = (s) => element("span", { class: "badge" }, s);
const small = (s) => element("small", { class: "subtle" }, s);
const button = (label, fn, cls = "action") =>
  element("button", { type: "button", class: cls, onclick: fn }, label);
const href = (page, params = {}) =>
  "#" + page + (Object.keys(params).length ? "?" + new URLSearchParams(params) : "");
const link = (label, to, cls = "") => element("a", { href: to, class: cls }, label);
const fileLink = (r, i, l = 1, tab = "source", extra = {}) =>
  href("file", { r, i, l, t: tab, ...extra });
const permalink = (r, i, l = 1) =>
  "https://github.com/cjhyy/" +
  catalog.repos[r].repo +
  "/blob/" +
  catalog.repos[r].rev +
  "/" +
  catalog.repos[r].inventory[i][0].split("/").map(encodeURIComponent).join("/") +
  (l ? "#L" + l : "");
const ext = (label, url) =>
  element("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, label);
const panel = (...kids) => div("panel", ...kids);
const intro = (title, desc) => div("titlebox", txt("h1", title), txt("p", desc));
const section = (title, body, extra) =>
  element("section", { class: "section" }, div("heading", txt("h2", title), extra), body);
const empty = (msg) => div("empty", msg);
const filePath = (r, id) => catalog.repos[r].inventory[id]?.[0] || "";
function short(file) {
  return file.split("/").pop();
}
function treeUnit(p) {
  const a = p.split("/");
  return a.length > 2 && ["packages", "apps"].includes(a[0])
    ? a.slice(0, 2).join("/")
    : a.length > 1
      ? a[0]
      : "根目录";
}
const received = new Map(),
  pendingShards = new Map();
globalThis.atlasReceive = (payload) => {
  for (const [key, value] of Object.entries(payload)) received.set(key, value);
};
async function compressed(key) {
  const embedded = $("d-" + key);
  if (embedded) return embedded.textContent;
  if (!received.has(key)) {
    const match = /^f(\d+)-(\d+)$/.exec(key);
    const group = match ? "f" + match[1] + "-" + Math.floor(Number(match[2]) / 32) : key;
    if (!pendingShards.has(group))
      pendingShards.set(
        group,
        new Promise((resolve, reject) => {
          const script = element("script", { src: "data/" + group + ".js" });
          script.onload = () => {
            script.remove();
            resolve();
          };
          script.onerror = () => {
            script.remove();
            pendingShards.delete(group);
            reject(
              Error(
                "无法读取 data/" +
                  group +
                  ".js。请将 data 文件夹与入口放在一起，或打开单文件版 atlas-full.html。",
              ),
            );
          };
          document.head.append(script);
        }),
      );
    await pendingShards.get(group);
  }
  return received.get(key);
}
async function unzipped(key) {
  const raw = await compressed(key);
  if (!raw) throw Error("缺少索引 " + key);
  const bytes = Uint8Array.from(atob(raw), (x) => x.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream);
}
async function unpack(key, asText = false) {
  const value = await (await unzipped(key)).text();
  return asText ? value : JSON.parse(value);
}
function data(key) {
  if (!cache.has(key)) {
    if (key.startsWith("f") && cache.size > 18) {
      const old = [...cache.keys()].find((k) => /^f\d/.test(k));
      if (old) cache.delete(old);
    }
    cache.set(key, unpack(key));
  }
  return cache.get(key);
}
function select(options, value, change, label) {
  const s = element("select", { "aria-label": label, onchange: (e) => change(e.target.value) });
  for (const [v, l] of options) s.append(element("option", { value: v }, l));
  s.value = String(value);
  return s;
}
function paginate(host, items, render, pageSize = 32, initialPage = 0) {
  let page = Math.max(0, Math.min(initialPage, Math.ceil(items.length / pageSize) - 1));
  function draw() {
    host.replaceChildren();
    if (!items.length) {
      host.append(empty("此范围没有匹配记录。"));
      return;
    }
    const total = Math.ceil(items.length / pageSize);
    const prev = button("上一页", () => {
        page--;
        draw();
      }),
      next = button("下一页", () => {
        page++;
        draw();
      });
    prev.disabled = page === 0;
    next.disabled = page + 1 >= total;
    const jump = element("input", {
      type: "number",
      min: 1,
      max: total,
      value: page + 1,
      "aria-label": "跳转页码",
      onchange: (e) => {
        page = Math.min(total - 1, Math.max(0, (Number(e.target.value) || 1) - 1));
        draw();
      },
    });
    host.append(
      div(
        "pager",
        small(num(items.length) + " 条"),
        total > 1 ? [prev, jump, small("/ " + num(total)), next] : [],
      ),
      div("entries", items.slice(page * pageSize, (page + 1) * pageSize).map(render)),
    );
  }
  draw();
}
function entry(title, subtitle, to, kind) {
  return element(
    "a",
    { class: "entry", href: to },
    kind ? badge(kind) : null,
    div("grow", txt("b", title), subtitle ? small(subtitle) : null),
  );
}
const roles = {
  desktop: "Electron 主进程、preload、工作台与 Mimi 窗口",
  core: "引擎、会话、协议、工具和模型提供方",
  server: "HTTP / WS Host、Hub、项目运行时与存储",
  web: "Web SPA 与共享客户端状态",
  pet: "Mimi 行为、工具、投影与预设",
  coding: "编程工具和终端预设",
  host: "宿主能力注册与适配器生命周期",
  chat: "IM 网关和频道适配器",
  link: "Provider 清单与授权契约",
  "optimization-lab": "可选的实验能力",
  "browser-devtools": "浏览器诊断收集器",
  tui: "Ink 终端客户端",
  mobile: "Expo / React Native 客户端",
  "account-server": "账号与设备登录",
  "link-server": "连接授权与资源操作",
  "device-relay": "设备目录、连接与代理",
  "cloud-control": "云项目控制服务",
  shared: "服务间共享契约",
};
function inventoryCards(r, units) {
  const inv = catalog.repos[r].inventory;
  const counts = new Map();
  for (const f of inv) {
    const u = treeUnit(f[0]);
    counts.set(u, 1 + (counts.get(u) || 0));
  }
  return div(
    "grid",
    units.map((u) =>
      element(
        "a",
        { class: "tile", href: href("tree", { r, p: u === "根目录" ? "" : u + "/" }) },
        txt("b", u),
        txt("p", roles[short(u)] || catalog.repos[r].repo),
        element("small", {}, num(counts.get(u) || 0) + " 个文件 →"),
      ),
    ),
  );
}
function svgNode(tag, attrs = {}, value) {
  const node = document.createElementNS(ns, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (value !== undefined) node.textContent = value;
  return node;
}
function moduleGraph(r, focus) {
  const repo = catalog.repos[r];
  const groups = repo.groups.filter(
    ([a, b]) => /^(packages|apps)\//.test(a) && /^(packages|apps)\//.test(b),
  );
  const incoming = groups.filter((x) => x[1] === focus).sort((a, b) => b[2] - a[2]);
  const outgoing = groups.filter((x) => x[0] === focus).sort((a, b) => b[2] - a[2]);
  const n = Math.max(2, incoming.length, outgoing.length),
    height = n * 47 + 85,
    mid = (height + 37) / 2;
  const svg = svgNode("svg", {
    viewBox: "0 0 1000 " + height,
    role: "img",
    "aria-label": focus + " 的包间模块依赖",
  });
  const defs = svgNode("defs"),
    marker = svgNode("marker", {
      id: "tip",
      viewBox: "0 0 8 8",
      refX: 7,
      refY: 4,
      markerWidth: 6,
      markerHeight: 6,
      orient: "auto",
    });
  marker.append(svgNode("path", { d: "M0 0 L8 4 L0 8 z", fill: "var(--accent)" }));
  defs.append(marker);
  svg.append(defs);
  const text = (x, y, s, cls = "", size = 15) =>
    svgNode("text", { x, y, class: cls, "font-size": size, "text-anchor": "middle" }, s);
  svg.append(
    text(152, 24, "引用该模块", "kind"),
    text(500, 24, "当前模块", "kind"),
    text(848, 24, "该模块引用", "kind"),
  );
  const nodes = [];
  function box(x, y, u, center = false) {
    const anchor = svgNode("a", {
      href: center ? href("tree", { r, p: u + "/" }) : href("home", { r, u }),
      class: "graphnode",
      "aria-label": u,
    });
    anchor.append(
      svgNode("rect", {
        x: x - 113,
        y: y - 17,
        width: 226,
        height: 34,
        rx: 6,
        fill: center ? "var(--hero)" : "var(--tint)",
        stroke: "var(--line)",
      }),
      text(x, y + 5, u, center ? "selected" : "", 15),
    );
    nodes.push(anchor);
  }
  function branch(rows, left) {
    rows.forEach((row, i) => {
      const y = mid + (i - (rows.length - 1) / 2) * 47;
      const x1 = left ? 267 : 614,
        x2 = left ? 386 : 733,
        y1 = left ? y : mid,
        y2 = left ? mid : y;
      const to = fileLink(r, row[3], row[5]);
      const edge = svgNode("a", {
        href: to,
        "aria-label": row[0] + " → " + row[1] + "，查看一个引用点",
      });
      edge.append(
        svgNode(
          "title",
          {},
          row[0] + " → " + row[1] + " · " + num(row[2]) + " 处，引至一个源码实例",
        ),
      );
      const curve =
        "M " +
        x1 +
        " " +
        y1 +
        " C " +
        (x1 + 66) +
        " " +
        y1 +
        " " +
        (x2 - 66) +
        " " +
        y2 +
        " " +
        x2 +
        " " +
        y2;
      edge.append(
        svgNode("path", {
          d: curve,
          fill: "none",
          stroke: "var(--accent)",
          "stroke-width": 1.5,
          "marker-end": "url(#tip)",
        }),
        svgNode("path", { d: curve, fill: "none", stroke: "transparent", "stroke-width": 10 }),
      );
      svg.append(edge);
      box(left ? 152 : 848, y, left ? row[0] : row[1]);
    });
  }
  branch(incoming, true);
  branch(outgoing, false);
  box(500, mid, focus, true);
  svg.append(...nodes);
  const boxDiv = div("diagram", svg);
  if (!incoming.length && !outgoing.length)
    boxDiv.append(
      small("这个模块在本仓没有解析到跨包装配线。可从中心节点展开内部目录，或查看跨仓功能路径。"),
    );
  return boxDiv;
}
function home(params) {
  const r = Number(params.get("r")) === 1 ? 1 : 0,
    repo = catalog.repos[r];
  const units = [...new Set(repo.inventory.map((f) => treeUnit(f[0])))].filter((u) =>
    /^(packages|apps)\//.test(u),
  );
  const wanted = params.get("u") || (r ? "apps/cloud-control" : "packages/desktop");
  const focus = units.includes(wanted) ? wanted : units[0];
  const totalFiles = catalog.repos.reduce((n, v) => n + v.inventory.length, 0),
    totalRefs = catalog.repos.reduce(
      (n, v) => n + v.counts.resolved + (v.native?.resolved || 0),
      0,
    );
  const stat = (n, l) => div("stat", txt("b", num(n)), txt("span", l));
  const feature = (key) => {
    const s = catalog.stories.find((x) => x.key === key);
    return element(
      "a",
      { class: "tile", href: href("story", { k: key }) },
      txt("b", s.title),
      txt("p", s.description),
      element("small", {}, s.nodes.length + " 个源码节点 →"),
    );
  };
  return [
    div(
      "hero",
      div(
        "",
        txt("h1", "CodeShell 源码架构图谱"),
        txt("p", "从功能入口追到代码行，再回看谁调用它。"),
      ),
      div(
        "stats",
        stat(totalFiles, "受跟踪文件"),
        stat(totalRefs, "已定位标识符引用"),
        stat(catalog.stories.length, "功能路径"),
      ),
    ),
    section(
      "全仓地图",
      div(
        "overview-grid",
        mapPage(new URLSearchParams({ r, v: "all" }), true),
        div(
          "rail overview-stories",
          ["mimi", "capability", "server", "cloud"].map(feature),
          link("Server 与独立服务 →", "#server", "action"),
          link("桌面功能加载表 →", "#surfaces", "action"),
          link("包导出与进程入口 →", "#entrypoints", "action"),
          link("模块依赖矩阵 →", "#matrix", "action"),
          link("全部功能路径 →", "#stories", "action"),
        ),
      ),
      link("展开 " + repo.repo + " 全图 →", href("map", { r, v: "all" }), "action"),
    ),
    section(
      "模块依赖图",
      div(
        "",
        div(
          "toolbar",
          select(
            catalog.repos.map((v, i) => [i, v.repo]),
            r,
            (v) => (location.hash = href("home", { r: v })),
            "选择仓库",
          ),
          select(
            units.map((u) => [u, u]),
            focus,
            (u) => (location.hash = href("home", { r, u })),
            "图中心模块",
          ),
          small("箭头从引用方指向被引用方。点击连线看源码，点击两侧模块继续追踪。"),
        ),
        moduleGraph(r, focus),
      ),
    ),
    section(
      "模块目录",
      inventoryCards(r, units),
      link("打开全仓地图 →", href("map", { r, v: "all" }), "action"),
    ),
    div("toolbar", link("查看脚本、测试、部署与其他根目录 →", href("tree", { r }), "action")),
  ];
}
function stories() {
  return [
    intro("功能路径", "每个节点附源码和行号。多个入口、条件分支与事件回传分别标出。"),
    div(
      "grid",
      catalog.stories.map((s) =>
        element(
          "a",
          { class: "tile", href: href("story", { k: s.key }) },
          badge(s.group),
          txt("b", s.title),
          txt("p", s.description),
          element("small", {}, s.nodes.length + " 个源码节点 →"),
        ),
      ),
    ),
  ];
}
function story(params) {
  const s = catalog.stories.find((x) => x.key === params.get("k")) || catalog.stories[0];
  const compact = storyGraph(s);
  const rail = div(
    "rail",
    catalog.stories.map((x) =>
      link(x.title, href("story", { k: x.key }), "chip" + (x === s ? " active" : "")),
    ),
  );
  const anchor = (i) => {
    const n = $("n" + i);
    if (n) {
      n.scrollIntoView({ block: "center", behavior: "smooth" });
      n.focus({ preventScroll: true });
    }
  };
  return [
    div("crumbs", link("全部路径", "#stories"), " / ", s.group),
    intro(s.title, s.description),
    div(
      "split",
      rail,
      div(
        "",
        s.key === "mimi" ? div("toolbar", button("打开独立 Mimi 分发图 ↗", openMimi)) : null,
        compact,
        section(
          "逐步追踪",
          div(
            "flow",
            s.nodes.map(([parents, title, r, id, line, note, code], j) => {
              const n = element("article", { class: "node", id: "n" + (j + 1), tabindex: "-1" });
              n.append(
                div(
                  "from",
                  parents.length
                    ? [
                        "来自 ",
                        ...parents.map((i) =>
                          button(String(i) + " " + s.nodes[i - 1][1], () => anchor(i), "pill"),
                        ),
                      ]
                    : ["独立入口"],
                ),
                txt("b", String(j + 1).padStart(2, "0") + "　" + title),
                txt("p", note),
                link(
                  catalog.repos[r].repo + "/" + filePath(r, id) + ":" + line,
                  fileLink(r, id, line),
                  "evidence",
                ),
                txt("pre", code),
              );
              return n;
            }),
          ),
        ),
      ),
    ),
  ];
}
async function openMimi() {
  const win = window.open("about:blank", "_blank");
  const html = await unpack("mimi", true);
  const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  if (win) {
    win.opener = null;
    win.location.replace(url);
  } else {
    const a = element("a", { href: url, download: "mimi.html" });
    a.click();
  }
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
function storyGraph(s) {
  const layers = [],
    positions = [];
  s.nodes.forEach(([parents], i) => {
    const depth = parents.length ? 1 + Math.max(...parents.map((p) => positions[p - 1].depth)) : 0;
    (layers[depth] ??= []).push(i);
    positions[i] = { depth };
  });
  const width = Math.max(680, ...layers.map((a) => a.length * 164)),
    height = layers.length * 75 + 20;
  const svg = svgNode("svg", {
    viewBox: "0 0 " + width + " " + height,
    role: "img",
    "aria-label": s.title + " 分支图",
  });
  layers.forEach((layer, d) =>
    layer.forEach((id, j) =>
      Object.assign(positions[id], { x: ((j + 1) * width) / (layer.length + 1), y: 27 + 75 * d }),
    ),
  );
  s.nodes.forEach(([parents], i) =>
    parents.forEach((p) => {
      const a = positions[p - 1],
        b = positions[i],
        mid = (a.y + b.y) / 2;
      svg.append(
        svgNode("path", {
          d:
            "M" +
            a.x +
            " " +
            (a.y + 16) +
            " C " +
            a.x +
            " " +
            mid +
            ", " +
            b.x +
            " " +
            mid +
            ", " +
            b.x +
            " " +
            (b.y - 17),
          stroke: "var(--accent)",
          fill: "none",
          "stroke-width": 1.4,
        }),
      );
      svg.append(
        svgNode("path", {
          d: "M" + (b.x - 3) + " " + (b.y - 21) + "l3 5 3 -5",
          stroke: "var(--accent)",
          fill: "none",
        }),
      );
    }),
  );
  s.nodes.forEach(([, title, r, id, line], i) => {
    const { x, y } = positions[i];
    const a = svgNode("a", { href: fileLink(r, id, line), class: "graphnode" });
    a.append(
      svgNode("title", {}, filePath(r, id) + ":" + line),
      svgNode("rect", {
        x: x - 74,
        y: y - 16,
        width: 148,
        height: 32,
        rx: 6,
        fill: "var(--tint)",
        stroke: "var(--line)",
      }),
      svgNode(
        "text",
        { x, y: y + 4, "font-size": 12, "text-anchor": "middle" },
        i + 1 + " " + title,
      ),
    );
    svg.append(a);
  });
  const details = element(
    "details",
    { class: "panel" },
    element("summary", {}, "展开流程图 · " + s.nodes.length + " 个节点"),
    div("diagram", svg),
  );
  return details;
}
function breadcrumbs(r, p) {
  let current = "";
  return div(
    "crumbs",
    link(catalog.repos[r].repo, href("tree", { r })),
    p
      .split("/")
      .filter(Boolean)
      .map((s) => {
        current += s + "/";
        return [" / ", link(s, href("tree", { r, p: current }))];
      }),
  );
}
function tree(params) {
  const r = Number(params.get("r")) === 1 ? 1 : 0,
    p = params.get("p") || "",
    repo = catalog.repos[r];
  const dirs = new Map(),
    files = [];
  repo.inventory.forEach(([path], id) => {
    if (!path.startsWith(p)) return;
    const tail = path.slice(p.length);
    const slash = tail.indexOf("/");
    if (slash < 0) files.push(id);
    else {
      const d = tail.slice(0, slash);
      dirs.set(d, (dirs.get(d) || 0) + 1);
    }
  });
  const list = div("");
  paginate(list, files, (id) =>
    entry(
      short(filePath(r, id)),
      num(repo.inventory[id][2]) + " 行 · " + num(repo.inventory[id][1]) + " 字节",
      fileLink(r, id),
      repo.inventory[id][3],
    ),
  );
  return [
    intro("文件树", "每个目录都可以展开，文件可查看源码、符号、引用来源与装配位置。"),
    div(
      "toolbar",
      select(
        catalog.repos.map((v, i) => [i, v.repo]),
        r,
        (v) => (location.hash = href("tree", { r: v })),
        "选择仓库",
      ),
      link("在这里检索", href("find", { r, p }), "action"),
    ),
    breadcrumbs(r, p),
    dirs.size
      ? section(
          "子目录",
          div(
            "grid",
            [...dirs].map(([d, n]) =>
              element(
                "a",
                { class: "tile", href: href("tree", { r, p: p + d + "/" }) },
                txt("b", d + "/"),
                small(num(n) + " 个文件"),
              ),
            ),
          ),
        )
      : null,
    files.length ? section("本层文件", list) : null,
  ];
}
async function find(params) {
  let r = Number(params.get("r")) === 1 ? 1 : 0,
    mode = params.get("m") || "files",
    scope = params.get("p") || "",
    term = params.get("q") || "",
    serial = 0;
  const result = div(""),
    box = element("input", {
      class: "search",
      type: "search",
      value: term,
      placeholder: "文件路径、符号、通道或加载入口…",
      "aria-label": "查询条件",
    });
  const scopeInput = element("input", {
    value: scope,
    placeholder: "限定目录，如 packages/server",
    "aria-label": "目录范围",
  });
  const modes = [
    ["files", "文件"],
    ["defs", "声明与符号"],
    ["sites", "加载与通信"],
    ["imports", "模块引用"],
  ];
  function sync() {
    history.replaceState(null, "", href("find", { r, m: mode, q: term, p: scope }));
  }
  async function refresh() {
    const version = ++serial,
      repo = catalog.repos[r],
      query = term.toLowerCase().trim(),
      limit = scope.trim();
    const within = (id) => !limit || filePath(r, id).startsWith(limit);
    if (mode === "files") {
      const arr = repo.inventory
        .map((row, id) => [row, id])
        .filter(([[p], id]) => within(id) && p.toLowerCase().includes(query));
      paginate(result, arr, ([[path, size, lines, kind], id]) =>
        entry(path, num(lines) + " 行 · " + num(size) + " 字节", fileLink(r, id), kind),
      );
    } else if (mode === "defs") {
      const rows = await data("defs" + r);
      if (version !== serial) return;
      const arr = rows.filter(
        ([name, id, , kind]) =>
          within(id) && (!query || (name + " " + kind).toLowerCase().includes(query)),
      );
      paginate(result, arr, ([name, id, line, kind, col]) =>
        entry(
          name,
          filePath(r, id) + ":" + line + (col ? ":" + col : ""),
          fileLink(r, id, line, "source", col ? { c: col } : {}),
          kind,
        ),
      );
    } else if (mode === "sites") {
      const rows = await data("sites" + r);
      if (version !== serial) return;
      const arr = rows.filter(
        ([kind, key, id, , expr]) =>
          within(id) && (!query || (kind + " " + key + " " + expr).toLowerCase().includes(query)),
      );
      paginate(result, arr, ([kind, key, id, line, expr, fixed]) =>
        entry(
          key || expr,
          filePath(r, id) + ":" + line + " · " + expr + (!fixed ? " · 表达式" : ""),
          fileLink(r, id, line),
          kind,
        ),
      );
    } else {
      const rows = await data("edges" + r);
      if (version !== serial) return;
      const arr = rows.filter(
        ([a, b, , k]) =>
          within(a) &&
          (!query ||
            (filePath(r, a) + " " + filePath(r, b) + " " + k).toLowerCase().includes(query)),
      );
      paginate(result, arr, ([a, b, line, k]) =>
        entry(filePath(r, a) + ":" + line, "→ " + filePath(r, b), fileLink(r, a, line), k),
      );
    }
  }
  let timer;
  const changed = () => {
    term = box.value;
    scope = scopeInput.value;
    sync();
    clearTimeout(timer);
    timer = setTimeout(refresh, 120);
  };
  box.addEventListener("input", changed);
  scopeInput.addEventListener("input", changed);
  await refresh();
  return [
    intro(
      "检索源码图谱",
      "可查符号、文件、import、IPC、协议方法、HTTP 路径、事件、开关、注册调用与包脚本。表达式保留原调用位置。",
    ),
    link("按任意源码原文查找 →", href("grep", { r, p: scope, q: term }), "action"),
    div(
      "toolbar",
      select(
        catalog.repos.map((v, i) => [i, v.repo]),
        r,
        (v) => {
          r = Number(v);
          sync();
          refresh();
        },
        "选择仓库",
      ),
      select(
        modes,
        mode,
        (v) => {
          mode = v;
          sync();
          refresh();
        },
        "检索类型",
      ),
      box,
      scopeInput,
    ),
    result,
  ];
}
const graphCache = new Map();
async function adjacency(r) {
  if (graphCache.has(r)) return graphCache.get(r);
  const edges = await data("edges" + r),
    out = new Map(),
    input = new Map();
  for (const row of edges) {
    const [a, b] = row;
    if (!out.has(a)) out.set(a, []);
    if (!input.has(b)) input.set(b, []);
    out.get(a).push(row);
    input.get(b).push(row);
  }
  const value = { out, input };
  graphCache.set(r, value);
  return value;
}
const seeds = [
  [
    "packages/desktop/src/main/index.ts",
    "packages/desktop/src/preload/index.ts",
    "packages/desktop/src/preload/mimi-companion.ts",
    "packages/desktop/src/preload/panel-app.ts",
    "packages/desktop/src/preload/browser-guest.ts",
    "packages/desktop/src/renderer/main.tsx",
    "packages/desktop/src/renderer/pet/live2d/main.tsx",
    "packages/core/src/cli/agent-server-stdio.ts",
    "packages/server/src/bin/code-shell-serve.ts",
    "packages/server/src/bin/code-shell-project-runtime.ts",
    "packages/web/app/main.tsx",
    "apps/mobile/index.ts",
    "packages/tui/src/cli/main.ts",
    "packages/chat/src/cli.ts",
  ],
  [
    "apps/account-server/cli.mjs",
    "apps/link-server/cli.mjs",
    "apps/cloud-control/cli.mjs",
    "apps/device-relay/cli.mjs",
  ],
];
function routeTo(r, target, graph) {
  const inv = catalog.repos[r].inventory;
  const ids = new Map(inv.map((f, i) => [f[0], i]));
  const built = catalog.entrypoints.filter(
    (row) =>
      row[0] === r &&
      ["桌面构建入口", "网页入口", "服务进程", "命令行"].includes(row[1]) &&
      !filePath(r, row[6]).endsWith("build-meta.ts"),
  );
  const roots = [
    ...new Set([
      ...seeds[r].map((s) => ids.get(s)).filter(Number.isInteger),
      ...built.map((row) => row[6]),
    ]),
  ];
  const queue = roots.slice(),
    parent = new Map(roots.map((i) => [i, null]));
  for (let j = 0; j < queue.length && !parent.has(target); j++) {
    for (const e of graph.out.get(queue[j]) || []) {
      if (
        /type|文件链接|清单文件引用/.test(e[3]) ||
        parent.has(e[1]) ||
        /(?:\.test\.|__fixtures__|\.fixture\.)/.test(inv[e[1]][0])
      )
        continue;
      parent.set(e[1], e);
      queue.push(e[1]);
    }
  }
  if (!parent.has(target)) return null;
  const route = [];
  for (let e = parent.get(target); e; e = parent.get(e[0])) route.unshift(e);
  return route;
}
function sourceView(r, i, focus, focusCol, d, rawLines) {
  if (!rawLines.length) return empty("这个文件没有可显示的文本。可打开固定提交中的原文件。");
  const inv = catalog.repos[r].inventory,
    lines = rawLines,
    total = lines.length,
    chunk = 56;
  const start = Math.max(0, Math.min(Math.max(0, total - chunk), focus - 12)),
    end = Math.min(total, start + chunk);
  const action = (line) => fileLink(r, i, Math.max(1, Math.min(total, line)));
  const jump = element("input", {
    type: "number",
    min: 1,
    max: total,
    value: focus,
    "aria-label": "跳转到源码行",
  });
  const go = () => {
    const target = Number(jump.value);
    if (target >= 1 && target <= total) location.hash = action(target);
  };
  jump.addEventListener("keydown", (e) => {
    if (e.key === "Enter") go();
  });
  const rows = div("source"),
    marks = new Map();
  function mark(ln, col, name, to, kind) {
    if (ln <= start || ln > end || !name || !to) return;
    if (!marks.has(ln)) marks.set(ln, []);
    marks.get(ln).push([col - 1, name, to, kind]);
  }
  const more = new Map((d.externalRefs || []).map((row) => [row[0] + ":" + row[1], row]));
  for (const [ln, col, kind, n, dest, dl, dc] of d.refs) {
    const outside = dest < 0 ? outsideRef(r, more.get(ln + ":" + col)) : null;
    if (dest >= 0 || outside)
      mark(
        ln,
        col,
        d.names[n],
        outside?.url || fileLink(r, dest, dl, "source", { c: dc }),
        outside ? "tok extref" : "tok",
      );
  }
  for (const [ln, col, , kind, n] of d.declarations)
    if (["JS/TS", "其他代码"].includes(inv[i][3]))
      mark(ln, col, d.names[n], fileLink(r, i, ln, "uses", { c: col }), "tok decl");
  for (let j = start; j < end; j++) {
    const ln = j + 1,
      str = lines[j],
      code = element("code"),
      row = div("srcrow" + (ln === focus ? " hit" : ""));
    let offset = 0;
    const focusPos = ln === focus ? focusCol - 1 : -1;
    function segment(text, from) {
      const at = focusPos - from;
      if (at < 0 || at >= text.length) return text;
      return element(
        "span",
        {},
        text.slice(0, at),
        element("mark", { class: "focuscol" }, Array.from(text.slice(at))[0]),
        text.slice(at + (text.codePointAt(at) > 65535 ? 2 : 1)),
      );
    }
    for (const [pos, name, to, cls] of (marks.get(ln) || []).sort((a, b) => a[0] - b[0])) {
      if (pos < offset || str.slice(pos, pos + name.length) !== name) continue;
      code.append(
        segment(str.slice(offset, pos), offset),
        link(name, to, cls + (pos <= focusPos && focusPos < pos + name.length ? " focuscol" : "")),
      );
      offset = pos + name.length;
    }
    code.append(segment(str.slice(offset), offset));
    row.append(link(String(ln), action(ln), "ln"), code);
    rows.append(row);
  }
  return div(
    "",
    div(
      "pager",
      link("↑ 前一段", action(Math.max(1, start - 25)), "action"),
      link("↓ 后一段", action(end + 12), "action"),
      small("行"),
      jump,
      button("跳转", go),
      small(num(start + 1) + "–" + num(end) + " / " + num(total)),
    ),
    div(
      "legend",
      element("span", { class: "tok" }, "蓝色 · 跳到声明"),
      element("span", { class: "decl" }, "棕色 · 查看使用点"),
      small("高亮行是当前证据位置。"),
    ),
    rows,
  );
}
function listWithFilter(rows, render, haystack, placeholder, initial = "") {
  const input = element("input", {
      class: "search",
      type: "search",
      placeholder,
      value: initial,
      "aria-label": placeholder,
    }),
    list = div("");
  function draw() {
    const q = input.value.trim().toLowerCase();
    paginate(
      list,
      q ? rows.filter((row) => haystack(row).toLowerCase().includes(q)) : rows,
      render,
    );
  }
  input.addEventListener("input", draw);
  draw();
  return div("", div("toolbar", input), list);
}
let mediaURL;
function assetPreview(r, id, path) {
  const box = div(""),
    suffix = path.split(".").pop().toLowerCase();
  const mime =
    {
      png: "image/png",
      jpg: "image/jpeg",
      webp: "image/webp",
      wav: "audio/wav",
      mp3: "audio/mpeg",
      gz: "application/gzip",
      icns: "image/icns",
    }[suffix] || "application/octet-stream";
  const show = button("读取原文件", async () => {
    show.disabled = true;
    try {
      const bytes = await (await unzipped("b" + r + "-" + id)).arrayBuffer();
      if (!show.isConnected) return;
      mediaURL = URL.createObjectURL(new Blob([bytes], { type: mime }));
      const download = element(
        "a",
        { href: mediaURL, download: short(path), class: "action" },
        "保存原文件",
      );
      const media = ["png", "webp", "jpg"].includes(suffix)
        ? element("img", { src: mediaURL, alt: short(path), class: "asset-preview" })
        : mime.startsWith("audio/")
          ? element("audio", { src: mediaURL, controls: "", preload: "metadata" })
          : null;
      box.replaceChildren(
        div("toolbar", download, small(num(bytes.byteLength) + " 字节")),
        div("", media),
      );
    } catch (error) {
      box.append(empty(error.message));
      show.disabled = false;
    }
  });
  box.append(div("toolbar", show, small("从离线图谱读取 Git 中的原始字节。")));
  return box;
}
async function filePage(params) {
  const r = Number(params.get("r")) === 1 ? 1 : 0,
    i = Number(params.get("i")),
    repo = catalog.repos[r],
    info = repo.inventory[i];
  if (!info) return [empty("找不到这个文件。"), link("返回文件树", "#tree")];
  const [path, bytes, lineCount, kind] = info,
    l = Math.min(Math.max(1, Number(params.get("l")) || 1), Math.max(1, lineCount)),
    c = Number(params.get("c")) || 0;
  const tab = params.get("t") || "source";
  const [d, adj] = await Promise.all([data("f" + r + "-" + i), adjacency(r)]);
  const decls = d.declarations,
    refs = d.refs;
  const tabs = [
    ["source", kind === "资源" ? "文件内容" : "源码"],
    ["graph", "引用图"],
    ["load", "加载路径"],
    ["modules", "模块关系"],
    ["defs", "声明 " + num(decls.length)],
    ["calls", "调用 " + num((d.calls || []).length)],
    ["blocks", "分支 " + num((d.blocks || []).length)],
    ["refs", "引用 " + num(refs.length)],
    ["uses", "被引用"],
    ["sites", "加载与通信 " + num(d.sites.length)],
  ];
  const head = [
    breadcrumbs(r, path.split("/").slice(0, -1).join("/")),
    div("titlebox filehead", txt("h1", short(path)), txt("p", path)),
    div(
      "toolbar",
      badge(kind),
      small(num(lineCount) + " 行 · " + num(bytes) + " 字节"),
      ext("固定提交 ↗", permalink(r, i, kind === "资源" ? 0 : l)),
    ),
    div(
      "chips",
      tabs.map(([k, text]) =>
        link(text, fileLink(r, i, l, k), "chip" + (tab === k ? " active" : "")),
      ),
    ),
  ];
  let body;
  if (tab === "source" && kind === "资源") {
    body = assetPreview(r, i, path);
  } else if (tab === "source") {
    const lines = d.text.split(/\r\n|\n/);
    if (lines.at(-1) === "") lines.pop();
    body = sourceView(r, i, l, c, d, lines);
  } else if (tab === "graph") {
    body = referenceGraph(r, i, d, l, c);
  } else if (tab === "load") {
    const trace = routeTo(r, i, adj);
    const exact = catalog.stories.flatMap((st) =>
      st.nodes.flatMap((n, j) => (n[2] === r && n[3] === i ? [[st, n, j]] : [])),
    );
    body = div(
      "",
      section(
        "已核对的功能路径",
        exact.length
          ? div(
              "entries",
              exact.map(([st, n, j]) =>
                entry(
                  st.title + " · " + n[1],
                  n[5],
                  href("story", { k: st.key }),
                  "步骤 " + (j + 1),
                ),
              ),
            )
          : empty("此文件尚未收录到手工功能路径。"),
      ),
      section(
        "从程序入口追踪 import",
        trace === null
          ? empty("从已列出的进程入口没有找到静态模块路径。可继续查看引用方、运行时注册点与源码。")
          : trace.length
            ? div(
                "entries",
                trace.map(([a, b, line, k]) =>
                  entry(
                    filePath(r, a) + ":" + line,
                    "→ " + filePath(r, b),
                    fileLink(r, a, line),
                    k,
                  ),
                ),
              )
            : div("hint", "这个文件本身就是已知程序入口。"),
      ),
      small("按最少模块边数回溯。路径可含静态再导出或条件导入；运行时是否执行由分支决定。"),
    );
  } else if (tab === "modules") {
    const outbound = d.modules,
      inbound = adj.input.get(i) || [];
    const pinned = outbound.filter((row) => r === 1 && catalog.locked?.[row[2]]);
    const lists = outbound
      .map(([ln, k, label, b]) => [
        filePath(r, i) + ":" + ln,
        "→ " + label + (b >= 0 ? " · " + filePath(r, b) : " · 外部或动态目标"),
        b >= 0 ? fileLink(r, b) : fileLink(r, i, ln),
        k,
        fileLink(r, i, ln),
      ])
      .concat(
        inbound.map(([a, b, ln, k]) => [
          filePath(r, a) + ":" + ln,
          "→ " + path,
          fileLink(r, a, ln),
          "被引用 · " + k,
          fileLink(r, a, ln),
        ]),
      );
    body = div(
      "",
      pinned.length
        ? div(
            "hint",
            "锁文件指定的跨仓包　",
            pinned.map((row) =>
              link(
                row[2] + " @ " + catalog.locked[row[2]].version,
                href("locked", { k: row[2] }),
                "pill",
              ),
            ),
          )
        : null,
      listWithFilter(
        lists,
        (row) =>
          div(
            "entry",
            badge(row[3]),
            div("grow", link(row[0], row[4]), txt("p", row[1])),
            link("打开目标", row[2], "pill"),
          ),
        (row) => row.slice(0, 4).join(" "),
        "筛选模块路径或导入方式",
      ),
    );
  } else if (tab === "defs") {
    body = listWithFilter(
      decls,
      ([ln, col, end, k, n]) =>
        div(
          "entry",
          badge(k),
          div(
            "grow",
            link(d.names[n], fileLink(r, i, ln)),
            small("　L" + ln + ":" + col + " – L" + end),
          ),
          link("引用图", fileLink(r, i, ln, "graph", { c: col }), "pill"),
          link("内部调用", fileLink(r, i, ln, "symbol", { c: col }), "pill"),
          link("使用点", fileLink(r, i, ln, "uses", { c: col }), "pill"),
        ),
      (row) => d.names[row[4]] + " " + row[3],
      "筛选声明名称或类型",
    );
  } else if (tab === "blocks") {
    const lines = d.text.split(/\r?\n/),
      blocks = d.blocks || [];
    body = listWithFilter(
      blocks,
      ([ln, col, end, k, parent]) =>
        div(
          "entry",
          badge(k),
          div(
            "grow",
            link((lines[ln - 1] || "").trim().slice(0, 220) || k, fileLink(r, i, ln)),
            txt(
              "p",
              "L" +
                ln +
                ":" +
                col +
                " – L" +
                end +
                (parent >= 0 ? " · 上层 " + blocks[parent][3] + " @ L" + blocks[parent][0] : ""),
            ),
          ),
          parent >= 0 ? link("上层分支", fileLink(r, i, blocks[parent][0]), "pill") : null,
        ),
      ([ln, col, end, k]) => k + " " + (lines[ln - 1] || ""),
      "筛选 if、case、await、return 或代码内容",
    );
  } else if (tab === "calls" || tab === "symbol") {
    const chosen = c ? decls.find((d) => d[0] === l && d[1] === c) : null;
    const applicable = chosen
      ? (d.calls || []).filter((row) => row[0] >= chosen[0] && row[0] <= chosen[2])
      : d.calls || [];
    const list = listWithFilter(
      applicable,
      ([ln, col, k, expr, b, dl, dc]) =>
        div(
          "entry",
          badge(k),
          div(
            "grow",
            link(expr, fileLink(r, i, ln)),
            txt(
              "p",
              "调用处 L" +
                ln +
                ":" +
                col +
                " · " +
                (b >= 0 ? filePath(r, b) + ":" + dl + ":" + dc : "动态调用或仓外目标"),
            ),
          ),
          b >= 0 ? link("声明 →", fileLink(r, b, dl), "pill") : null,
        ),
      (row) => row[3] + " " + filePath(r, row[4]),
      "筛选调用表达式或目标文件",
    );
    body = chosen
      ? div(
          "",
          div(
            "hint",
            d.names[chosen[4]] + " · L" + chosen[0] + " – L" + chosen[2] + "　",
            link("谁使用它 →", fileLink(r, i, l, "uses", { c })),
          ),
          small("按声明所在行范围收集，包含嵌套回调。"),
          list,
        )
      : list;
  } else if (tab === "refs") {
    const more = new Map((d.externalRefs || []).map((row) => [row[0] + ":" + row[1], row]));
    body = listWithFilter(
      refs,
      ([ln, col, k, n, b, dl, dc]) => {
        const outside = outsideRef(r, more.get(ln + ":" + col));
        return div(
          "entry",
          badge(k),
          div(
            "grow",
            link(d.names[n] + "　L" + ln + ":" + col, fileLink(r, i, ln, "source", { c: col })),
            txt(
              "p",
              b >= 0
                ? filePath(r, b) + ":" + dl + ":" + dc
                : outside?.label || "目标未在仓内静态定位",
            ),
          ),
          b >= 0
            ? link("声明 →", fileLink(r, b, dl, "source", { c: dc }), "pill")
            : outside
              ? link("定位 →", outside.url, "pill")
              : null,
        );
      },
      (row) =>
        d.names[row[3]] +
        " " +
        row[2] +
        " " +
        filePath(r, row[4]) +
        " " +
        (more.get(row[0] + ":" + row[1])?.[3] || ""),
      "筛选调用、类型、组件或名称",
    );
  } else if (tab === "uses") {
    const usage = d.incoming.concat(
      refs
        .filter((row) => row[4] === i)
        .map(([ln, col, k, n, b, dl, dc]) => [dl, dc, i, ln, col, k]),
    );
    const filtered = c ? usage.filter((row) => row[0] === l && row[1] === c) : usage;
    const nameByPos = new Map(decls.map(([ln, col, , k, n]) => [ln + ":" + col, d.names[n]]));
    const targetName = (row) => nameByPos.get(row[0] + ":" + row[1]) || "声明";
    body = div(
      "",
      c
        ? div(
            "hint",
            "当前目标 " + targetName([l, c]) + " · L" + l + ":" + c + "　",
            link("查看整个文件的使用点", fileLink(r, i, l, "uses")),
          )
        : null,
      listWithFilter(
        filtered,
        (row) =>
          entry(
            targetName(row) + " ← " + filePath(r, row[2]) + ":" + row[3] + ":" + row[4],
            "目标 L" + row[0] + ":" + row[1],
            fileLink(r, row[2], row[3]),
            row[5],
          ),
        (row) => targetName(row) + " " + filePath(r, row[2]) + " " + row[5],
        "筛选来源或目标声明",
      ),
    );
  } else {
    body = listWithFilter(
      d.sites,
      ([ln, k, expr, key, fixed]) =>
        div(
          "entry",
          badge(k),
          div("grow", link(key || expr, fileLink(r, i, ln)), txt("p", expr + " · L" + ln)),
          key ? link("查同名位置", href("find", { r, m: "sites", q: key }), "pill") : null,
        ),
      (row) => row.slice(1).join(" "),
      "筛选事件、通道、路由或装配调用",
    );
  }
  return [...head, section(tabs.find((x) => x[0] === tab)?.[1] || "文件详情", body)];
}
function coverage() {
  const fields = [
    ["跟踪文件", (r) => r.inventory.length],
    ["JS / TS 文件", (r) => r.counts.scripts],
    ["编译器声明", (r) => r.counts.declarations],
    ["JS / TS 标识符引用位置", (r) => r.counts.identifiers],
    ["JS / TS 可定位到同仓声明", (r) => r.counts.resolved],
    ["JS / TS 未能定位到同仓声明", (r) => r.counts.identifiers - r.counts.resolved],
    ["可定位到 TypeScript 标准库", (r) => r.counts.standardLibrary],
    ["可回到导入语句的引用位置", (r) => r.counts.importedBindings],
    ["调用、构造、组件标识符", (r) => r.counts.calls],
    ["Python / Swift 引用位置", (r) => r.native.refs],
    ["Python / Swift 可定位引用", (r) => r.native.resolved],
    ["调用表达式、构造和标签模板", (r) => r.counts.invocations + r.native.calls],
    ["控制流与异步位置", (r) => r.counts.controls + r.native.blocks],
    ["模块导入、导出与动态加载位置", (r) => r.counts.modules],
    ["服务端路由条件分支", (r) => r.routeCount],
    ["解析出的模块或文件链接", (r) => r.edgeCount],
    ["装配、路径、事件与清单记录", (r) => r.siteCount],
  ];
  const table = element(
    "table",
    {},
    element(
      "thead",
      {},
      element(
        "tr",
        {},
        ["口径", ...catalog.repos.map((r) => r.repo)].map((s) => txt("th", s)),
      ),
    ),
    element(
      "tbody",
      {},
      fields.map(([label, get]) =>
        element(
          "tr",
          {},
          txt("td", label),
          catalog.repos.map((r) => txt("td", num(get(r)))),
        ),
      ),
    ),
  );
  return [
    intro(
      "覆盖范围与读图口径",
      "每个基线文件都有独立入口。可以逐行对照源码、查看引用位置，或沿一条经核对的功能路径走读。",
    ),
    div(
      "grid",
      catalog.repos.map((r) =>
        panel(
          txt("h3", r.repo),
          ext(r.rev, "https://github.com/cjhyy/" + r.repo + "/tree/" + r.rev),
        ),
      ),
    ),
    section("索引核算", div("tablewrap", table)),
    section(
      "证据分层",
      div(
        "grid",
        panel(
          txt("h3", "源码与资源"),
          txt(
            "p",
            "文件清单取自两个固定 Git 树。每个文件都保留原始内容。二进制文件支持离线下载，图像和音频可直接预览。",
          ),
        ),
        panel(
          txt("h3", "符号与引用"),
          txt(
            "p",
            "JS / TS 使用 TypeScript 编译器定位标识符的仓内声明。动态属性、运行时注入、第三方依赖及无法判定的位置保留原表达式。重载和别名通常指向一个代表声明。标准库有单独的离线声明页，其他部分绑定可回到导入语句。",
          ),
        ),
        panel(
          txt("h3", "通信与加载"),
          txt(
            "p",
            "IPC、RPC、HTTP 和事件以调用位置、常量或表达式建索引。查同名位置可比较发起、注册、监听和移除；同名本身不能证明运行时连通。",
          ),
        ),
        panel(
          txt("h3", "运行路径"),
          txt(
            "p",
            "人工路径说明已核对的条件和分支。自动加载路径只沿已解析的模块边追踪。文档图描述源码行为，实际部署与运行时输入取决于环境。",
          ),
        ),
      ),
    ),
    section(
      "跨仓版本",
      div("toolbar", link("查看服务仓锁文件与主仓对应版本的源码 →", "#locked", "action")),
    ),
    section(
      "已知程序入口",
      div(
        "entries",
        link("查看完整包导出与进程入口 →", "#entrypoints", "action"),
        catalog.repos.flatMap((repo, r) =>
          seeds[r]
            .map((p) => [p, repo.inventory.findIndex((f) => f[0] === p), r])
            .filter((x) => x[1] >= 0)
            .map(([p, i, r]) => entry(p, repo.repo, fileLink(r, i), "入口")),
        ),
      ),
    ),
  ];
}
async function navigate() {
  if (mediaURL) {
    URL.revokeObjectURL(mediaURL);
    mediaURL = undefined;
  }
  const version = ++navVersion,
    hash = location.hash.slice(1) || "home",
    split = hash.indexOf("?"),
    name = split < 0 ? hash : hash.slice(0, split);
  const params = new URLSearchParams(split < 0 ? "" : hash.slice(split + 1));
  const render =
    {
      home,
      map: mapPage,
      bindings: bindingsPage,
      surfaces: surfacesPage,
      locked: lockedPage,
      entrypoints: entrypointsPage,
      routes: routesPage,
      matrix: matrixPage,
      server: serverPage,
      lib: libraryPage,
      tools: toolsPage,
      grep: fullTextPage,
      tree,
      stories,
      story,
      find,
      file: filePage,
      coverage,
    }[name] || home;
  document
    .querySelectorAll("nav a")
    .forEach((a) =>
      a.classList.toggle(
        "active",
        a.hash === "#" + ({ file: "tree", story: "stories" }[name] || name),
      ),
    );
  app.setAttribute("aria-busy", "true");
  try {
    const nodes = await render(params);
    if (version !== navVersion) return;
    app.replaceChildren(...nodes.filter((x) => x !== null && x !== undefined));
    app.dataset.route = location.hash;
    document.title = (app.querySelector("h1")?.textContent || "源码图谱") + " · CodeShell";
    window.scrollTo(0, 0);
  } catch (error) {
    if (version === navVersion)
      app.replaceChildren(empty(error.message), link("返回总图", "#home", "action"));
    console.error(error);
  } finally {
    if (version === navVersion) app.removeAttribute("aria-busy");
  }
}
try {
  document.documentElement.dataset.theme = localStorage.getItem("atlas-theme") || "light";
} catch {}
$("theme").onclick = () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem("atlas-theme", next);
  } catch {}
};
(async () => {
  catalog = await data("inventory");
  window.addEventListener("hashchange", navigate);
  await navigate();
})().catch((e) => app.replaceChildren(empty("图谱数据未能打开。" + e.message)));
