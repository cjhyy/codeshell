// Replace each path guard with its actual condition-successor graph. Leaving the
// handler becomes a source-linked continuation in the enclosing function.
const fs = require("node:fs"),
  path = require("node:path"),
  zlib = require("node:zlib");
const read = (root, key) => {
  const js = fs.readFileSync(path.join(root, key + ".js"), "utf8");
  return JSON.parse(
    zlib.gunzipSync(
      Buffer.from(
        JSON.parse("[" + js.slice(js.indexOf("(") + 1, js.lastIndexOf(")")) + "]")[1],
        "base64",
      ),
    ),
  );
};
function line(starts, offset) {
  let a = 0,
    b = starts.length;
  while (a + 1 < b) {
    const m = (a + b) >> 1;
    if (starts[m] <= offset) a = m;
    else b = m;
  }
  return a + 1;
}
const clean = (t) => t.replace(/\s+/g, " ").trim();
const title = {
  step: "执行",
  condition: "判断",
  loop: "循环",
  call: "调用",
  return: "返回",
  load: "载入",
  end: "完成",
  await: "等待",
  catch: "捕获",
  finally: "清理",
  throw: "抛出",
  error: "异常离开",
  callback: "定义回调",
};
module.exports = function expandRoutes(stories, links, dir) {
  const routeTargets = new Map(),
    exits = [],
    redirects = new Map();
  let cachedFile = "",
    data;
  for (const s of stories.filter((s) => s.id.startsWith("route-"))) {
    const first = s.n[0],
      [r, f, ln] = first.s,
      key = "g" + r + "-" + f;
    if (key !== cachedFile) {
      data = read(dir, key);
      cachedFile = key;
    }
    const [src, starts, graphs] = data,
      rawTest = clean(first.ex);
    let best;
    for (const [fn, [ns, es]] of graphs.entries()) {
      for (const [i, [kind, a, b, caption]] of ns.entries()) {
        if (kind !== "condition" || !["if", "case"].includes(caption)) continue;
        const distance = Math.abs(line(starts, a) - ln);
        if (distance < 16 && clean(src.slice(a, b)) === rawTest && (!best || distance < best.dist))
          best = { fn, ns, es, gate: i, dist: distance };
      }
    }
    if (!best) throw Error("Missing path guard " + s.id + " " + first.ex);
    const { fn, ns, es, gate } = best,
      adj = new Map(),
      present = new Set([graphs[fn][2]]);
    for (const [a, b, label] of es) {
      if (!adj.has(a)) adj.set(a, []);
      adj.get(a).push([b, label]);
      present.add(a);
      present.add(b);
    }
    const rawToView = new Map([...present].sort((a, b) => a - b).map((raw, i) => [raw, i]));
    const ids = new Map(),
      nodes = [],
      edges = [],
      pend = [gate],
      visited = new Set(),
      boundary = new Set();
    const [lower, upper] = s.branchLines;
    function enroll(raw) {
      if (ids.has(raw)) return ids.get(raw);
      const [kind, a, b, cap] = ns[raw],
        l = line(starts, a),
        local = nodes.length;
      ids.set(raw, local);
      const snippet = clean(src.slice(a, b)).slice(0, 200),
        op = title[kind] || kind;
      const t =
        raw === gate
          ? "匹配 " + rawTest
          : kind === "call"
            ? "调用 " + cap
            : kind === "condition"
              ? (cap === "if" ? "判断 " : cap + " ") + snippet
              : kind === "step"
                ? snippet
                : op + " " + (cap && cap !== kind ? cap : snippet);
      nodes.push({
        t: t.trim(),
        k: kind,
        s: [r, f, l, a - starts[l - 1] + 1],
        code: snippet,
        ex: raw === gate ? first.ex : "",
        into: [r, f, fn, rawToView.get(raw)],
      });
      return local;
    }
    enroll(gate);
    routeTargets.set([r, f, fn, gate].join("/"), s.id);
    while (pend.length) {
      const raw = pend.shift();
      if (visited.has(raw)) continue;
      visited.add(raw);
      const a = enroll(raw);
      for (const [dest, label] of adj.get(raw) || []) {
        const b = enroll(dest);
        edges.push([a, b, label, label === "可能抛错" ? "error" : ""]);
        const at = line(starts, ns[dest][1]),
          jumpOutside =
            at < lower || at > upper || (raw === gate && ["否", "不匹配"].includes(label));
        if (jumpOutside || visited.size >= 70) {
          if (!visited.has(dest)) boundary.add(dest);
        } else if (!visited.has(dest)) pend.push(dest);
      }
    }
    for (const raw of boundary) {
      if (visited.has(raw)) continue;
      const index = ids.get(raw);
      if (raw !== gate) {
        nodes[index].ex = "此处接回所属函数。展开函数流程可沿控制流继续。";
        exits.push([s.id, index, [r, f, fn, raw].join("/")]);
      }
    }
    const go = adj.get(gate) || [];
    redirects.set(s.id, [0, ids.get(go[0]?.[0]) ?? 0, ids.get(go[1]?.[0]) ?? 0]);
    s.n = nodes;
    s.e = edges;
    s.detailRoute = true;
    s.g = "Server 路径判断";
    delete s.branchLines;
  }
  for (const link of links) {
    if (redirects.has(link[0])) link[1] = redirects.get(link[0])[link[1]];
    if (redirects.has(link[2])) link[3] = redirects.get(link[2])[link[3]];
  }
  for (const [s, i, key] of exits) {
    const next = routeTargets.get(key);
    if (next && next !== s) links.push([s, i, next, 0, "继续匹配请求"]);
  }
};
