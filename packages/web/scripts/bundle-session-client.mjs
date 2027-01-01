// Web and TUI are published; @cjhyy/code-shell-session-client stays private. After
// `tsc` emits dist/, compile that one shared package into dist/vendor and point
// every emitted JS and declaration import of it there. Nothing is copied into
// the source tree, and the build fails if any reference to the private name
// survives.
import { createRequire } from "node:module";
import { readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const name = "@cjhyy/code-shell-session-client";
const consumer = join(dirname(fileURLToPath(import.meta.url)), "../..", process.argv[2] === "tui" ? "tui" : "web");
const ts = createRequire(join(consumer, "package.json"))("typescript");
const dist = join(consumer, "dist");
const vendor = join(dist, "vendor", "session-client");
const shared = realpathSync(join(consumer, "node_modules", ...name.split("/")));

function fail(message) {
  throw new Error(`bundle-session-client: ${message}`);
}

function compile() {
  rmSync(vendor, { recursive: true, force: true });
  const report = (diagnostics) => {
    if (!diagnostics.length) return;
    fail(
      ts.formatDiagnostics(diagnostics, {
        getCanonicalFileName: (file) => file,
        getCurrentDirectory: () => shared,
        getNewLine: () => "\n",
      }),
    );
  };
  const config = ts.getParsedCommandLineOfConfigFile(
    join(shared, "tsconfig.json"),
    { outDir: vendor, declaration: true, noEmit: false },
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => report([d]) },
  );
  report(config.errors);
  const program = ts.createProgram(config.fileNames, config.options);
  const result = program.emit();
  report([...ts.getPreEmitDiagnostics(program), ...result.diagnostics]);
}

function files(root) {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((path) => /\.(?:d\.ts|js)$/.test(path))
    .map((path) => join(root, path));
}

function specifiers(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found = [];
  const add = (node) => {
    if (node && ts.isStringLiteralLike(node)) found.push(node);
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      add(node.argument.literal);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
      add(node.arguments[0]);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function rewrite(file) {
  const text = readFileSync(file, "utf8");
  const target = relative(dirname(file), join(vendor, "index.js")).split(sep).join("/");
  const path = target.startsWith(".") ? target : "./" + target;
  let output = text;
  for (const node of specifiers(file, text).reverse()) {
    if (node.text !== name) continue;
    const start = node.getStart();
    output = output.slice(0, start) + JSON.stringify(path) + output.slice(node.getEnd());
  }
  if (output !== text) writeFileSync(file, output);
  if (output.includes(name)) fail(`${relative(consumer, file)} still names ${name}`);
}

compile();
for (const file of files(vendor)) {
  for (const node of specifiers(file, readFileSync(file, "utf8"))) {
    const allowed =
      /^\.\/[\w-]+\.js$/.test(node.text) ||
      // Its one dependency, which both published packages have themselves.
      node.text === "@cjhyy/code-shell-core/session-v2";
    if (!allowed) fail(`${relative(consumer, file)} imports ${node.text}`);
  }
}
for (const file of files(dist)) if (!file.startsWith(vendor + sep)) rewrite(file);
console.log(`bundled ${name} into ${relative(consumer, vendor)}`);
