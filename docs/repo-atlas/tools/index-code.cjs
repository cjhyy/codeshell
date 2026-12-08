// Build one compiler program per repository from a read-only Git snapshot.
// The browser loads one gzip record at a time. Target columns distinguish two
// declarations on the same line, including locals and object-literal methods.
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const ts = require(process.env.ATLAS_TYPESCRIPT || "typescript");
const [rootArg, listArg, destinationArg] = process.argv.slice(2);
// macOS /tmp is a symlink. Compare imports and tracked files under one real root.
const snapshot = fs.realpathSync(rootArg),
  listPath = path.resolve(listArg),
  destination = path.resolve(destinationArg);
process.chdir(snapshot);
const files = JSON.parse(fs.readFileSync(listPath, "utf8"));
const ids = new Map(files.map((file, i) => [path.resolve(file), i]));
const scripts = files.filter((file) => /\.[cm]?[jt]sx?$/i.test(file));
const config = fs.existsSync("tsconfig.json")
  ? ts.readConfigFile("tsconfig.json", ts.sys.readFile).config
  : {};
const aliases = Object.fromEntries(
  Object.entries(config.compilerOptions?.paths || {}).map(([key, paths]) => [key, paths]),
);
const manifests = new Map();
for (const file of files.filter((p) => /(?:^|\/)package\.json$/.test(p))) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (data.name && /^(packages\/[^/]+\/|apps\/mobile\/|)package\.json$/.test(file)) {
      manifests.set(data.name, { dir: path.dirname(file), data });
    }
  } catch {
    /* Some test fixtures deliberately contain invalid JSON. */
  }
}
const options = {
  allowJs: true,
  checkJs: false,
  target: ts.ScriptTarget.Latest,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  jsx: ts.JsxEmit.ReactJSX,
  types: [],
  skipLibCheck: true,
  noEmit: true,
  allowImportingTsExtensions: true,
  resolveJsonModule: true,
  allowSyntheticDefaultImports: true,
  strictNullChecks: true,
};
function targetFor(base) {
  if (!base) return;
  const stem = base.replace(/\.(?:jsx?|mjs|cjs)$/, "");
  for (const candidate of [
    base,
    ...[".ts", ".tsx", ".mts", ".cts", ".d.ts", ".js", ".jsx", ".mjs", ".cjs", ".json"].map(
      (s) => stem + s,
    ),
    ...["ts", "tsx", "js", "mjs", "cjs"].map((s) => path.join(base, "index." + s)),
  ]) {
    const resolved = path.resolve(candidate);
    if (ids.has(resolved)) return resolved;
  }
}
function resolveRepo(raw, from) {
  const spec = raw.split(/[?#]/)[0];
  if (spec.startsWith(".")) return targetFor(path.resolve(path.dirname(from), spec));
  const rel = path.relative(snapshot, from);
  const local = rel.startsWith("packages/desktop/")
    ? {
        "@/*": ["packages/desktop/src/renderer/*"],
        "@ui/*": ["packages/desktop/src/renderer/components/ui/*"],
        "@mobile/*": ["packages/desktop/src/mobile/*"],
        "@protocol": ["packages/server/src/mobile-remote/types.ts"],
      }
    : rel.startsWith("apps/mobile/")
      ? { "@codeshell/web/*": ["packages/web/src/*"] }
      : {};
  for (const group of [local, aliases]) {
    const matches = Object.keys(group)
      .filter((k) => k === spec || (k.endsWith("*") && spec.startsWith(k.slice(0, -1))))
      .sort((a, b) => b.length - a.length);
    for (const key of matches) {
      for (const replacement of group[key]) {
        const target = targetFor(replacement.replaceAll("*", spec.slice(key.length - 1)));
        if (target) return target;
      }
    }
  }
  const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
  const manifest = manifests.get(pkg);
  if (!manifest) return;
  const subpath = "." + spec.slice(pkg.length);
  const entry = manifest.data.exports?.[subpath] ?? (subpath === "." ? manifest.data.main : null);
  const dist =
    typeof entry === "string" ? entry : (entry?.import ?? entry?.default ?? entry?.types);
  if (typeof dist === "string")
    return targetFor(
      path.join(manifest.dir, dist.replace(/^\.\/dist\//, "src/").replace(/\.d\.ts$/, ".ts")),
    );
}
const host = ts.createCompilerHost(options, true);
const cache = new Map();
function cachedResolve(spec, from) {
  const key = path.dirname(from) + "\0" + spec;
  if (!cache.has(key)) cache.set(key, resolveRepo(spec, from));
  return cache.get(key);
}
host.resolveModuleNames = (specs, from) =>
  specs.map((spec) => {
    const file = cachedResolve(spec, from);
    if (!file || !/\.(?:[cm]?[jt]sx?|json)$/.test(file)) return;
    return {
      resolvedFileName: file,
      extension: ts.extensionFromPath(file),
      isExternalLibraryImport: false,
    };
  });
const program = ts.createProgram(
  scripts.map((f) => path.resolve(f)),
  options,
  host,
);
const checker = program.getTypeChecker();
const declCache = new WeakMap();
function location(node) {
  const sf = node.getSourceFile();
  const id = ids.get(path.resolve(sf.fileName));
  if (id === undefined) return;
  const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  return [id, pos.line + 1, pos.character + 1];
}
function symbolLocation(node) {
  let symbol = checker.getSymbolAtLocation(node);
  if (!symbol) return;
  if (declCache.has(symbol)) return declCache.get(symbol);
  const original = symbol;
  if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const decl = symbol.valueDeclaration || symbol.declarations?.[0];
  const result = decl && location(decl.name || decl);
  declCache.set(original, result);
  return result;
}
const libraryRoot = path.dirname(ts.getDefaultLibFilePath(options));
const libraries = new Set(),
  exteriorBindings = new WeakMap();
function externalBinding(node) {
  let symbol = checker.getSymbolAtLocation(node);
  if (!symbol) return;
  if (exteriorBindings.has(symbol)) return exteriorBindings.get(symbol);
  const original = symbol;
  if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const decl = symbol.valueDeclaration || symbol.declarations?.[0];
  const sf = decl?.getSourceFile();
  let result;
  if (
    sf &&
    path.dirname(sf.fileName) === libraryRoot &&
    /^lib(?:\.[\w.]+)?\.d\.ts$/.test(path.basename(sf.fileName))
  ) {
    const file = path.basename(sf.fileName),
      pos = sf.getLineAndCharacterOfPosition((decl.name || decl).getStart(sf));
    libraries.add(file);
    result = ["lib", file, pos.line + 1, pos.character + 1];
  } else {
    let clause = original.declarations?.[0];
    while (clause && !ts.isImportDeclaration(clause) && !ts.isSourceFile(clause))
      clause = clause.parent;
    if (clause && ts.isImportDeclaration(clause)) {
      const point = location(clause.moduleSpecifier);
      if (point) result = ["import", clause.moduleSpecifier.text, ...point];
    }
  }
  exteriorBindings.set(original, result);
  return result;
}
function constant(node, depth = 0) {
  if (!node || depth > 3) return;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    let value = node.head.text;
    for (const span of node.templateSpans) {
      const prefix = constant(span.expression, depth + 1);
      if (prefix === undefined) return;
      value += prefix + span.literal.text;
    }
    return value;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const a = constant(node.left, depth + 1),
      b = constant(node.right, depth + 1);
    if (a !== undefined && b !== undefined) return a + b;
  }
  if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node))
    return constant(node.expression, depth + 1);
  if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
    let sym = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node) ? node.name : node);
    if (sym?.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
    const init = sym?.valueDeclaration?.initializer;
    if (init && init !== node) return constant(init, depth + 1);
  }
}
const pass = new Set([
  ts.SyntaxKind.PropertyAccessExpression,
  ts.SyntaxKind.JsxAttribute,
  ts.SyntaxKind.ShorthandPropertyAssignment,
]);
function referenceKind(n) {
  let expr = n;
  if (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) expr = n.parent;
  const p = expr.parent;
  if (ts.isCallExpression(p) && p.expression === expr) return "调用";
  if (ts.isNewExpression(p) && p.expression === expr) return "构造";
  if ((ts.isJsxOpeningElement(p) || ts.isJsxSelfClosingElement(p)) && p.tagName === expr)
    return "组件";
  if (ts.isTypeReferenceNode(p) || ts.isExpressionWithTypeArguments(p) || ts.isTypeQueryNode(p))
    return "类型";
  if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return "导入名";
  if (ts.isExportSpecifier(p)) return "导出名";
  return "引用";
}
function role(expr, method, val) {
  if (
    /ipc(Main|Renderer)|webContents/.test(expr) &&
    /^(on|once|invoke|send|handle|removeHandler|removeListener)$/.test(method)
  )
    return "Electron IPC";
  if (
    /^[a-zA-Z][\w.-]*:[a-zA-Z][\w:-]+$/.test(val || "") &&
    /^(handle|on|once|send|invoke|removeHandler|removeListener)$/.test(method)
  )
    return "通道调用";
  if (
    /^(callBusiness|callWorker|callHost|registerHandler|request|requestWorker|notify|createNotification|sendNotification|setRequestHandler|registerRequestHandler)$/.test(
      method,
    ) ||
    (method === "call" && /peer|port|host/i.test(expr))
  )
    return "协议方法";
  if (
    /^(fetch|request|get|post|put|patch|delete|route|startsWith|match|test)$/.test(method) &&
    /^(?:https?:\/\/|\/)/.test(val || "")
  )
    return "HTTP 路径";
  if (
    /^(on|once|emit|addEventListener|removeEventListener|dispatchEvent|subscribe|off)$/.test(method)
  )
    return "事件";
  if (/^(isFeatureEnabled|featureEnabled|isEnabled)$/.test(method)) return "开关";
  if (
    /^(lazy|load|activate|register|install|bootstrap|initialize|mount|hydrate|createRoot|exposeInMainWorld|provide|create.*Module|register[A-Z].*|start[A-Z].*)$/.test(
      method,
    )
  )
    return "装配调用";
}
function classifyDeclaration(p) {
  if (
    p.initializer &&
    (ts.isArrowFunction(p.initializer) || ts.isFunctionExpression(p.initializer))
  )
    return "Function";
  return ts.SyntaxKind[p.kind].replace(/Declaration$|Expression$/g, "");
}
function importKind(n) {
  if (ts.isExportDeclaration(n)) {
    const spec = n.exportClause;
    const types =
      n.isTypeOnly ||
      (spec &&
        ts.isNamedExports(spec) &&
        spec.elements.length > 0 &&
        spec.elements.every((el) => el.isTypeOnly));
    return types ? "export type" : "export";
  }
  const clause = n.importClause;
  const named = clause?.namedBindings;
  const types =
    clause?.isTypeOnly ||
    (!clause?.name &&
      named &&
      ts.isNamedImports(named) &&
      named.elements.length > 0 &&
      named.elements.every((el) => el.isTypeOnly));
  return types ? "import type" : "import";
}
const controlKinds = new Set([
  "IfStatement",
  "SwitchStatement",
  "CaseClause",
  "DefaultClause",
  "ConditionalExpression",
  "ForStatement",
  "ForOfStatement",
  "ForInStatement",
  "WhileStatement",
  "DoStatement",
  "TryStatement",
  "CatchClause",
  "ThrowStatement",
  "ReturnStatement",
  "AwaitExpression",
  "YieldExpression",
  "BreakStatement",
  "ContinueStatement",
]);
const incoming = new Map();
const totals = {
  scripts: scripts.length,
  declarations: 0,
  identifiers: 0,
  resolved: 0,
  calls: 0,
  invocations: 0,
  standardLibrary: 0,
  importedBindings: 0,
  controls: 0,
  modules: 0,
  sites: 0,
};
const summaries = [];
const callsites = [];
const edges = [];
const defs = [];
fs.mkdirSync(destination, { recursive: true });
function writePacked(file, value) {
  fs.writeFileSync(
    path.join(destination, file),
    zlib.gzipSync(JSON.stringify(value), { level: 5 }),
  );
}
for (const [findex, file] of scripts.entries()) {
  const sf = program.getSourceFile(path.resolve(file));
  const id = ids.get(path.resolve(file));
  const declarations = [],
    refs = [],
    modules = [],
    sites = [],
    blocks = [],
    externalRefs = [],
    calls = [];
  const names = [];
  const nameIds = new Map();
  function intern(name) {
    if (!nameIds.has(name)) {
      nameIds.set(name, names.length);
      names.push(name);
    }
    return nameIds.get(name);
  }
  function moduleRow(n, arg, kind) {
    const pos = location(n);
    const spec = constant(arg);
    const token = spec ?? (arg?.getText(sf) || "").slice(0, 180);
    const target = spec && cachedResolve(spec, sf.fileName);
    const dest = target ? ids.get(target) : -1;
    modules.push([pos[1], kind, token, dest]);
    if (dest >= 0) edges.push([id, dest, pos[1], kind]);
  }
  function visit(n, enclosingBlock = -1) {
    const control = ts.SyntaxKind[n.kind];
    if (controlKinds.has(control)) {
      const [, ln, col] = location(n);
      const end = sf.getLineAndCharacterOfPosition(n.end).line + 1;
      blocks.push([ln, col, end, control, enclosingBlock]);
      enclosingBlock = blocks.length - 1;
    }
    if (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTaggedTemplateExpression(n)) {
      const expr = ts.isTaggedTemplateExpression(n) ? n.tag : n.expression;
      const ident = ts.isPropertyAccessExpression(expr) ? expr.name : expr;
      const [, ln, col] = location(n);
      const target =
        ts.isIdentifier(ident) || ts.isPrivateIdentifier(ident) || ts.isStringLiteralLike(ident)
          ? symbolLocation(ident)
          : undefined;
      calls.push([
        ln,
        col,
        ts.isNewExpression(n) ? "new" : ts.isTaggedTemplateExpression(n) ? "tag" : "call",
        expr.getText(sf).slice(0, 160),
        ...(target || [-1, 0, 0]),
      ]);
    }
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      if (n.moduleSpecifier) moduleRow(n, n.moduleSpecifier, importKind(n));
    } else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument))
      moduleRow(n, n.argument.literal, "import type");
    if (ts.isCallExpression(n)) {
      const method = ts.isPropertyAccessExpression(n.expression)
        ? n.expression.name.text
        : n.expression.getText(sf);
      if (
        n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        method === "require" ||
        ["import.meta.resolve", "require.resolve"].includes(n.expression.getText(sf))
      )
        moduleRow(n, n.arguments[0], method);
      const expr = n.expression.getText(sf);
      const val = constant(n.arguments[0]);
      const family = role(expr, method, val);
      if (family) {
        const token =
          val && val.length <= 220
            ? val
            : (n.arguments[0]?.getText(sf) || "").replace(/\s+/g, " ").slice(0, 100);
        const key = family === "装配调用" ? method : token;
        sites.push([
          location(n)[1],
          family,
          expr.slice(-130),
          key,
          typeof val === "string" ? 1 : 0,
        ]);
      }
    }
    if (
      ts.isBinaryExpression(n) &&
      [
        ts.SyntaxKind.EqualsEqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsEqualsToken,
        ts.SyntaxKind.EqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsToken,
      ].includes(n.operatorToken.kind)
    ) {
      const left = n.left.getText(sf),
        right = n.right.getText(sf);
      let arg;
      if (/(?:^|\.)(?:path|pathname|route)$/.test(left)) arg = n.right;
      else if (/(?:^|\.)(?:path|pathname|route)$/.test(right)) arg = n.left;
      if (arg) {
        const literal = constant(arg),
          key = literal ?? arg.getText(sf);
        sites.push([
          location(n)[1],
          "路由条件",
          n.getText(sf).replace(/\s+/g, " ").slice(0, 160),
          key.slice(0, 200),
          literal !== undefined ? 1 : 0,
        ]);
      }
    }
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.arguments.length
    ) {
      const receiver = n.expression.expression.getText(sf),
        method = n.expression.name.text,
        first = n.arguments[0].getText(sf);
      if (
        (/^(test|exec)$/.test(method) && /(?:^|\.)(?:path|pathname|route)$/.test(first)) ||
        (/^(match|startsWith|endsWith)$/.test(method) &&
          /(?:^|\.)(?:path|pathname|route)$/.test(receiver))
      ) {
        const route = /^(test|exec)$/.test(method) ? receiver : (constant(n.arguments[0]) ?? first);
        sites.push([
          location(n)[1],
          "路由匹配",
          n.getText(sf).replace(/\s+/g, " ").slice(0, 160),
          String(route).slice(0, 200),
          0,
        ]);
      }
    }
    if (ts.isPropertyAssignment(n)) {
      const name = n.name.getText(sf),
        val = constant(n.initializer);
      if (name === "method" && val && /^[\w.-]+\/[\w.-]+$/.test(val))
        sites.push([location(n)[1], "协议帧", "method", val, 1]);
      if (file.endsWith("/protocol/types.ts") && val && /^[\w.-]+\/[\w.-]+$/.test(val))
        sites.push([location(n)[1], "协议声明", name, val, 1]);
      if (
        name === "name" &&
        val &&
        n.parent.properties?.some((p) =>
          ["inputSchema", "execute", "parameters"].includes(p.name?.getText(sf)),
        )
      )
        sites.push([location(n)[1], "工具定义", "name", val, 1]);
      if (
        file.endsWith("/settings/feature-flags.ts") &&
        ts.isObjectLiteralExpression(n.initializer) &&
        n.initializer.properties.some((p) => p.name?.getText(sf) === "default")
      )
        sites.push([location(n)[1], "开关定义", "FEATURE_FLAGS", name, 1]);
    }
    if (
      ts.isStringLiteralLike(n) &&
      /^\/(api|ws|v1|oauth|auth|mobile|health|relay)(?:\/|\?|$)/.test(n.text)
    ) {
      sites.push([location(n)[1], "路径字面量", "", n.text.slice(0, 220), 1]);
    }
    if (
      n.name &&
      (ts.isIdentifier(n.name) ||
        ts.isPrivateIdentifier(n.name) ||
        ts.isStringLiteralLike(n.name)) &&
      ts.isDeclaration(n) &&
      !pass.has(n.kind)
    ) {
      const [, line, col] = location(n.name);
      const kind = classifyDeclaration(n);
      const end = sf.getLineAndCharacterOfPosition(n.end).line + 1;
      declarations.push([line, col, end, kind, intern(n.name.text)]);
      defs.push([n.name.text, id, line, kind, col]);
    }
    if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) {
      const p = n.parent;
      if (
        !(
          p.name === n &&
          ts.isDeclaration(p) &&
          !pass.has(p.kind) &&
          !ts.isImportSpecifier(p) &&
          !ts.isImportClause(p) &&
          !ts.isExportSpecifier(p)
        )
      ) {
        const [, line, col] = location(n);
        const kind = referenceKind(n);
        const dest = symbolLocation(n);
        refs.push([line, col, kind, intern(n.text), ...(dest || [-1, 0, 0])]);
        totals.identifiers++;
        if (!dest) {
          const ext = externalBinding(n);
          if (ext) {
            externalRefs.push([line, col, ...ext]);
            if (ext[0] === "lib") totals.standardLibrary++;
            else totals.importedBindings++;
          }
        }
        if (dest) {
          totals.resolved++;
          if (dest[0] !== id) {
            if (!incoming.has(dest[0])) incoming.set(dest[0], []);
            incoming.get(dest[0]).push([dest[1], dest[2], id, line, col, kind]);
          }
        }
        if (["调用", "组件", "构造"].includes(kind)) totals.calls++;
      }
    }
    ts.forEachChild(n, (child) => visit(child, enclosingBlock));
  }
  visit(sf);
  writePacked(id + ".gz", {
    names,
    declarations,
    refs,
    modules,
    sites,
    blocks,
    calls,
    externalRefs,
  });
  totals.invocations += calls.length;
  totals.controls += blocks.length;
  totals.declarations += declarations.length;
  totals.modules += modules.length;
  totals.sites += sites.length;
  summaries.push([id, declarations.length, refs.length, sites.length]);
  for (const [line, family, expr, key, fixed] of sites)
    callsites.push([family, key, id, line, expr, fixed]);
  if ((findex + 1) % 1000 === 0) console.log("Indexed", findex + 1, "/", scripts.length);
}
// A regenerated index may have fewer destinations than its predecessor.
for (const file of fs.readdirSync(destination)) {
  const old = /^r(\d+)\.gz$/.exec(file);
  if (old && !incoming.has(Number(old[1]))) fs.unlinkSync(path.join(destination, file));
}
for (const [id, rows] of incoming) writePacked("r" + id + ".gz", rows);
const libSources = Object.fromEntries(
  [...libraries]
    .sort()
    .map((file) => [file, fs.readFileSync(path.join(libraryRoot, file), "utf8")]),
);
writePacked("libs.gz", {
  files: libSources,
  version: ts.version,
  license: fs.readFileSync(path.join(libraryRoot, "..", "LICENSE.txt"), "utf8"),
});
writePacked("summary.gz", { totals, summaries, edges, defs, callsites });
console.log(JSON.stringify(totals));
