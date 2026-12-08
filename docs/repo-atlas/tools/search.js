// Search the verbatim text separately from the larger compiler records.
function fullTextPage(params) {
  const initialRepo = Number(params.get("r")) === 1 ? 1 : 0;
  const query = element("input", {
    type: "search",
    class: "search",
    value: params.get("q") || "",
    "aria-label": "检索原文",
    placeholder: "任意文字、配置值、命令或调用表达式",
  });
  const prefix = element("input", {
    value: params.get("p") || "",
    placeholder: "限定目录（可选）",
    "aria-label": "限定检索目录",
  });
  const matchCase = element("input", { type: "checkbox" });
  matchCase.checked = params.get("case") === "1";
  const go = element("button", { type: "submit", class: "action" }, "查找全文");
  let selectedRepo = initialRepo,
    run = 0;
  const scope = select(
    catalog.repos.map((repo, r) => [r, repo.repo]),
    initialRepo,
    (v) => {
      selectedRepo = Number(v);
    },
    "检索仓库",
  );
  const status = div("hint", "输入文字可查看文件、命中次数和每一处行列。");
  const results = div("");
  const form = element(
    "form",
    { class: "toolbar" },
    scope,
    query,
    prefix,
    element("label", {}, matchCase, " 区分大小写"),
    go,
  );
  const fold = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
  function occurrences(line, needle, strict, callback) {
    const text = strict ? line : fold(line);
    for (let pos = 0; (pos = text.indexOf(needle, pos)) !== -1; pos += needle.length) callback(pos);
  }
  async function scan() {
    const serial = ++run,
      r = selectedRepo,
      rev = navVersion,
      needle = matchCase.checked ? query.value : fold(query.value),
      root = prefix.value,
      strict = matchCase.checked;
    results.replaceChildren();
    history.replaceState(
      null,
      "",
      href("grep", { r, q: query.value, p: root, case: strict ? "1" : "0" }),
    );
    if (!needle) {
      status.textContent = "输入需要查找的文字。";
      return;
    }
    const inventory = catalog.repos[r].inventory,
      found = [];
    let total = 0,
      read = 0;
    const alive = () => rev === navVersion && serial === run;
    const groupSize = catalog.textGroupSize;
    try {
      for (let start = 0; start < inventory.length && alive(); start += groupSize) {
        if (
          !inventory
            .slice(start, start + groupSize)
            .some(([file, _, __, kind]) => kind !== "资源" && file.startsWith(root))
        )
          continue;
        const rows = await unpack("text" + r + "-" + Math.floor(start / groupSize));
        for (const [id, text] of rows) {
          if (!inventory[id][0].startsWith(root)) continue;
          read++;
          let n = 0;
          occurrences(text, needle, strict, () => n++);
          if (n) {
            found.push([id, n]);
            total += n;
          }
        }
        if (alive())
          status.textContent = "已检索 " + num(read) + " 份原文 · " + num(total) + " 处命中";
        await new Promise((done) => setTimeout(done, 0));
      }
      if (!alive()) return;
      status.textContent =
        num(read) + " 份原文 · " + num(found.length) + " 个匹配文件 · " + num(total) + " 处命中";
      status.dataset.done = "true";
      paginate(
        results,
        found,
        ([id, n]) => {
          const details = element(
            "details",
            { class: "panel" },
            element("summary", {}, filePath(r, id), "　", badge(num(n) + " 处")),
          );
          let opened = false;
          details.ontoggle = async () => {
            if (!details.open || opened) return;
            opened = true;
            try {
              const record = await data("f" + r + "-" + id);
              const lines = record.text.split(/\r?\n/),
                hits = [];
              lines.forEach((line, j) =>
                occurrences(line, needle, strict, (col) => hits.push([j + 1, col + 1])),
              );
              const list = div("");
              paginate(
                list,
                hits,
                ([line, col]) =>
                  entry(
                    "L" + line + ":" + col,
                    lines[line - 1].slice(Math.max(0, col - 61), col + needle.length + 105),
                    fileLink(r, id, line, "source", { c: col }),
                    "原文",
                  ),
                20,
              );
              details.append(list);
            } catch (error) {
              details.append(empty(error.message));
            }
          };
          return details;
        },
        24,
      );
    } catch (error) {
      if (alive()) status.textContent = error.message;
    }
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    delete status.dataset.done;
    void scan();
  };
  if (query.value) queueMicrotask(scan);
  return [
    intro(
      "离线全文检索",
      "在所选仓库的源码、配置、文档和测试原文中进行字面匹配。大小写选项作用于英文字母。",
    ),
    form,
    status,
    results,
  ];
}
