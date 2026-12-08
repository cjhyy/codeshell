// Each non-empty cell retains every individual module edge, including duplicates
// on different lines. Local paths and type-only relations can be toggled separately.
async function matrixPage(params) {
  const repoId = Number(params.get("r")) === 1 ? 1 : 0,
    repo = catalog.repos[repoId],
    root = params.get("p") || "",
    edges = await data("edges" + repoId);
  const overall = root === "",
    includeTests = element("input", { type: "checkbox" }),
    includeTypes = element("input", { type: "checkbox" });
  includeTests.checked = params.get("test") === "1";
  includeTypes.checked = params.get("types") === "1";
  const canvas = div("matrix-scroll"),
    detail = div(""),
    summary = div("hint");
  let source = params.get("a") || "",
    target = params.get("b") || "";
  function grouping(p) {
    if (overall) return treeUnit(p);
    if (!p.startsWith(root)) return null;
    const tail = p.slice(root.length),
      split = tail.indexOf("/");
    return split < 0 ? "本层文件" : tail.slice(0, split + 1);
  }
  const assignments = repo.inventory.map(([p]) => grouping(p)),
    groups = [...new Set(assignments.filter((s) => s !== null))].sort();
  const ignored = repo.inventory.map(([p]) =>
    /(?:^|\/)(?:tests?|__tests__|__fixtures__)(?:\/|$)|\.(?:test|spec|fixture)\./.test(p),
  );
  function locationFor(group) {
    if (group === "本层文件" || group === "根目录") return root;
    return overall ? group + "/" : root + group;
  }
  function sync() {
    history.replaceState(
      null,
      "",
      href("matrix", {
        r: repoId,
        p: root,
        a: source,
        b: target,
        test: includeTests.checked ? "1" : "0",
        types: includeTypes.checked ? "1" : "0",
      }),
    );
  }
  function draw() {
    const pairs = new Map();
    let edgeCount = 0;
    for (const edge of edges) {
      const [a, b, line, kind] = edge,
        from = assignments[a],
        to = assignments[b];
      if (
        from === null ||
        to === null ||
        /文件链接|清单文件引用/.test(kind) ||
        (!includeTypes.checked && kind.includes("type")) ||
        (!includeTests.checked && (ignored[a] || ignored[b]))
      )
        continue;
      if (!pairs.has(from)) pairs.set(from, new Map());
      const row = pairs.get(from);
      if (!row.has(to)) row.set(to, []);
      row.get(to).push(edge);
      edgeCount++;
    }
    function show(from, to, changeHash) {
      source = from;
      target = to;
      if (changeHash) sync();
      const selected = pairs.get(from)?.get(to) || [],
        body = div("");
      const chips = div("chips");
      for (const name of new Set([from, to])) {
        if (!name) continue;
        const path = locationFor(name);
        chips.append(link("文件树 · " + name, href("tree", { r: repoId, p: path }), "pill"));
        if (path && path !== root)
          chips.append(
            link("展开 " + name + " 的内部关系 →", href("matrix", { r: repoId, p: path }), "pill"),
          );
      }
      paginate(
        body,
        selected,
        ([a, b, line, kind]) =>
          div(
            "entry",
            badge(kind),
            div(
              "grow",
              link(filePath(repoId, a) + ":" + line, fileLink(repoId, a, line)),
              small("　→　"),
              link(filePath(repoId, b), fileLink(repoId, b)),
            ),
          ),
        20,
      );
      detail.replaceChildren(
        ...(from && to
          ? [section(from + "　→　" + to, div("", chips, body))]
          : [empty("点击有数字的格子，查看这一对模块之间的所有导入位置。")]),
      );
    }
    const table = element("table", { class: "dep-matrix" }),
      head = element("tr", {}, element("th", { scope: "col" }, "引用方 ↓　目标 →"));
    for (const group of groups)
      head.append(element("th", { scope: "col", title: group }, element("span", {}, group)));
    table.append(element("thead", {}, head));
    const tbody = element("tbody");
    for (const from of groups) {
      const row = element("tr", {}, element("th", { scope: "row" }, from));
      for (const to of groups) {
        const records = pairs.get(from)?.get(to) || [],
          cell = element("td");
        if (records.length) {
          const choice = button(
            num(records.length),
            () => {
              table.querySelector("[aria-pressed=true]")?.setAttribute("aria-pressed", "false");
              choice.setAttribute("aria-pressed", "true");
              show(from, to, true);
              detail.scrollIntoView({ block: "start" });
            },
            "cell-weight level-" + Math.min(4, Math.floor(Math.log10(records.length)) + 1),
          );
          choice.title = from + " → " + to + " · " + num(records.length) + " 处";
          choice.setAttribute("aria-label", choice.title);
          choice.setAttribute("aria-pressed", String(source === from && target === to));
          cell.append(choice);
        } else cell.append(element("span", { "aria-label": "0" }, "·"));
        row.append(cell);
      }
      tbody.append(row);
    }
    table.append(tbody);
    canvas.replaceChildren(table);
    summary.textContent = num(groups.length) + " 个范围 · " + num(edgeCount) + " 处已定位模块依赖";
    show(source, target, false);
  }
  includeTests.onchange = includeTypes.onchange = () => {
    sync();
    draw();
  };
  draw();
  return [
    intro(
      "模块依赖矩阵",
      "行引用列。数字是该范围之间可以回到具体语句的模块引用次数。点击数字查看明细，进入目录可以继续按下一层展开。",
    ),
    div(
      "toolbar",
      select(
        catalog.repos.map((r, i) => [i, r.repo]),
        repoId,
        (r) => (location.hash = href("matrix", { r })),
        "依赖矩阵仓库",
      ),
      element("label", {}, includeTests, " 包含测试"),
      element("label", {}, includeTypes, " 包含纯类型依赖"),
      link("对照跨仓版本 →", "#locked", "action"),
      root ? link("返回全仓矩阵", href("matrix", { r: repoId }), "action") : null,
    ),
    root ? breadcrumbs(repoId, root.replace(/\/$/, "")) : null,
    summary,
    canvas,
    detail,
  ];
}
