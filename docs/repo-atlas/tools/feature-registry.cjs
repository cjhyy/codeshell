// Read the authoritative object literals and use indexed compiler bindings to follow
// tool definition spreads and their executors, including names imported as constants.
const fs = require("node:fs"),
  path = require("node:path"),
  zlib = require("node:zlib");
const ts = require(process.env.ATLAS_TYPESCRIPT || "typescript");
const [root, index] = process.argv.slice(2);
const files = JSON.parse(fs.readFileSync(path.join(index, "paths.json"), "utf8"));
const units = new Map(),
  rows = [];
function unit(id) {
  if (units.has(id)) return units.get(id);
  const name = files[id],
    source = fs.readFileSync(path.join(root, name), "utf8");
  const tree = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  const d = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(index, id + ".gz"))));
  const refs = new Map(
    d.refs.filter((r) => r[4] >= 0).map((row) => [row[0] + ":" + row[1], row.slice(4)]),
  );
  const result = { tree, refs, id };
  units.set(id, result);
  return result;
}
function pos(u, node) {
  const loc = u.tree.getLineAndCharacterOfPosition(node.getStart(u.tree));
  return [u.id, loc.line + 1, loc.character + 1];
}
function binding(u, node) {
  if (!node) return null;
  const [, line, col] = pos(u, node);
  return u.refs.get(line + ":" + col) || null;
}
function declaration(point) {
  if (!point) return null;
  const [id, ln, col] = point,
    u = unit(id);
  const at = u.tree.getPositionOfLineAndCharacter(ln - 1, col - 1);
  const token = ts.getTokenAtPosition(u.tree, at);
  return { u, node: token.parent.initializer || token.parent };
}
function prop(obj, key) {
  return obj?.properties?.find((p) => p.name?.getText() === key);
}
function str(u, node, level = 0) {
  if (!node || level > 6) return null;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node))
    return str(u, node.expression, level + 1);
  const next = declaration(binding(u, node));
  return next ? str(next.u, next.node, level + 1) : null;
}
function lineOf(file, snippet) {
  const id = files.indexOf(file),
    text = unit(id).tree.text,
    at = text.indexOf(snippet);
  if (at < 0) return null;
  const loc = unit(id).tree.getLineAndCharacterOfPosition(at);
  return [id, loc.line + 1, loc.character + 1];
}
const catalogLoad = {
  "Core 内置工具": lineOf(
    "packages/core/src/composition/core-module.ts",
    "tools: BUILTIN_TOOLS.map",
  ),
  "Coding 工具": lineOf("packages/coding/src/index.capability.ts", "tools: CODING_TOOLS.map"),
  "Mimi 工具": lineOf("packages/pet/src/capability.ts", "tools: catalogTools.map"),
};
function tool(u, def, fn, exposure, kind) {
  if (!ts.isObjectLiteralExpression(def) || !fn) return;
  const spread = def.properties.find(ts.isSpreadAssignment);
  const location = binding(u, spread?.expression);
  const decl = declaration(location);
  const localName = prop(def, "name");
  const name =
    (localName && str(u, localName.initializer)) ||
    (decl && str(decl.u, prop(decl.node, "name")?.initializer)) ||
    spread?.expression.getText();
  if (!name)
    throw new Error("Unlabelled tool in " + files[u.id] + " " + def.getText().slice(0, 100));
  const target = binding(u, fn) || pos(u, fn);
  const anchors = [
    ["装载", catalogLoad[kind]],
    ["注册", pos(u, def)],
    ["定义", location || pos(u, localName || def)],
    ["执行", target],
  ];
  if (exposure) anchors.push(["可见条件与预设", pos(u, exposure)]);
  const permissions = prop(def, "permissionDefault")?.initializer?.getText() || "";
  rows.push([kind, name, permissions ? "permissionDefault = " + permissions : "", anchors]);
}
for (const [id, file] of files.entries()) {
  const kind =
    {
      "packages/core/src/tool-system/builtin/index.ts": "Core 内置工具",
      "packages/coding/src/index.capability.ts": "Coding 工具",
      "packages/pet/src/capability.ts": "Mimi 工具",
      "packages/core/src/settings/feature-flags.ts": "功能开关",
    }[file] ||
    (file.startsWith("packages/tui/src/cli/commands/builtin/") &&
    file.endsWith(".ts") &&
    !file.endsWith(".test.ts")
      ? "TUI 斜杠命令"
      : null);
  if (!kind) continue;
  const u = unit(id);
  const app = "packages/tui/src/ui/App.tsx";
  function visit(node) {
    if (ts.isObjectLiteralExpression(node)) {
      if (kind === "Core 内置工具" || kind === "Mimi 工具") {
        const def = prop(node, "definition")?.initializer,
          execute = prop(node, "execute")?.initializer;
        if (def && execute) tool(u, def, execute, prop(node, "exposure")?.initializer, kind);
      } else if (kind === "TUI 斜杠命令") {
        const name = prop(node, "name")?.initializer,
          fn = prop(node, "execute");
        if (
          name &&
          fn &&
          ((ts.isStringLiteralLike(name) && name.text.startsWith("/")) ||
            ts.isTemplateExpression(name))
        ) {
          let owner = node.parent;
          while (owner && !ts.isVariableDeclaration(owner) && !ts.isFunctionDeclaration(owner))
            owner = owner.parent;
          const container = owner?.name?.getText(),
            anchors = [];
          const registration = ts.isTemplateExpression(name)
            ? lineOf(app, "commandRegistry.registerAll(buildPluginSlashCommands())")
            : container &&
              (lineOf(app, "commandRegistry.registerAll(" + container + ")") ||
                lineOf(app, "commandRegistry.register(" + container + ")"));
          if (registration) anchors.push(["注册到 TUI", registration]);
          else if (container === "initCommand") {
            anchors.push(
              [
                "并入核心命令组",
                lineOf("packages/tui/src/cli/commands/builtin/core-commands.ts", "  initCommand,"),
              ],
              ["注册到 TUI", lineOf(app, "commandRegistry.registerAll(coreCommands)")],
            );
          }
          rows.push([
            kind,
            name.text || name.getText(),
            str(u, prop(node, "description")?.initializer) || "",
            [
              ...anchors,
              ["命令声明", pos(u, name)],
              ["执行", binding(u, fn.initializer) || pos(u, fn)],
            ],
          ]);
        }
      } else if (
        kind === "功能开关" &&
        ts.isPropertyAssignment(node.parent) &&
        prop(node, "default")
      ) {
        const p = node.parent;
        rows.push([
          kind,
          p.name.getText(),
          "default = " + prop(node, "default").initializer.getText(),
          [
            ["读取开关", lineOf(file, "const override = overrides?.[name]")],
            ["默认值", pos(u, prop(node, "default"))],
            ["开关声明", pos(u, p.name)],
          ],
        ]);
      }
    } else if (
      kind === "Mimi 工具" &&
      ts.isCallExpression(node) &&
      node.expression.getText() === "noticeTool"
    ) {
      const [def, readOnly, execute, availability] = node.arguments,
        point = binding(u, def),
        decl = declaration(point);
      const name = str(decl.u, prop(decl.node, "name").initializer);
      rows.push([
        kind,
        name,
        "isReadOnly = " + readOnly.getText(),
        [
          ["装载", catalogLoad[kind]],
          ["注册", pos(u, node)],
          ["定义", point],
          ["执行", binding(u, execute) || pos(u, execute)],
          [
            "可见条件与预设",
            availability ? pos(u, availability) : lineOf(file, "function noticeTool("),
          ],
        ],
      ]);
    } else if (
      kind === "Coding 工具" &&
      ts.isCallExpression(node) &&
      node.expression.getText() === "defineTool" &&
      node.arguments.length >= 2
    ) {
      tool(u, node.arguments[0], node.arguments[1], node.arguments[2], kind);
    }
    ts.forEachChild(node, visit);
  }
  visit(u.tree);
}
fs.writeFileSync(path.join(index, "features.gz"), zlib.gzipSync(JSON.stringify(rows)));
