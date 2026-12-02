// Portable version of the same canvas. Only inflate the selected record in the browser.
const fs = require("node:fs"),
  path = require("node:path"),
  zlib = require("node:zlib");
const [atlas] = process.argv.slice(2),
  filename = "CodeShell-Flow.html";
const flowDir = path.join(atlas, "flow-data"),
  html = fs.readFileSync(path.join(atlas, "flow.html"), "utf8");
const at = html.indexOf('<script type="application/octet-stream" id="sceneData">');
if (at < 0) throw Error("Missing scene data");
const tmp = path.join(atlas, filename + ".tmp"),
  out = fs.openSync(tmp, "w");
const add = (key, value) =>
  fs.writeSync(
    out,
    '<script type="application/octet-stream" id="packed-' + key + '">' + value + "</script>\n",
  );
const zip = (value) => zlib.gzipSync(value, { level: 7 }).toString("base64");
try {
  fs.writeSync(out, html.slice(0, at));
  for (const file of fs.readdirSync(flowDir).filter((p) => p.endsWith(".js"))) {
    const js = fs.readFileSync(path.join(flowDir, file), "utf8"),
      [key, raw] = JSON.parse("[" + js.slice(js.indexOf("(") + 1, js.lastIndexOf(")")) + "]");
    add(key, raw);
  }
  for (const file of fs
    .readdirSync(path.join(atlas, "data"))
    .filter((p) => /^f[01]-\d+\.js$/.test(p))) {
    const js = fs.readFileSync(path.join(atlas, "data", file), "utf8"),
      group = JSON.parse(js.slice(js.indexOf("(") + 1, js.lastIndexOf(")")));
    for (const [key, raw] of Object.entries(group)) {
      const source = JSON.parse(zlib.gunzipSync(Buffer.from(raw, "base64")));
      const record = fs.existsSync(path.join(flowDir, key.replace(/^f/, "g") + ".js"))
        ? { names: source.names, refs: source.refs }
        : { text: source.text };
      add(key, zip(JSON.stringify(record)));
    }
  }
  const svg = fs
    .readFileSync(path.join(atlas, "execution-flow.svg"), "utf8")
    .replaceAll('href="flow.html#', 'href="' + filename + "#");
  add("staticSvg", zip(svg));
  fs.writeSync(out, html.slice(at));
} finally {
  fs.closeSync(out);
}
fs.renameSync(tmp, path.join(atlas, filename));
console.log(filename, fs.statSync(path.join(atlas, filename)).size);
