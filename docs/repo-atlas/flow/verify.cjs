// Verify the shipped offline records, coordinates and graph references against both snapshots.
const fs = require("node:fs"),
  path = require("node:path"),
  zlib = require("node:zlib"),
  assert = require("node:assert/strict");
const [work, atlas] = process.argv.slice(2),
  dir = path.join(atlas, "flow-data");
const read = (p) => JSON.parse(zlib.gunzipSync(fs.readFileSync(p)));
function shard(key) {
  const js = fs.readFileSync(path.join(dir, key + ".js"), "utf8");
  const [name, raw] = JSON.parse("[" + js.slice(js.indexOf("(") + 1, js.lastIndexOf(")")) + "]");
  assert.equal(name, key);
  return JSON.parse(zlib.gunzipSync(Buffer.from(raw, "base64")));
}
const html = fs.readFileSync(path.join(atlas, "flow.html"), "utf8");
const { all, links, revisions, counts } = JSON.parse(
  zlib.gunzipSync(Buffer.from(html.match(/id="sceneData">([^<]+)/)[1], "base64")),
);
const metrics = { files: 0, bodies: 0, nodes: 0, edges: 0 },
  kinds = {},
  scopes = new Map();
const [main, server] = ["codeshell", "codeshell-services"].map((repo, r) => {
  const base = path.join(work, repo),
    inv = read(path.join(base, "index/inventory.gz"));
  const catalog = shard("functions" + r).concat(shard("native-functions" + r)),
    files = new Map();
  catalog.forEach((row) => {
    const [file, fn] = row;
    if (!files.has(file)) files.set(file, []);
    files.get(file)[fn] = row;
  });
  const linesByFile = [],
    bodyCounts = [],
    destinations = new Map();
  for (const [f, [name, _, lineCount, kind]] of inv.entries()) {
    const covered = ["JS/TS", "其他代码"].includes(kind);
    assert.equal(files.has(f), covered, name);
    if (!covered) {
      linesByFile[f] = lineCount;
      continue;
    }
    const [src, lines, graphs] = shard("g" + r + "-" + f),
      rows = files.get(f);
    assert.equal(graphs.length, rows.length);
    const original = fs.readFileSync(path.join(base, "snapshot", name), "utf8");
    assert.equal(src, original);
    assert.equal(lines[0], 0);
    for (let j = 1; j < lines.length; j++) assert(src[lines[j] - 1] === "\n");
    linesByFile[f] = lines.length;
    bodyCounts[f] = graphs.length;
    metrics.files++;
    metrics.bodies += graphs.length;
    for (const [j, [nodes, edges, entry]] of graphs.entries()) {
      const [, id, title, start, end, aliases, outer] = rows[j];
      assert(id === j && start >= 0 && end >= start && end <= src.length && outer < rows.length);
      assert.equal(nodes[entry][0], "entry", name + ":" + title);
      metrics.nodes += nodes.length;
      metrics.edges += edges.length;
      for (const [kind, a, b, caption, target] of nodes) {
        kinds[kind] = (kinds[kind] || 0) + 1;
        assert(a >= start && b >= a && b <= end, name + " / " + title + " @" + a);
        if (!target) continue;
        if (target.length === 1) assert(target[0] >= 0 && target[0] < graphs.length);
        else if (target[1]) {
          const [to, ln, col] = target;
          assert(to >= 0 && to < inv.length && ln > 0 && col > 0);
          if (!destinations.has(to)) destinations.set(to, new Map());
          const targetLines = destinations.get(to);
          targetLines.set(ln, Math.max(col, targetLines.get(ln) || 0));
        } else assert(target[0] >= 0 && target[0] < inv.length);
      }
      for (const [a, b, label] of edges)
        assert(nodes[a] && nodes[b] && typeof label === "string", name + " / " + title);
      for (const [ln, c] of aliases) assert(ln > 0 && ln <= lines.length && c > 0);
      if (name.endsWith("/pet-dispatch-service.ts") && title.endsWith(".requestRoutedRun")) {
        assert(
          nodes.some(
            (n) =>
              n[0] === "condition" &&
              src.slice(n[1], n[2]) === "parseExternalRuntimeModelKey(model)",
          ),
        );
        assert(nodes.some((n) => n[0] === "call" && n[3].includes("requestWorker")));
        scopes.set("mimi", true);
      }
    }
  }
  for (const [to, targetLines] of destinations) {
    const name = inv[to][0],
      sourceLines = fs.readFileSync(path.join(base, "snapshot", name), "utf8").split(/\r?\n/);
    for (const [ln, col] of targetLines)
      assert(
        ln <= sourceLines.length && col <= sourceLines[ln - 1].length + 1,
        name + " L" + ln + ":" + col,
      );
  }
  return [inv, linesByFile, bodyCounts];
});
assert(scopes.has("mimi"));
const scenes = new Map(all.map((s) => [s.id, s]));
assert.equal(scenes.size, all.length);
for (const s of all) {
  assert.equal(s.geo.ns.length, s.n.length);
  assert.equal(s.geo.es.length, s.e.length);
  for (const n of s.n) {
    const [r, f, l, c] = n.s,
      repo = [main, server][r];
    assert(repo[0][f] && l >= 1 && l <= repo[1][f] && c >= 1, s.id + " " + n.t + " " + n.s);
  }
  s.e.forEach(([a, b], i) => {
    assert(s.n[a] && s.n[b] && s.geo.es[i].length >= 2, s.id);
  });
}
for (const [a, i, b, j] of links)
  assert(scenes.get(a)?.n[i] && scenes.get(b)?.n[j], JSON.stringify([a, i, b, j]));
assert.deepEqual(metrics, counts);
const svg = fs.readFileSync(path.join(atlas, "execution-flow.svg"), "utf8");
assert.equal(
  (svg.match(/<polyline /g) || []).length,
  all.reduce((n, s) => n + s.e.length, links.length),
);
assert.equal(
  (svg.match(/href="flow\.html#s=/g) || []).length,
  all.reduce((n, s) => n + s.n.length, links.length),
);
console.log(
  JSON.stringify({ revisions, flows: all.length, links: links.length, metrics, kinds }, null, 2),
);
