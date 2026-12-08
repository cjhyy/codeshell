// Binary treemap of tracked leaves. Area measures file count, including binary files.
const forestCache = new Map();
function forest(r) {
  if (forestCache.has(r)) return forestCache.get(r);
  const root = { label: catalog.repos[r].repo, path: "", count: 0, children: new Map() };
  const byPath = new Map([["", root]]);
  catalog.repos[r].inventory.forEach(([name], id) => {
    let n = root,
      p = "";
    n.count++;
    const parts = name.split("/");
    parts.forEach((label, i) => {
      const last = i === parts.length - 1;
      p += label + (last ? "" : "/");
      if (!n.children.has(label)) {
        const child = { label, path: p, count: 0, children: new Map(), id: last ? id : null };
        n.children.set(label, child);
        byPath.set(p, child);
      }
      n = n.children.get(label);
      n.count++;
    });
  });
  const result = { root, byPath };
  forestCache.set(r, result);
  return result;
}
function partition(nodes, x, y, w, h, emit) {
  if (!nodes.length) return;
  if (nodes.length === 1) {
    emit(nodes[0], x, y, w, h);
    return;
  }
  const sum = nodes.reduce((n, v) => n + v.count, 0);
  let k = 1,
    a = nodes[0].count;
  while (k < nodes.length - 1 && Math.abs(a + nodes[k].count - sum / 2) < Math.abs(a - sum / 2)) {
    a += nodes[k].count;
    k++;
  }
  const frac = a / sum;
  if (w >= h) {
    partition(nodes.slice(0, k), x, y, w * frac, h, emit);
    partition(nodes.slice(k), x + w * frac, y, w * (1 - frac), h, emit);
  } else {
    partition(nodes.slice(0, k), x, y, w, h * frac, emit);
    partition(nodes.slice(k), x, y + h * frac, w, h * (1 - frac), emit);
  }
}
function mapPage(params, preview = false) {
  const r = Number(params.get("r")) === 1 ? 1 : 0,
    { root, byPath } = forest(r),
    p = params.get("p") || "";
  const folder = byPath.get(p)?.children.size ? byPath.get(p) : root,
    full = params.get("v") === "all";
  const children = [...folder.children.values()].sort(
    (a, b) => b.count - a.count || a.label.localeCompare(b.label),
  );
  const canvas = element("canvas", {
      class: "atlasmap",
      "aria-label": "当前范围 " + num(folder.count) + " 个文件的面积图，文件和目录也列在下方",
    }),
    hint = div("hint", "移动指针可查看路径，点击目录放大，点击文件打开源码。");
  function target(n) {
    return n.children.size
      ? href("map", { r, p: n.path, v: full ? "all" : "dir" })
      : fileLink(r, n.id);
  }
  let hit = [];
  const colors = [
    "#a9d3b2",
    "#9fd0c8",
    "#aac5dc",
    "#dfc893",
    "#cab6d7",
    "#ebc3b0",
    "#b1cd93",
    "#aebde0",
  ];
  function draw() {
    if (!canvas.isConnected) return;
    const w = canvas.clientWidth,
      h = canvas.clientHeight;
    if (!w || !h) return;
    const scale = window.devicePixelRatio || 1;
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);
    ctx.clearRect(0, 0, w, h);
    hit = [];
    function tile(n, x, y, width, height, level, idx) {
      if (width <= 0 || height <= 0) return;
      ctx.fillStyle = colors[idx % colors.length];
      ctx.fillRect(x, y, width, height);
      ctx.strokeStyle = level === 0 ? "#20433e" : "rgba(24,65,52,.36)";
      ctx.lineWidth = level === 0 ? 1.8 : 0.6;
      ctx.strokeRect(x, y, width, height);
      hit.push([x, y, width, height, n]);
      const readable = width > 82 && height > 32;
      let head = readable ? 22 : 0;
      const descend = n.children.size && (full || (level === 0 && width > 116 && height > 73));
      if (descend) {
        const kids = [...n.children.values()].sort(
          (a, b) => b.count - a.count || a.label.localeCompare(b.label),
        );
        const pad = width > 45 && height > 30 ? 2 : 0;
        if (width > 2 * pad && height > head + 2 * pad)
          partition(
            kids,
            x + pad,
            y + head + pad,
            width - 2 * pad,
            height - head - 2 * pad,
            (k, kx, ky, kw, kh) => tile(k, kx, ky, kw, kh, level + 1, idx + (level > 0 ? 1 : 0)),
          );
      }
      if (readable) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(x + 2, y + 2, width - 4, Math.min(25, height - 4));
        ctx.clip();
        ctx.fillStyle = "#173b34";
        ctx.font = (level === 0 ? "600 14px" : "12px") + " system-ui, sans-serif";
        ctx.fillText(n.label + (n.children.size ? "  ·  " + num(n.count) : ""), x + 6, y + 16);
        ctx.restore();
      }
    }
    let idx = 0;
    partition(children, 0, 0, w, h, (n, x, y, ww, hh) => tile(n, x, y, ww, hh, 0, idx++));
  }
  function at(e) {
    const b = canvas.getBoundingClientRect(),
      x = e.clientX - b.left,
      y = e.clientY - b.top;
    for (let j = hit.length - 1; j >= 0; j--) {
      const [a, b, w, h, n] = hit[j];
      if (x >= a && x <= a + w && y >= b && y <= b + h) return n;
    }
  }
  canvas.onpointermove = (e) => {
    const n = at(e);
    if (n)
      hint.textContent =
        n.path + "　" + (n.children.size ? num(n.count) + " 个文件 · 点击展开" : "点击查看源码");
  };
  canvas.onclick = (e) => {
    const n = at(e);
    if (n) location.hash = target(n);
  };
  const obs = new ResizeObserver(() => {
    if (canvas.isConnected) draw();
    else obs.disconnect();
  });
  requestAnimationFrame(() => {
    if (canvas.isConnected) {
      obs.observe(canvas);
      draw();
    }
  });
  if (preview) return div("preview-map", canvas, hint);
  const crumbs = div("crumbs", link(root.label, href("map", { r, v: full ? "all" : "dir" })));
  let path = "";
  for (const part of folder.path.split("/").filter(Boolean)) {
    path += part + "/";
    crumbs.append(" / ", link(part, href("map", { r, p: path, v: full ? "all" : "dir" })));
  }
  const list = div("");
  paginate(
    list,
    children,
    (n) => entry(n.label, n.path, target(n), n.children.size ? num(n.count) + " 文件" : "文件"),
    24,
  );
  return [
    intro(
      "全仓文件地图",
      "面积按文件数计算。全文件模式把每个受 Git 跟踪的文件绘成一个叶节点；逐层放大可读到小目录和文件名。",
    ),
    div(
      "toolbar",
      select(
        catalog.repos.map((v, i) => [i, v.repo]),
        r,
        (v) => (location.hash = href("map", { r: v })),
        "选择仓库",
      ),
      link(
        "目录层级",
        href("map", { r, p: folder.path, v: "dir" }),
        "chip" + (!full ? " active" : ""),
      ),
      link(
        "全部文件",
        href("map", { r, p: folder.path, v: "all" }),
        "chip" + (full ? " active" : ""),
      ),
      small(num(folder.count) + " 个文件"),
    ),
    crumbs,
    canvas,
    hint,
    div(
      "toolbar",
      $("d-poster")
        ? button("导出包含全部文件名的 SVG 总图", async () => {
            const raw = await unpack("poster", true);
            const basename = location.pathname.split("/").pop() || "atlas-full.html";
            const content = raw.replaceAll(
              'href="index.html#file',
              'href="' + encodeURIComponent(decodeURIComponent(basename)) + "#file",
            );
            const url = URL.createObjectURL(new Blob([content], { type: "image/svg+xml" }));
            const save = element("a", { href: url, download: "repo-map.svg" });
            save.click();
            setTimeout(() => URL.revokeObjectURL(url), 60000);
          })
        : ext("打开包含全部文件名的 SVG 总图 ↗", "repo-map.svg"),
    ),
    section("当前位置", list),
  ];
}
