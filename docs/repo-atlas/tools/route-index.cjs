// Pair the source index's HTTP expressions with the exact TypeScript branch body.
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const ts = require(process.env.ATLAS_TYPESCRIPT || "typescript");
const [repo, snapshot, index] = process.argv.slice(2);
const paths = JSON.parse(fs.readFileSync(path.join(index, "paths.json"), "utf8"));
const rows = [];
for (const [id, file] of paths.entries()) {
  const relevant =
    repo === "codeshell" ? file.startsWith("packages/server/src/") : file.startsWith("apps/");
  if (
    !relevant ||
    !/\.[mc]?[jt]sx?$/.test(file) ||
    /__fixtures__|__tests__|\.(?:test|spec|fixture)\./.test(file)
  )
    continue;
  const rec = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(index, id + ".gz"))));
  const candidates = rec.sites.filter((s) => ["路由条件", "路由匹配", "路径字面量"].includes(s[1]));
  if (!candidates.length) continue;
  const source = fs.readFileSync(path.join(snapshot, file), "utf8");
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const line = (pos) => tree.getLineAndCharacterOfPosition(pos).line + 1;
  const compact = (node) => node.getText(tree).replace(/\s+/g, " ").trim();
  function visit(node) {
    let condition, body, end;
    if (ts.isIfStatement(node)) {
      condition = node.expression;
      body = node.thenStatement;
      end = body.end;
    } else if (
      ts.isCaseClause(node) &&
      /(?:path|pathname|route)$/.test(node.parent.parent.expression?.getText(tree) || "")
    ) {
      condition = node.expression;
      body = node.statements[0] || condition;
      end = node.end;
    }
    if (condition) {
      const first = line(condition.getStart(tree)),
        last = line(condition.end - 1);
      const keys = [
        ...new Set(
          candidates
            .filter(
              ([ln, kind, expr, key]) =>
                ln >= first &&
                ln <= last &&
                key &&
                (kind !== "路径字面量" ||
                  /(?:pathname|\bpath\b|\.url|route)/.test(compact(condition)) ||
                  ts.isCaseClause(node)),
            )
            .map((s) => s[3]),
        ),
      ];
      if (keys.length)
        rows.push([
          id,
          line(node.getStart(tree)),
          compact(condition),
          keys,
          line(body.getStart(tree)),
          line(Math.max(body.getStart(tree), end - 1)),
        ]);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
}
fs.writeFileSync(path.join(index, "routes.gz"), zlib.gzipSync(JSON.stringify(rows)));
