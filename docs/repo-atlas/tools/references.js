// Local evidence graph. The arrows use compiler-resolved reference sites,
// and call-like uses include JSX components. Grouping retains every location.
function referenceGraph(r, id, d, line, col) {
  const decl = col ? d.declarations.find((v) => v[0] === line && v[1] === col) : null;
  const inbound = d.incoming.concat(
    d.refs.filter((v) => v[4] === id).map((v) => [v[5], v[6], id, v[0], v[1], v[2]]),
  );
  const sides = [new Map(), new Map()];
  function add(side, peer, ln, target, kind, name, fromCol, toCol) {
    const map = sides[side];
    if (!map.has(peer)) map.set(peer, []);
    map.get(peer).push([ln, target, kind, name, fromCol, toCol]);
  }
  const names = new Map(d.declarations.map(([ln, c, end, k, n]) => [ln + ":" + c, d.names[n]]));
  for (const [dl, dc, peer, ln, c, k] of inbound) {
    if (!decl || (dl === line && dc === col))
      add(0, peer, ln, dl, k, names.get(dl + ":" + dc) || "声明", c, dc);
  }
  for (const [ln, c, k, n, peer, dl, dc] of d.refs) {
    if (peer >= 0 && (!decl || (ln >= decl[0] && ln <= decl[2])))
      add(1, peer, ln, dl, k, d.names[n], c, dc);
  }
  const body = div(""),
    search = element("input", {
      class: "search",
      type: "search",
      placeholder: "筛选相邻文件或符号",
      "aria-label": "筛选引用关系",
    });
  let filter = "",
    mode = "all",
    page = 0;
  const selectMode = select(
    [
      ["all", "全部已定位引用"],
      ["call", "仅调用、构造与组件"],
    ],
    mode,
    (v) => {
      mode = v;
      page = 0;
      draw();
    },
    "引用类型",
  );
  function group(side) {
    const arr = [];
    for (const [peer, items] of sides[side]) {
      const p = filePath(r, peer).toLowerCase();
      const selected = items.filter(
        (row) =>
          (mode !== "call" || ["调用", "组件", "构造"].includes(row[2])) &&
          (!filter || p.includes(filter) || row[3].toLowerCase().includes(filter)),
      );
      if (selected.length) arr.push([peer, selected]);
    }
    return arr.sort((a, b) => b[1].length - a[1].length || a[0] - b[0]);
  }
  function draw() {
    const groups = [group(0), group(1)],
      pages = Math.max(1, ...groups.map((g) => Math.ceil(g.length / 8)));
    page = Math.max(0, Math.min(page, pages - 1));
    body.replaceChildren();
    const slice = groups.map((g) => g.slice(page * 8, (page + 1) * 8)),
      height = Math.max(180, Math.max(...slice.map((g) => g.length)) * 48 + 80),
      mid = height / 2 + 10;
    const svg = svgNode("svg", {
      viewBox: "0 0 1000 " + height,
      role: "img",
      "aria-label": "源码引用邻接图",
    });
    function label(x, y, str, cls = "") {
      svg.append(
        svgNode("text", { x, y, "text-anchor": "middle", "font-size": 14, class: cls }, str),
      );
    }
    label(175, 22, "使用这里的声明", "kind");
    label(500, 22, "选中范围", "kind");
    label(825, 22, "这里引用的声明", "kind");
    function node(cx, cy, text, title, to, color = false) {
      const a = svgNode("a", { href: to, class: "graphnode" });
      a.append(
        svgNode("title", {}, title),
        svgNode("rect", {
          x: cx - 127,
          y: cy - 18,
          width: 254,
          height: 36,
          rx: 5,
          fill: color ? "var(--hero)" : "var(--tint)",
          stroke: "var(--line)",
        }),
        svgNode(
          "text",
          {
            x: cx,
            y: cy + 4,
            "text-anchor": "middle",
            "font-size": 13,
            class: color ? "selected" : "",
          },
          text.length > 31 ? text.slice(0, 28) + "…" : text,
        ),
      );
      svg.append(a);
    }
    for (const [side, list] of slice.entries())
      list.forEach(([peer, rows], j) => {
        const cy = mid + (j - (list.length - 1) / 2) * 48;
        const x1 = side ? 627 : 302,
          x2 = side ? 698 : 373,
          y1 = side ? mid : cy,
          y2 = side ? cy : mid;
        const curve =
          "M " +
          x1 +
          " " +
          y1 +
          " C " +
          (x1 + 34) +
          " " +
          y1 +
          " " +
          (x2 - 34) +
          " " +
          y2 +
          " " +
          x2 +
          " " +
          y2;
        svg.append(
          svgNode("path", { d: curve, fill: "none", stroke: "var(--accent)", "stroke-width": 1.4 }),
          svgNode("path", {
            d: "M" + (x2 - 5) + " " + (y2 - 3) + "l5 3 -5 3",
            fill: "none",
            stroke: "var(--accent)",
          }),
        );
        const p = filePath(r, peer);
        node(
          side ? 825 : 175,
          cy,
          short(p) + " · " + rows.length,
          p,
          fileLink(r, peer, side ? rows[0][1] : rows[0][0]),
        );
      });
    node(
      500,
      mid,
      decl ? d.names[decl[4]] : short(filePath(r, id)),
      filePath(r, id),
      fileLink(r, id, line),
      true,
    );
    const prev = button("上一组", () => {
        page--;
        draw();
      }),
      next = button("下一组", () => {
        page++;
        draw();
      });
    prev.disabled = page === 0;
    next.disabled = page + 1 >= pages;
    body.append(
      div(
        "pager",
        small(
          "引用方 " + num(groups[0].length) + " 个文件 · 目标 " + num(groups[1].length) + " 个文件",
        ),
        pages > 1 ? [prev, small(page + 1 + " / " + pages), next] : null,
      ),
      div("diagram", svg),
    );
    for (const [side, list] of slice.entries()) {
      if (!list.length) continue;
      body.append(
        section(
          side ? "引用目标与调用处" : "引用来源",
          div(
            "entries",
            list.map(([peer, rows]) => {
              const details = element(
                "details",
                { class: "panel" },
                element("summary", {}, filePath(r, peer), "　", small(num(rows.length) + " 处")),
              );
              details.addEventListener("toggle", () => {
                if (details.open && details.children.length === 1) {
                  const entries = div("");
                  paginate(
                    entries,
                    rows,
                    ([ln, dl, k, name, sc, dc]) =>
                      div(
                        "entry",
                        badge(k),
                        div(
                          "grow",
                          txt("b", name),
                          link(
                            "使用处 L" + ln + ":" + sc,
                            fileLink(r, side ? id : peer, ln, "source", { c: sc }),
                          ),
                          "　→　",
                          link(
                            "声明 L" + dl + ":" + dc,
                            fileLink(r, side ? peer : id, dl, "source", { c: dc }),
                          ),
                        ),
                      ),
                    20,
                  );
                  details.append(entries);
                }
              });
              return details;
            }),
          ),
        ),
      );
    }
  }
  search.oninput = () => {
    filter = search.value.toLowerCase().trim();
    page = 0;
    draw();
  };
  draw();
  return div(
    "",
    div("toolbar", search, selectMode),
    small(
      "每个框对应一个文件，数字是已定位的引用次数。点击节点进入源码；展开下方文件名可以核对每一处。",
    ),
    body,
  );
}

function outsideRef(r, row) {
  if (!row) return null;
  const [line, c, kind, name, first, second, third] = row;
  if (kind === "lib")
    return {
      label: "标准库 · " + name + ":" + first + ":" + second,
      url: href("lib", { k: name, l: first, c: second }),
    };
  return { label: "导入语句 · " + name, url: fileLink(r, first, second, "source", { c: third }) };
}
async function libraryPage(params) {
  const lib = await data("libs"),
    keys = Object.keys(lib.files).sort(),
    name = params.get("k") || keys[0],
    source = lib.files[name];
  if (!source) return [empty("找不到该标准库声明文件。")];
  const lines = source.split(/\r?\n/),
    focus = Math.max(1, Math.min(lines.length, Number(params.get("l")) || 1)),
    col = Number(params.get("c")) || 0;
  const first = Math.max(0, Math.min(Math.max(0, lines.length - 56), focus - 12)),
    last = Math.min(lines.length, first + 56),
    rows = div("source");
  function jump(l) {
    return href("lib", { k: name, l: Math.max(1, Math.min(lines.length, l)) });
  }
  for (let i = first; i < last; i++) {
    const row = div("srcrow" + (i + 1 === focus ? " hit" : "")),
      s = lines[i],
      code = element("code");
    if (i + 1 === focus && col > 0 && col <= s.length) {
      const tail = s.slice(col - 1),
        match = /^[\w$]+/.exec(tail)?.[0] || Array.from(tail)[0];
      code.append(
        s.slice(0, col - 1),
        element("mark", { class: "focuscol" }, match),
        tail.slice(match.length),
      );
    } else code.textContent = s;
    row.append(link(String(i + 1), jump(i + 1), "ln"), code);
    rows.append(row);
  }
  const lineInput = element("input", {
    type: "number",
    min: 1,
    max: lines.length,
    value: focus,
    "aria-label": "标准库行号",
  });
  const go = () => (location.hash = jump(Number(lineInput.value) || 1));
  lineInput.onkeydown = (e) => {
    if (e.key === "Enter") go();
  };
  return [
    intro("TypeScript 标准库声明", lib.version + " · " + name),
    div(
      "toolbar",
      select(
        keys.map((k) => [k, k]),
        name,
        (k) => (location.hash = href("lib", { k })),
        "标准库文件",
      ),
      link("↑ 前一段", jump(first - 25), "action"),
      link("↓ 后一段", jump(last + 12), "action"),
      lineInput,
      button("跳转", go),
    ),
    rows,
    element(
      "details",
      { class: "panel" },
      element("summary", {}, "TypeScript 许可"),
      element("pre", { class: "license" }, lib.license),
    ),
  ];
}
