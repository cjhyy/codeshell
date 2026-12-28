import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { installReviewedLocalPanelApp, previewLocalPanelApp } from "@cjhyy/code-shell-core";
import { nativeNodeWorkerFixture } from "../../test-utils/native-node-worker.js";
import { startHeadlessServer, type HeadlessServer } from "./headless-server.js";

// A real Hub and worker where nobody configured a permission: their turns edit files unasked.
const root = mkdtempSync(join(tmpdir(), "hub-run-permission-"));
const cwd = join(root, "project");
const previousHome = process.env.HOME;
type Call = [tool: string, args: Record<string, unknown>];
/** What the model does each time a turn asks it. Without a call it ends the turn. */
const planned: Array<Call | undefined> = [];
/** A turn that adds the file and ends. */
const edit = (file: string): typeof planned => [
  ["ApplyPatch", { patch: `*** Begin Patch\n*** Add File: ${file}\n+done\n*** End Patch` }],
  undefined,
];

async function until<T>(read: () => T | Promise<T>, what: string): Promise<NonNullable<T>> {
  for (const deadline = Date.now() + 90_000; ; await Bun.sleep(20)) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`${what} did not happen`);
  }
}
/** The file is there and the model was asked for the last time, so no later turn's step is taken. */
const edited = (file: string) =>
  until(() => existsSync(join(cwd, file)) && !planned.length, `the edit of ${file}`);

const model = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const { stream, tools } = JSON.parse(Buffer.concat(chunks).toString());
  const base = { id: "fixture", created: 1, model: "gpt-4o-mini" };
  if (!stream) {
    const message = { role: "assistant", content: "Title" };
    res.end(
      JSON.stringify({
        ...base,
        choices: [{ index: 0, message, finish_reason: "stop" }],
        usage: {},
      }),
    );
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const frame = (delta: unknown, finish_reason: string | null = null) =>
    res.write(
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
    );
  // Only a turn has tools; titles and summaries are asked for without them.
  const call = tools?.length ? planned.shift() : undefined;
  if (call) {
    const [name, args] = call;
    const id = `${name}-${planned.length}`;
    const run = {
      index: 0,
      id,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    };
    frame({ role: "assistant", tool_calls: [run] });
  } else frame({ role: "assistant", content: "Done." });
  frame({}, call ? "tool_calls" : "stop");
  res.end("data: [DONE]\n\n");
});

let server: HeadlessServer;
let cookie: string;
let socket: WebSocket;
const received: any[] = [];
/** Tools somebody was asked about. All of them are allowed, a question is left to the test. */
const asked: string[] = [];

const api = async (path: string, method = "GET", body?: unknown): Promise<any> => {
  const response = await fetch(server.url + path, {
    method,
    headers: { cookie: cookie ?? "", origin: server.url, "content-type": "application/json" },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const signedIn = response.headers.get("set-cookie");
  if (signedIn) cookie = signedIn.split(";", 1)[0]!;
  return response.json();
};
let ids = 0;
async function call(method: string, params: object) {
  const id = `call-${++ids}`;
  socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  return until(() => received.find((message) => message.id === id), method);
}
let scope: { hostId: string; projectId: string };
const approve = ({ sessionId, requestId }: any, decision: object) =>
  call("agent/approve", { sessionId, requestId, decision: { approved: true, ...decision } });
async function submit(sessionId: string, input: object, channel = "native") {
  const inputId = `input-${++ids}`;
  await call("session-v2/sessions/submitInput", {
    ...scope,
    sessionId,
    operationId: inputId,
    inputId,
    channel,
    input,
  });
}
const status = (sessionId: string) =>
  received.findLast((m) => m.method === "serve/sessionStatus" && m.params.sessionId === sessionId);
const idle = (sessionId: string) =>
  until(() => status(sessionId)?.params.running === false, "the end of the turn");

beforeAll(async () => {
  process.env.HOME = join(root, "home");
  const panel = join(root, "panel");
  mkdirSync(join(panel, ".codeshell-panel"), { recursive: true });
  mkdirSync(join(panel, "app"));
  writeFileSync(join(panel, "app/index.html"), "<!doctype html><html><head></head></html>");
  writeFileSync(
    join(panel, ".codeshell-panel/panel.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "scheduler",
      title: { default: "Scheduler" },
      version: "1.0.0",
      entry: "app/index.html",
      icon: "panel",
      placement: "right-dock",
      singleton: true,
      permissions: ["context.workspace", "context.session", "automations.manage"],
    }),
  );
  const source = { kind: "dir" as const, path: panel };
  const { reviewToken } = await previewLocalPanelApp(source);
  await installReviewedLocalPanelApp(source, reviewToken, new Date().toISOString());
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const { port } = model.address() as { port: number };
  mkdirSync(join(cwd, ".code-shell"), { recursive: true });
  writeFileSync(
    join(cwd, ".code-shell/settings.local.json"),
    JSON.stringify({
      credentials: [
        {
          id: "key",
          catalogId: "openai",
          apiKey: "fixture",
          baseUrl: `http://127.0.0.1:${port}/v1`,
        },
      ],
      modelConnections: [
        {
          id: "fixture",
          catalogId: "openai",
          tag: "text",
          model: "gpt-4o-mini",
          credentialId: "key",
        },
      ],
      defaults: { text: "fixture" },
      sandbox: { mode: "off" },
      autoUpdates: false,
    }),
  );
  const { workerEntryPath, codingCapabilityModule } = nativeNodeWorkerFixture();
  server = await startHeadlessServer({
    cwd,
    dataDir: join(root, "data"),
    workerEntryPath,
    workerCapabilityModules: codingCapabilityModule,
    staticRootDir: join(panel, "app"),
    execPath: "node",
    authMode: "hub",
    port: 0,
  });
  await api("/api/v1/auth/setup", "POST", {
    token: server.bootstrapToken,
    username: "tester",
    password: "run-permission-password-123",
  });
  socket = new WebSocket(server.url.replace("http", "ws") + "/ws", {
    headers: { cookie, origin: server.url },
  });
  socket.on("message", (line) => {
    const message = JSON.parse(String(line));
    received.push(message);
    if (message.method !== "agent/approvalRequest") return;
    const { toolName } = message.params.request;
    if (toolName === "__ask_user__") return;
    asked.push(toolName);
    void approve(message.params, {});
  });
  await once(socket, "open");
  const hello = { sessionVersions: [3], inputReceipts: true, ordinaryInput: true };
  const { hostId } = (await call("initialize", hello)).result;
  const { projects } = (await call("session-v2/projects/list", { hostId })).result;
  scope = { hostId, projectId: projects[0].projectId };
}, 120_000);

beforeEach(() => {
  planned.length = asked.length = 0;
});

afterAll(async () => {
  socket?.terminate();
  await server?.close();
  model.closeAllConnections();
  model.close();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
}, 120_000);

test("a quick chat edits files like its main chat", async () => {
  const sessionId = "main-chat";
  planned.push(...edit("main.txt"));
  await submit(sessionId, { task: "Add main.txt" });
  await edited("main.txt");
  await idle(sessionId);
  const { childSessionId, ref } = await until(async () => {
    const { result } = await call("session-v2/sessions/openQuickChat", { ...scope, sessionId });
    return result?.kind === "open" && result;
  }, "the quick chat");

  planned.push(...edit("side.txt"));
  const target = { kind: "quickChat", ref };
  await submit(childSessionId, { text: "Please add side.txt", target }, "session");
  await edited("side.txt");
  expect(asked).toEqual([]);
}, 300_000);

test("a panel's scheduled task leaves its user's next turns as they were", async () => {
  const sessionId = "scheduled";
  planned.push(...edit("before.txt"));
  await submit(sessionId, { task: "Add before.txt" });
  await edited("before.txt");
  await idle(sessionId);

  const { panels } = await api("/api/v1/panels");
  const bound = await api("/api/v1/panels/scheduler/binding", "PATCH", {
    bound: true,
    expectedRevision: panels[0].revision,
  });
  const { instanceId } = await api("/api/v1/panels/runtime/prepare", "POST", {
    appId: "scheduler",
    revision: bound.panels[0].revision,
    sessionId,
  });
  const panel = async (method: string, params?: object) => {
    const path = `/api/v1/panels/runtime/${instanceId}/call`;
    const reply = await api(path, "POST", { method: `automations.${method}`, params });
    return reply.result ?? reply;
  };
  const task = { name: "Check", prompt: "Check the project.", schedule: "1d", key: "check" };
  const { id } = await panel("createUnique", task);
  await panel("runNow", { id });
  await until(
    () =>
      received.some((m) => m.method === "serve/automationStatus" && m.params.type === "job_end"),
    "the scheduled task",
  );
  await idle(sessionId);

  planned.push(...edit("after.txt"));
  await submit(sessionId, { task: "Add after.txt" });
  await edited("after.txt");
  expect(asked).toEqual([]);
}, 300_000);

test("the turn a finished background command starts has its Session's permission", async () => {
  const sessionId = "background";
  const command = {
    command: `until [ -e '${join(root, "finish")}' ]; do sleep 0.05; done`,
    description: "Wait for a file",
    run_in_background: true,
    background_behavior: "continue",
  };
  planned.push(["Bash", command], undefined, ...edit("woken.txt"));
  await submit(sessionId, { task: "Start the command" });
  await until(() => planned.length === 2, "the first turn");
  await idle(sessionId);

  writeFileSync(join(root, "finish"), "");
  await edited("woken.txt");
  expect(asked).toEqual(["Bash"]);
}, 300_000);

test("the turn an answer to a question starts has its Session's permission", async () => {
  const sessionId = "question";
  const question = ["AskUserQuestionAsync", { question: "Shall I add it?" }] satisfies Call;
  planned.push(question, undefined, ...edit("answered.txt"));
  await submit(sessionId, { task: "Ask me first" });
  const request = await until(
    () => received.find(({ params }) => params?.request?.toolName === "__ask_user__"),
    "the question",
  );
  await until(() => planned.length === 2, "the first turn");
  await idle(sessionId);

  await approve(request.params, { answer: "Yes" });
  await edited("answered.txt");
  expect(asked).toEqual([]);
}, 300_000);
