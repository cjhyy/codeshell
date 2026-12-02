const fs = require("node:fs"),
  path = require("node:path"),
  zlib = require("node:zlib"),
  layout = require("./layout.cjs");
const [jsonFile, atlas] = process.argv.slice(2);
const { stories, links, files, revisions } = JSON.parse(fs.readFileSync(jsonFile));
const dir = path.join(atlas, "flow-data");
const counts = JSON.parse(fs.readFileSync(path.join(dir, "counts.json")));
const native = JSON.parse(fs.readFileSync(path.join(dir, "native-counts.json")));
for (const key of Object.keys(counts)) counts[key] += native[key];
const root = __dirname,
  all = [];
require("./route-flow.cjs")(stories, links, dir);
for (const s of stories) {
  const graph = layout(
    s.n,
    s.e,
    s.xy,
    s.detailRoute && s.n.length > 9 ? "TB" : "LR",
    s.detailRoute,
  );
  s.geo = graph;
  s.w = graph.w + 36;
  s.h = graph.h + 66;
  all.push(s);
}
const order = [
  "overview",
  "desktop",
  "mimi",
  "external-mimi",
  "engine",
  "loop",
  "delegate",
  "server",
  "http-request",
  "hub",
  "project",
  "cloud",
  "accounts",
  "signup",
  "links",
  "mobile",
  "phone-turn",
  "capability",
  "extensions",
  "panel-window",
  "tooling",
  "terminal",
  "channels",
  "inbox",
  "long",
  "build",
];
all.sort(
  (a, b) =>
    (order.includes(a.id) ? order.indexOf(a.id) : 100) -
    (order.includes(b.id) ? order.indexOf(b.id) : 100),
);
const groups = [...new Set(all.map((s) => s.g))],
  zones = [];
let y = 32;
for (const group of groups) {
  const arr = all.filter((s) => s.g === group),
    start = y;
  // Pack unequal-height branches against a skyline. A tall handler does not
  // force hundreds of unrelated branches onto a new, nearly empty row.
  const pitch = 250,
    width = group === "运行路径" ? 12000 : 30000;
  const skyline = Array(
    Math.max(Math.ceil(width / pitch), ...arr.map((s) => Math.ceil((s.w + 64) / pitch))),
  ).fill(0);
  let maxX = 0;
  for (const s of arr) {
    const span = Math.ceil((s.w + 64) / pitch);
    let at = 0,
      top = Infinity;
    for (let i = 0; i + span <= skyline.length; i++) {
      const projected = Math.max(...skyline.slice(i, i + span));
      if (projected < top) {
        at = i;
        top = projected;
      }
    }
    s.x = 32 + at * pitch;
    s.y = start + 48 + top;
    skyline.fill(top + s.h + 68, at, at + span);
    maxX = Math.max(maxX, s.x + s.w + 64);
  }
  y = start + Math.max(...skyline) + 94;
  zones.push({ t: group, x: 24, y: start, w: maxX - 64, h: y - start - 50 });
}
const domain = { all, links, files, revisions, counts, zones, native };
const parserPath = require.resolve(process.env.ATLAS_TYPESCRIPT || "typescript");
const tsRoot = path.resolve(path.dirname(parserPath), "..");
const notices = ["LICENSE.txt", "ThirdPartyNoticeText.txt"]
  .map((n) => fs.readFileSync(path.join(tsRoot, n), "utf8").replaceAll("*/", "* /"))
  .join("\n");
const parserSource = "/*!\n" + notices + "\n*/\n" + fs.readFileSync(parserPath, "utf8");
fs.writeFileSync(
  path.join(dir, "parser.js"),
  'flowReceive("parser","' +
    zlib.gzipSync(JSON.stringify(parserSource), { level: 7 }).toString("base64") +
    '");\n',
);
const encoded = zlib.gzipSync(JSON.stringify(domain), { level: 7 }).toString("base64");
const html = fs
  .readFileSync(path.join(root, "shell.html"), "utf8")
  .replace("/* FLOW_CSS */", () => fs.readFileSync(path.join(root, "flow.css"), "utf8"))
  .replace(
    "<!-- FLOW_DATA -->",
    () => '<script type="application/octet-stream" id="sceneData">' + encoded + "</script>",
  )
  .replace("/* FLOW_JS */", () =>
    ["vendor/dagre-1.1.5.min.cjs", "ortho.cjs", "layout.cjs", "evaluation.cjs", "view.js"]
      .map((n) => fs.readFileSync(path.join(root, n), "utf8"))
      .join("\n;\n"),
  );
fs.writeFileSync(path.join(atlas, "flow.html"), html);
fs.writeFileSync(
  path.join(dir, "board.json"),
  JSON.stringify(
    {
      flows: all.length,
      steps: all.reduce((n, s) => n + s.n.length, 0),
      connections: all.reduce((n, s) => n + s.e.length, 0),
      bridges: links.length,
      ...counts,
    },
    null,
    2,
  ),
);
const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[ch],
  );
const sceneIndex = new Map(all.map((s) => [s.id, s]));
function staticBridge([a, i, b, j, label], index) {
  const A = sceneIndex.get(a),
    B = sceneIndex.get(b),
    start = A.geo.ns[i],
    end = B.geo.ns[j];
  const from = [A.x + 18 + start.x, A.y + A.h],
    to = [B.x + 18 + end.x, B.y];
  const lane = 14 + (index % 8) * 4,
    rail = Math.min(A.x, B.x) - 12 - (index % 4) * 3;
  const pts = [
    from,
    [from[0], from[1] + lane],
    [rail, from[1] + lane],
    [rail, to[1] - lane],
    [to[0], to[1] - lane],
    to,
  ];
  return (
    '<a href="flow.html#s=' +
    encodeURIComponent(b) +
    "&amp;n=" +
    j +
    '"><title>' +
    esc(A.t + " / " + A.n[i].t + " → " + label + " → " + B.t + " / " + B.n[j].t) +
    '</title><polyline points="' +
    pts.map((p) => p.join(",")).join(" ") +
    '" fill="none" stroke="#789c94" stroke-opacity=".63" stroke-dasharray="5 4" marker-end="url(#arr)"/></a>'
  );
}
const color = {
  entry: "#18785f",
  step: "#395ba6",
  call: "#395ba6",
  condition: "#a86c18",
  branch: "#9d671c",
  storage: "#8461ac",
  end: "#1d775f",
  error: "#ae533f",
};
const width = Math.ceil(Math.max(...all.map((s) => s.x + s.w)) + 32);
let svg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="' +
  width +
  '" height="' +
  Math.ceil(y) +
  '" viewBox="0 0 ' +
  width +
  " " +
  Math.ceil(y) +
  '"><title>CodeShell 执行流程总图</title><defs><marker id="arr" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L8 4L0 8Z" fill="#607c89"/></marker></defs><rect width="100%" height="100%" fill="#f0f5f6"/><g font-family="system-ui,sans-serif">';
svg += '<g id="cross-flow">' + links.map(staticBridge).join("") + "</g>";
for (const zone of zones)
  svg +=
    '<text x="' +
    zone.x +
    '" y="' +
    (zone.y + 20) +
    '" font-size="25" fill="#133a42">' +
    esc(zone.t) +
    "</text>";
for (const s of all) {
  svg +=
    '<g transform="translate(' +
    s.x +
    " " +
    s.y +
    ')"><rect width="' +
    s.w +
    '" height="' +
    s.h +
    '" rx="12" fill="#fff" stroke="#adc6ca"/><text x="18" y="29" font-size="18" fill="#193d46">' +
    esc(s.t) +
    '</text><g transform="translate(18 44)">';
  s.e.forEach(([a, b, label, kind], i) => {
    const pts = s.geo.es[i];
    svg +=
      '<polyline points="' +
      pts.map((p) => p.join(",")).join(" ") +
      '" fill="none" stroke="#607c89" stroke-width="1.8" ' +
      (["ref", "error"].includes(kind) ? 'stroke-dasharray="5 4" ' : "") +
      'marker-end="url(#arr)"/>';
    if (label) {
      const p = pts[Math.floor(pts.length / 2)];
      svg +=
        '<text x="' +
        (p[0] + 3) +
        '" y="' +
        (p[1] - 5) +
        '" fill="#36535d" font-size="10">' +
        esc(label) +
        "</text>";
    }
  });
  s.n.forEach((n, i) => {
    const g = s.geo.ns[i],
      x = g.x - g.w / 2,
      yy = g.y - g.h / 2;
    const stroke = color[n.k] || color.step;
    const gate = ["branch", "condition", "loop", "switch"].includes(n.k),
      terminal = ["entry", "end", "return", "error", "throw"].includes(n.k);
    const fill = gate
      ? "#fff4d6"
      : terminal
        ? "#e6f5ed"
        : n.k === "storage"
          ? "#f3ecfa"
          : "#eff4fa";
    const shape = gate
      ? '<path d="M12 0H' +
        (g.w - 12) +
        "L" +
        g.w +
        " " +
        g.h / 2 +
        "L" +
        (g.w - 12) +
        " " +
        g.h +
        "H12L0 " +
        g.h / 2 +
        'Z"'
      : '<rect width="' + g.w + '" height="' + g.h + '" rx="' + (terminal ? g.h / 2 : 8) + '"';
    let text = n.t.replace(/\s+/g, " "),
      rows = [""];
    let used = 0;
    for (const ch of text) {
      const delta = ch.charCodeAt(0) > 255 ? 1 : 0.56;
      if (used + delta > (g.w - 28) / 13) {
        if (rows.length === 2) {
          rows[1] += "…";
          break;
        }
        rows.push("");
        used = 0;
      }
      rows[rows.length - 1] += ch;
      used += delta;
    }
    svg +=
      '<a href="flow.html#s=' +
      encodeURIComponent(s.id) +
      "&amp;n=" +
      i +
      '"><title>' +
      esc(n.t + " · " + files[n.s[0]][n.s[1]] + ":" + n.s[2]) +
      '</title><g transform="translate(' +
      x +
      " " +
      yy +
      ')">' +
      shape +
      ' fill="' +
      fill +
      '" stroke="' +
      stroke +
      '"/>';
    rows.forEach((row, j) => {
      svg +=
        '<text x="13" y="' +
        ((rows.length === 1 ? 26 : 18) + j * 15) +
        '" fill="#16373d" font-size="13">' +
        esc(row) +
        "</text>";
    });
    svg +=
      '<text x="13" y="' +
      (g.h - 8) +
      '" fill="#55747b" font-size="10">' +
      esc(files[n.s[0]][n.s[1]].split("/").pop().slice(0, 21) + ":" + n.s[2]) +
      "</text></g></a>";
  });
  svg += "</g></g>";
}
fs.writeFileSync(path.join(atlas, "execution-flow.svg"), svg + "</g></svg>\n");
console.log(fs.readFileSync(path.join(dir, "board.json"), "utf8"));

// Keep existing deep source bookmarks while normal opens land directly on the flow.
const indexFile = path.join(atlas, "index.html"),
  entry = fs.readFileSync(indexFile, "utf8");
if (!entry.includes("execution-flow-start"))
  fs.writeFileSync(
    indexFile,
    entry.replace(
      "</head>",
      '<!-- execution-flow-start --><script>if(!location.hash)location.replace("flow.html")</script></head>',
    ),
  );
for (const [filename, id, title] of [
  ["mimi-chat.html", "mimi", "桌面 Mimi 聊天流程"],
  ["server.html", "http-request", "Server 请求流程"],
]) {
  const loc = "flow.html#s=" + id;
  fs.writeFileSync(
    path.join(atlas, filename),
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>' +
      title +
      '</title><meta http-equiv="refresh" content="0;url=' +
      loc +
      '"><a href="' +
      loc +
      '">' +
      title +
      "</a></html>",
  );
}

const guide = fs
  .readFileSync(path.join(root, "README.md"), "utf8")
  .split("## 生成与核验")[0]
  .replace("[固定的两份源码快照](../README.md)", "固定的两份源码快照");
fs.writeFileSync(path.join(atlas, "使用说明.md"), guide);
