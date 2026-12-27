#!/usr/bin/env node
// Guard: every place that sends a Session control request is registered.
//
// CodeShell has one Session system and every client is only an interface onto it
// (CODESHELL.md, "Session system: one service, many clients"). A new caller that
// builds its own `agent/run`, `agent/cancel` or `agent/approve` decides
// permission, model, queueing and unknown outcomes for itself, and those
// decisions drift apart from every other entry.
//
// The registry next to this file lists each sender, how many requests of each
// kind it sends, and why it is one. An unregistered sender, an extra request or
// a stale entry fails. To add one, first check whether an existing entry already
// does the job; if not, register it with the reason.
//
// Detection reads syntax, not text: a method name counts when it is passed to a
// call, or is the `method` of a request object, and so does every use of a shared
// sender. Comparisons, routing tables and tests do not count.

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ts = createRequire(import.meta.url)("typescript");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Wire name → its key in Core's `Methods`. */
export const CONTROL_METHODS = {
  "agent/run": "Run",
  "agent/steer": "Steer",
  "agent/unsteer": "Unsteer",
  "agent/queueFollowUp": "QueueFollowUp",
  "agent/cancel": "Cancel",
  "agent/approve": "Approve",
  "agent/forkSession": "ForkSession",
  "agent/closeSession": "CloseSession",
  "agent/goalUpdate": "GoalUpdate",
  "agent/goalExtend": "GoalExtend",
  "agent/goalClear": "GoalClear",
  "agent/goalDelete": "GoalDelete",
};
/** Shared senders: handing one out, or calling it, starts a run. */
const HELPERS = { injectMobileRunAndAwaitAcceptance: "agent/run" };
const BY_KEY = new Map(Object.entries(CONTROL_METHODS).map(([wire, key]) => [key, wire]));

/** Calls that only ask about a method name. */
const LOOKUPS = new Set(["has", "includes", "get", "delete", "add", "set", "indexOf"]);

function lookup(call) {
  const callee = call.expression;
  return ts.isPropertyAccessExpression(callee) && LOOKUPS.has(callee.name.text);
}

/** Method names a file sends, one entry per request, in source order. */
export function sentMethods(file, source) {
  if (
    !/\bagent\/|\bMethods\./.test(source) &&
    !Object.keys(HELPERS).some((h) => source.includes(h))
  ) {
    return [];
  }
  const tree = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : undefined,
  );
  const sent = [];
  const wireName = (node) => {
    if (ts.isStringLiteralLike(node)) {
      return Object.hasOwn(CONTROL_METHODS, node.text) ? node.text : undefined;
    }
    if (ts.isPropertyAccessExpression(node) && node.expression.getText(tree) === "Methods") {
      return BY_KEY.get(node.name.text);
    }
    return undefined;
  };
  const usesHelper = (node) => {
    if (!ts.isIdentifier(node) || !Object.hasOwn(HELPERS, node.text)) return false;
    const { parent } = node;
    return !(
      ts.isImportSpecifier(parent) ||
      ts.isExportSpecifier(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isTypeQueryNode(parent)
    );
  };
  const push = (method, node) =>
    sent.push({ method, line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1 });
  const visit = (node) => {
    if (usesHelper(node)) push(HELPERS[node.text], node);
    const method = wireName(node);
    if (method) {
      let child = node;
      let parent = node.parent;
      while (
        ts.isAsExpression(parent) ||
        ts.isSatisfiesExpression(parent) ||
        ts.isParenthesizedExpression(parent) ||
        (ts.isConditionalExpression(parent) && parent.condition !== child)
      ) {
        child = parent;
        parent = parent.parent;
      }
      const argument = ts.isCallExpression(parent) && parent.expression !== child;
      const requestField =
        ts.isPropertyAssignment(parent) &&
        parent.name.getText(tree).replace(/['"]/g, "") === "method";
      const chosenFirst =
        ts.isVariableDeclaration(parent) && parent.initializer === child && child !== node;
      if ((argument && !lookup(parent)) || requestField || chosenFirst) push(method, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return sent;
}

function count(sent) {
  const totals = {};
  for (const { method } of sent) totals[method] = (totals[method] ?? 0) + 1;
  return totals;
}

/** Differences between what the product sends and what is registered. */
export function compareEntryPoints(found, registry) {
  const problems = [];
  for (const [file, sent] of found) {
    const allowed = registry[file];
    const totals = count(sent);
    if (!allowed) {
      const where = sent.map((item) => `${item.method} (line ${item.line})`).join(", ");
      problems.push(`${file}: not registered, sends ${where}`);
      continue;
    }
    if (typeof allowed.why !== "string" || allowed.why.trim().length < 10) {
      problems.push(`${file}: "why" must say what this sender is for`);
    }
    for (const method of new Set([...Object.keys(totals), ...Object.keys(allowed.sends)])) {
      const now = totals[method] ?? 0;
      const registered = allowed.sends[method] ?? 0;
      if (now === registered) continue;
      const lines = sent.filter((item) => item.method === method).map((item) => item.line);
      const at = lines.length ? ` (lines ${lines.join(", ")})` : "";
      problems.push(`${file}: sends ${method} ${now} time(s)${at}, registered ${registered}`);
    }
  }
  const files = new Set(found.map(([file]) => file));
  for (const file of Object.keys(registry)) {
    if (!files.has(file)) problems.push(`${file}: registered but no longer sends any request`);
  }
  return problems;
}

const PRODUCT = /^(?:packages\/[^/]+\/(?:src|app)\/|apps\/mobile\/).*\.(?:ts|tsx|mts|cts|js|mjs)$/;
const NOT_PRODUCT =
  /\.(?:test|spec|fixture)\.|\.d\.ts$|(?:^|\/)(?:__tests__|__fixtures__|fixtures|e2e|scripts|test-support|testing)\//;

export function productFiles() {
  return execFileSync("git", ["ls-files", "-z", "packages", "apps"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 26,
  })
    .split("\0")
    .filter((file) => PRODUCT.test(file) && !NOT_PRODUCT.test(file));
}

function main() {
  const found = [];
  for (const file of productFiles()) {
    const sent = sentMethods(file, readFileSync(resolve(root, file), "utf8"));
    if (sent.length) found.push([file, sent]);
  }
  if (process.argv.includes("--list")) {
    console.log(
      JSON.stringify(Object.fromEntries(found.map(([file, sent]) => [file, count(sent)])), null, 2),
    );
    return;
  }
  const registry = JSON.parse(
    readFileSync(resolve(root, "scripts/session-entry-points.json"), "utf8"),
  );
  const problems = compareEntryPoints(found, registry);
  if (problems.length) {
    console.error("Session control requests do not match scripts/session-entry-points.json:\n");
    for (const problem of problems) console.error(`  ${problem}`);
    console.error(
      "\nSend through an existing entry when one fits. Otherwise register the sender, with the reason,\n" +
        "and check who decides its permission, model, queueing and unknown outcomes (docs/session-architecture.md).",
    );
    process.exit(1);
  }
  const total = found.reduce((sum, [, sent]) => sum + sent.length, 0);
  console.log(`OK: ${total} Session control requests in ${found.length} registered files.`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
