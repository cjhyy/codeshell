#!/usr/bin/env node
// Guard: clients stay interfaces onto the Session system.
//
// check-session-entry-points.mjs registers who sends the worker's `agent/*`
// commands. This one covers the rest (docs/session-architecture.md):
//
//   kinds     every Session protocol method is classified as a read or a write,
//             so a new one cannot slip past the other rules unclassified;
//   writes    clients name a write method only in the registered files;
//   bridge    renderer calls of the older desktop commands do not grow;
//   engines   client branches on an engine's name do not grow. They may label
//             or filter; what an engine can do comes from its capabilities;
//   repeats   no client sends a write from a `catch`, a timer or a loop. A lost
//             answer is asked about, never sent again.
//
// Counts live in session-clients.json and only go down: a lower count must be
// recorded as well. Detection reads syntax, not text.

import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { productFiles } from "./check-session-entry-points.mjs";

const ts = createRequire(import.meta.url)("typescript");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** What each method of the Session protocol does. `write`: it changes something the user would notice twice. */
export const METHOD_KINDS = {
  "session-v2/projects/list": "read",
  "session-v2/sessions/list": "read",
  "session-v2/sessions/open": "read",
  "session-v2/sessions/openLinked": "read",
  "session-v2/sessions/changes": "read",
  "session-v2/sessions/subscribe": "read",
  "session-v2/sessions/unsubscribe": "read",
  "session-v2/sessions/subscribeDirectory": "read",
  "session-v2/sessions/unsubscribeDirectory": "read",
  "session-v2/sessions/bots": "read",
  "session-v2/sessions/inputCapabilities": "read",
  "session-v2/sessions/runtimeCapabilities": "read",
  "session-v2/sessions/getInputReceipt": "read",
  "session-v2/turns/list": "read",
  "session-v2/items/list": "read",
  "session-v2/items/read": "read",
  "session-v2/sessions/submitInput": "write",
  "session-v2/sessions/resolveWriter": "write",
  "session-v2/sessions/queue": "write",
  "session-v2/sessions/control": "write",
  "session-v2/sessions/stop": "write",
  "session-v2/sessions/prepareDraft": "write",
  "session-v2/sessions/discardDraft": "write",
  "session-v2/sessions/openQuickChat": "write",
  "session-v2/sessions/closeQuickChat": "write",
  "session-v2/sessions/updateSettings": "write",
  "session-v2/sessions/updateMeta": "write",
};
const PROTOCOL = [
  "packages/core/src/protocol/session-v2.ts",
  "packages/core/src/protocol/session-v3.ts",
];
/** Older window commands that start, stop or answer work. */
const BRIDGE = new Set([
  "run",
  "steer",
  "unsteer",
  "cancel",
  "approve",
  "goalUpdate",
  "goalExtend",
  "goalClear",
  "goalDelete",
  "forkSession",
  "externalRuntime",
]);
const ENGINES = new Set(["claude-code", "claude", "codex"]);
const CLIENT =
  /^(?:packages\/(?:web|session-client|tui)\/|packages\/desktop\/src\/(?:renderer|preload)\/|packages\/pet\/src\/browser\/|apps\/mobile\/)/;
const TIMERS = new Set(["setTimeout", "setInterval", "queueMicrotask", "schedule"]);

const parse = (file, source) =>
  ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : undefined,
  );

/** The request methods a protocol file defines: keys whose value has `params` and `result`. */
export function definedMethods(file, source) {
  const found = [];
  const visit = (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isStringLiteralLike(node.name) &&
      node.name.text.startsWith("session-v2/")
    ) {
      const value = node.initializer;
      const names = ts.isObjectLiteralExpression(value)
        ? value.properties.map((property) => property.name?.getText())
        : undefined;
      // A helper call builds the same pair; a notification is a bare schema.
      const request = names
        ? names.includes("params") && names.includes("result")
        : ts.isCallExpression(value) && ts.isIdentifier(value.expression);
      if (request) found.push(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file, source));
  return found;
}

/** Whether `node` runs again without anyone asking for it. */
function repeated(node) {
  for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (ts.isCatchClause(parent)) return "catch";
    if (
      (ts.isWhileStatement(parent) ||
        ts.isDoStatement(parent) ||
        ts.isForStatement(parent) ||
        ts.isForOfStatement(parent) ||
        ts.isForInStatement(parent)) &&
      parent.statement === child
    )
      return "loop";
    if (!ts.isFunctionLike(child)) continue;
    if (ts.isCallExpression(parent) && parent.expression !== child) {
      const { expression } = parent;
      const name = ts.isPropertyAccessExpression(expression)
        ? expression.name.text
        : expression.getText();
      if (name === "catch") return "catch";
      if (TIMERS.has(name)) return "timer";
    }
    // A named function or method is judged where it is called.
    if (!ts.isArrowFunction(child) && !ts.isFunctionExpression(child)) return;
    if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) return;
  }
}

/** What one client file does that the rules count. */
export function inspectClient(file, source) {
  const tree = parse(file, source);
  const result = { writes: {}, bridge: {}, engines: 0, repeats: [] };
  const line = (node) => tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
  const add = (kind, name) => (result[kind][name] = (result[kind][name] ?? 0) + 1);
  const repeat = (node, name) => {
    const where = repeated(node);
    if (where) result.repeats.push({ name, where, line: line(node) });
  };
  const visit = (node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const { parent } = node;
      const text = ts.isTemplateExpression(node) ? node.head.text : node.text;
      const compared =
        ts.isBinaryExpression(parent) &&
        /^[!=]==?$/.test(parent.operatorToken.getText(tree)) &&
        !ts.isLiteralTypeNode(parent);
      if (METHOD_KINDS[text] === "write" && !ts.isLiteralTypeNode(parent) && !compared) {
        add("writes", text);
        if (ts.isCallExpression(parent)) repeat(node, text);
      } else if (
        // A name put together from parts would hide the method from every rule here.
        (ts.isTemplateExpression(node) ||
          (ts.isBinaryExpression(parent) &&
            parent.operatorToken.kind === ts.SyntaxKind.PlusToken)) &&
        /^(?:session-v2|agent)\//.test(text)
      ) {
        add("writes", "built name");
      }
      if (ENGINES.has(text) && (compared || ts.isCaseClause(parent))) result.engines++;
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      BRIDGE.has(node.name.text) &&
      /(?:^|\.)codeshell[?!]?$/.test(node.expression.getText(tree))
    ) {
      add("bridge", node.name.text);
      if (ts.isCallExpression(node.parent) && node.parent.expression === node)
        repeat(node, "codeshell." + node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return result;
}

const empty = ({ writes, bridge, engines, repeats }) =>
  !engines && !repeats.length && !Object.keys(writes).length && !Object.keys(bridge).length;

export function compareKinds(defined) {
  const known = new Set(Object.keys(METHOD_KINDS));
  return [
    ...defined
      .filter((method) => !known.has(method))
      .map((method) => `${method}: say in METHOD_KINDS whether it is a read or a write`),
    ...[...known]
      .filter((method) => !defined.includes(method))
      .map((method) => `${method}: classified but no longer defined`),
  ];
}

export function compareClients(found, registry) {
  const problems = [];
  const files = new Map(found);
  for (const file of new Set([...files.keys(), ...Object.keys(registry)])) {
    const now = files.get(file) ?? { writes: {}, bridge: {}, engines: 0, repeats: [] };
    const allowed = registry[file] ?? {};
    for (const kind of ["writes", "bridge"]) {
      const before = allowed[kind] ?? {};
      for (const name of new Set([...Object.keys(now[kind]), ...Object.keys(before)])) {
        const count = now[kind][name] ?? 0;
        if (count !== (before[name] ?? 0))
          problems.push(`${file}: ${name} ${count} time(s), registered ${before[name] ?? 0}`);
      }
    }
    if (now.engines !== (allowed.engines ?? 0))
      problems.push(
        `${file}: ${now.engines} engine name branch(es), registered ${allowed.engines ?? 0}`,
      );
    // An exception says why this one cannot send the same thing twice.
    for (const { name, where, line } of now.repeats)
      if (!(allowed.repeats?.[name]?.length >= 10))
        problems.push(`${file}:${line}: sends ${name} from a ${where}`);
    for (const name of Object.keys(allowed.repeats ?? {}))
      if (!now.repeats.some((item) => item.name === name))
        problems.push(`${file}: ${name} no longer repeats; remove its exception`);
  }
  return problems;
}

function main() {
  const read = (file) => readFileSync(resolve(root, file), "utf8");
  const found = productFiles()
    .filter((file) => CLIENT.test(file) && !file.includes("/test-utils/"))
    .map((file) => [file, inspectClient(file, read(file))])
    .filter(([, result]) => !empty(result));
  if (process.argv.includes("--list")) {
    console.log(JSON.stringify(Object.fromEntries(found), null, 2));
    return;
  }
  const problems = [
    ...compareKinds(PROTOCOL.flatMap((file) => definedMethods(file, read(file)))),
    ...compareClients(found, JSON.parse(read("scripts/session-clients.json"))),
  ];
  if (problems.length) {
    console.error("Clients do not match scripts/session-clients.json:\n");
    for (const problem of problems) console.error(`  ${problem}`);
    console.error(
      "\nAsk the Host or the Session Client instead of deciding in a client. Record a lower count;\n" +
        "raise one only with a reason in the pull request (docs/session-architecture.md).",
    );
    process.exit(1);
  }
  const engines = found.reduce((sum, [, { engines: count }]) => sum + count, 0);
  console.log(
    `OK: ${Object.keys(METHOD_KINDS).length} Session methods classified; ${found.length} client files, ${engines} engine name branches.`,
  );
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
