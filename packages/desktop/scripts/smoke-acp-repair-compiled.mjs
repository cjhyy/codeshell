// Run with scripts/run-isolated-node-smoke.mjs after building Coding in this checkout.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { ToolRegistry } from "@cjhyy/code-shell-core";
import {
  parseExternalRuntimeDescriptor,
  startExternalRuntimeSession,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";

const entry = import.meta.resolve("@cjhyy/code-shell-capability-coding/external-runtimes");
const expected = new URL("../../coding/dist/external-runtimes/index.js", import.meta.url).href;
assert.equal(entry, expected, "The smoke must resolve the compiled entry from this worktree");

async function start({ http, id = "fixture-id", profile = () => ({}) }) {
  const counts = { new: 0, prompt: 0, closed: 0 };
  const servers = [];
  const descriptor = parseExternalRuntimeDescriptor({
    id: "fixture-acp",
    displayName: "Compiled ACP fixture",
    protocol: "acp",
    launch: { command: "fixture" },
  });
  const cwd = process.cwd();
  const result = await startExternalRuntimeSession({
    kind: "acp",
    admission: {
      descriptor,
      revision: "fixture",
      command: "unused",
      environment: {},
      assertCurrent() {},
      acpProcess: {
        cwd,
        async open() {
          const readable = new PassThrough();
          const writable = new PassThrough();
          writable.on("data", (bytes) => {
            const message = JSON.parse(String(bytes));
            let reply = {};
            if (message.method === "initialize") {
              reply = { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http } } };
            } else if (message.method === "session/new") {
              counts.new++;
              servers.push(...message.params.mcpServers);
              reply = { sessionId: id };
            } else if (message.method === "session/prompt") {
              counts.prompt++;
              reply = { stopReason: "end_turn" };
            }
            readable.write(
              JSON.stringify({ jsonrpc: "2.0", id: message.id, result: reply }) + "\n",
            );
          });
          return {
            readable,
            writable,
            async close() {
              counts.closed++;
              readable.destroy();
              writable.end();
            },
          };
        },
      },
    },
    cwd,
    businessSessionId: "compiled-fixture",
    registry: new ToolRegistry(),
    permissionMode: "default",
    projectTrusted: true,
    planMode: false,
    presetRules: [],
    visibility: { cwd, hasGoal: false, host: "desktop", isSubAgent: false },
    getProfileOverrides: profile,
  }).then(
    (session) => ({ session }),
    (error) => ({ error }),
  );
  return { ...result, counts, servers };
}

async function listOnWire(server) {
  const url = new URL(server.url);
  assert.equal(url.origin, `http://127.0.0.1:${url.port}`);
  assert.equal(url.pathname + url.search + url.hash, "/mcp");
  assert.ok(!url.username && !url.password && url.port && server.type === "http");
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: {
      ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(response.status, 200);
  return (await response.json()).result.tools.map(({ name }) => name);
}

const without = await start({ http: false });
assert.ifError(without.error);
const noHttpTools = without.session.listTools().length;
await without.session.close();
const afterClose = without.session.listTools().length;
console.log(
  "R1 compiled without HTTP",
  JSON.stringify({
    servers: without.servers.length,
    tools: noHttpTools,
    afterClose,
    ...without.counts,
  }),
);
assert.equal(without.servers.length, 0);
assert.equal(noHttpTools, 0);
assert.equal(afterClose, 0);

let overrides = { builtin: { Read: "off" } };
const withHttp = await start({ http: true, profile: () => overrides });
assert.ifError(withHttp.error);
try {
  assert.equal(withHttp.servers.length, 1);
  const offered = withHttp.session.listTools().map(({ name }) => name);
  assert.ok(offered.length && !offered.includes("Read"));
  assert.deepEqual(await listOnWire(withHttp.servers[0]), offered);
  const removed = offered[0];
  overrides = { builtin: { [removed]: "off", Read: "on" } };
  const narrowed = withHttp.session.listTools().map(({ name }) => name);
  assert.deepEqual(
    narrowed,
    offered.filter((name) => name !== removed),
  );
  assert.deepEqual(await listOnWire(withHttp.servers[0]), narrowed);
  console.log(
    "R1 compiled with HTTP",
    JSON.stringify({
      servers: withHttp.servers.length,
      offered: offered.length,
      narrowed: narrowed.length,
      restoredRead: narrowed.includes("Read"),
      ...withHttp.counts,
    }),
  );
} finally {
  await withHttp.session.close();
}

const idCases = [
  ["4097", "x".repeat(4097)],
  ["NUL", "x\0y"],
  ["empty", ""],
];
const invalidResults = [];
for (const [label, id] of idCases) {
  const attempt = await start({ http: false, id });
  const started = !!attempt.session;
  await attempt.session?.close();
  const result = { label, started, code: attempt.error?.code, ...attempt.counts };
  invalidResults.push(result);
  console.log("R2 compiled invalid", JSON.stringify(result));
}
for (const result of invalidResults) {
  assert.equal(result.started, false);
  assert.equal(result.code, "EXTERNAL_RUNTIME_ACP_SESSION_ID_INVALID");
  assert.equal(result.new, 1);
  assert.equal(result.closed, 1);
  assert.equal(result.prompt, 0);
}

const longest = " " + "x".repeat(4094) + "\t";
const valid = await start({ http: false, id: longest });
assert.ifError(valid.error);
try {
  assert.equal(valid.session.runtimeSessionId, longest);
  const turn = await valid.session.send({ text: "fixture input" });
  assert.equal(turn.accepted, undefined);
  await turn.done;
} finally {
  await valid.session.close();
}
console.log("R2 compiled valid", JSON.stringify({ length: longest.length, ...valid.counts }));
assert.deepEqual(valid.counts, { new: 1, prompt: 1, closed: 1 });
