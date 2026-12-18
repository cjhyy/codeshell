/**
 * Command output reaches the Host through the private runtime hook, from a
 * FAKE app-server over the real stdio client, both when the runtime is built
 * directly and when the session factory composes it.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry, type StreamEvent } from "@cjhyy/code-shell-core";
import type { McpBridgeHandle } from "../shared/mcp-bridge.js";
import { startExternalRuntimeSession } from "../session-factory.js";
import type { CodexCommandOutputChunk } from "./event-translator.js";
import { CodexRuntime } from "./runtime.js";

const dirs: string[] = [];
const closers: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  for (const closer of closers.splice(0)) await closer.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Streams two interleaved commands plus frames that must never be forwarded. */
const SERVER = `
import { createInterface } from "node:readline";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const thread = "t-fake";
const turn = "cli-turn-7";
const note = (method, params) => send({ method, params: { threadId: thread, turnId: turn, ...params } });
const cmd = (id, extra = {}) => ({ id, type: "commandExecution", command: "run", status: "inProgress", ...extra });
createInterface({ input: process.stdin }).on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.method === "initialize") return send({ id: m.id, result: {} });
  if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: thread } } });
  if (m.method === "turn/interrupt") return send({ id: m.id, result: {} });
  if (m.method !== "turn/start") return;
  send({ id: m.id, result: { turn: { id: turn } } });
  send({ method: "turn/started", params: { threadId: thread, turn: { id: turn } } });
  note("item/started", { item: cmd("a") });
  note("item/started", { item: cmd("b") });
  note("item/commandExecution/outputDelta", { itemId: "a", delta: "🚲" });
  note("item/commandExecution/outputDelta", { itemId: "b", delta: "x" });
  send({ method: "item/commandExecution/outputDelta", params: { threadId: "other", turnId: turn, itemId: "a", delta: "foreign" } });
  note("item/commandExecution/outputDelta", { itemId: "a", delta: "中" });
  note("item/completed", { item: cmd("a", { status: "completed", aggregatedOutput: "🚲中", exitCode: 0 }) });
  note("item/commandExecution/outputDelta", { itemId: "a", delta: "after" });
  note("item/completed", { item: cmd("b", { status: "completed", aggregatedOutput: "x", exitCode: 0 }) });
  send({ method: "turn/completed", params: { threadId: thread, turn: { id: turn, status: "completed" } } });
});
`;

/**
 * Settles "a" (start carries a null exit code, completion carries the real one
 * and a duration), then replays its start and output, then completes "b"
 * without ever starting it and replays that start too.
 */
const REPLAY = SERVER.replace(
  /note\("item\/started", \{ item: cmd\("a"\) \}\);[\s\S]*?send\(\{ method: "turn\/completed"/,
  `note("item/started", { item: cmd("a", { exitCode: null, durationMs: null }) });
  note("item/commandExecution/outputDelta", { itemId: "a", delta: "🚲" });
  note("item/completed", { item: cmd("a", { status: "failed", aggregatedOutput: "🚲", exitCode: 2, durationMs: 10 }) });
  note("item/started", { item: cmd("a", { exitCode: null, durationMs: null }) });
  note("item/commandExecution/outputDelta", { itemId: "a", delta: "after" });
  note("item/completed", { item: cmd("b", { status: "completed", aggregatedOutput: "x", exitCode: 0, durationMs: 3 }) });
  note("item/started", { item: cmd("b") });
  note("item/commandExecution/outputDelta", { itemId: "b", delta: "late" });
  note("item/started", { item: cmd("c") });
  note("item/commandExecution/outputDelta", { itemId: "c", delta: "next" });
  note("item/completed", { item: cmd("c", { status: "completed", aggregatedOutput: "next", exitCode: 0 }) });
  send({ method: "turn/completed"`,
);

function server(source = SERVER): string {
  const dir = mkdtempSync(join(tmpdir(), "codeshell-codex-output-"));
  dirs.push(dir);
  const file = join(dir, "server.mjs");
  writeFileSync(file, source);
  return file;
}

const bridge: McpBridgeHandle = {
  url: "http://127.0.0.1:1/mcp",
  token: "T",
  tokenEnvVar: "CODESHELL_CODEX_MCP_TOKEN",
  close: async () => {},
};

const EXPECTED: CodexCommandOutputChunk[] = [
  { threadId: "t-fake", turnId: "cli-turn-7", itemId: "a", offset: 0, delta: "🚲" },
  { threadId: "t-fake", turnId: "cli-turn-7", itemId: "b", offset: 0, delta: "x" },
  { threadId: "t-fake", turnId: "cli-turn-7", itemId: "a", offset: 2, delta: "中" },
];

function checkEvents(events: StreamEvent[]): void {
  expect(events.some((event) => event.type === "text_delta")).toBe(false);
  const results = events.filter((event) => event.type === "tool_result");
  expect(results.map((event) => event.type === "tool_result" && event.result.result)).toEqual([
    "🚲中",
    "x",
  ]);
}

test("the runtime hook receives command output with the CLI turn id", async () => {
  const chunks: CodexCommandOutputChunk[] = [];
  const events: StreamEvent[] = [];
  const runtime = new CodexRuntime(
    {
      cwd: process.cwd(),
      businessSessionId: "sess-output",
      bridge,
      client: { command: process.execPath, args: [server()] },
    },
    {
      onEvent: (event) => events.push(event),
      onCommandOutput: (chunk) => chunks.push({ ...chunk }),
    },
  );
  closers.push(runtime);
  await runtime.start();
  await (
    await runtime.send({ text: "go" })
  ).done;
  expect(chunks).toEqual(EXPECTED);
  checkEvents(events);
});

test("a throwing hook does not interrupt the turn", async () => {
  const events: StreamEvent[] = [];
  const runtime = new CodexRuntime(
    {
      cwd: process.cwd(),
      businessSessionId: "sess-output",
      bridge,
      client: { command: process.execPath, args: [server()] },
    },
    {
      onEvent: (event) => events.push(event),
      onCommandOutput: () => {
        throw new Error("consumer failed");
      },
    },
  );
  closers.push(runtime);
  await runtime.start();
  await (
    await runtime.send({ text: "go" })
  ).done;
  checkEvents(events);
  expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "completed" });
});

test("the session factory passes the hook to the Codex runtime it composes", async () => {
  const chunks: CodexCommandOutputChunk[] = [];
  const events: StreamEvent[] = [];
  const session = await startExternalRuntimeSession({
    cwd: process.cwd(),
    businessSessionId: "sess-output-factory",
    permissionMode: "default",
    presetRules: [],
    projectTrusted: false,
    planMode: false,
    visibility: { cwd: process.cwd(), hasGoal: false, host: "desktop", isSubAgent: false },
    kind: "codex",
    registry: new ToolRegistry({ builtinTools: ["Panel"] }),
    codexClient: { command: process.execPath, args: [server()] },
    hooks: { onCommandOutput: (chunk) => chunks.push({ ...chunk }) },
  });
  closers.push(session);
  await (
    await session.send({ text: "go" }, (event) => events.push(event))
  ).done;
  expect(chunks).toEqual(EXPECTED);
  checkEvents(events);
});

test("a replayed start never reopens a command the CLI already settled", async () => {
  expect(REPLAY).not.toBe(SERVER);
  const chunks: CodexCommandOutputChunk[] = [];
  const events: StreamEvent[] = [];
  const runtime = new CodexRuntime(
    {
      cwd: process.cwd(),
      businessSessionId: "sess-output-replay",
      bridge,
      client: { command: process.execPath, args: [server(REPLAY)] },
    },
    {
      onEvent: (event) => events.push(event),
      onCommandOutput: (chunk) => chunks.push({ ...chunk }),
    },
  );
  closers.push(runtime);
  await runtime.start();
  await (
    await runtime.send({ text: "go" })
  ).done;
  expect(chunks).toEqual([
    { threadId: "t-fake", turnId: "cli-turn-7", itemId: "a", offset: 0, delta: "🚲" },
    { threadId: "t-fake", turnId: "cli-turn-7", itemId: "c", offset: 0, delta: "next" },
  ]);
  const tools = events.filter((event) => event.type.startsWith("tool_"));
  expect(
    tools.map((event) => [
      event.type,
      event.type === "tool_use_start"
        ? event.toolCall.id
        : event.type === "tool_result"
          ? event.result.id
          : event.type,
    ]),
  ).toEqual([
    ["tool_use_start", "a"],
    ["tool_result", "a"],
    ["tool_result", "b"],
    ["tool_use_start", "c"],
    ["tool_result", "c"],
  ]);
  expect(tools[0]).toMatchObject({ toolCall: { args: { command: "run" } } });
  expect(JSON.stringify(tools[0])).not.toMatch(/exitCode|durationMs/);
  const failed = tools[1]!.type === "tool_result" ? tools[1]!.result : undefined;
  expect(failed).toMatchObject({
    result: "🚲",
    isError: true,
    error: "Command exited with code 2.",
  });
  expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "completed" });
});

/**
 * A scripted app-server that runs `BODY` for every `turn/start` (turn ids
 * `cli-turn-7`, `cli-turn-8`, ...). `process.argv[2]` is a comma-separated mode
 * list: `early` sends `turn/started` before the response; the other modes add
 * notifications that name a different turn of the same thread.
 */
function scripted(body: string): string {
  return `
import { createInterface } from "node:readline";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const thread = "t-fake";
const mode = new Set((process.argv[2] ?? "").split(","));
let turns = 0;
const cmd = (id, extra = {}) => ({ id, type: "commandExecution", command: "run", status: "inProgress", ...extra });
createInterface({ input: process.stdin }).on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.method === "initialize") return send({ id: m.id, result: {} });
  if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: thread } } });
  if (m.method === "turn/interrupt") return send({ id: m.id, result: {} });
  if (m.method === "thread/backgroundTerminals/list") return send({ id: m.id, result: { data: [] } });
  if (m.method !== "turn/start") return;
  const turn = "cli-turn-" + (7 + turns++);
  const note = (method, params) => send({ method, params: { threadId: thread, turnId: turn, ...params } });
  const frame = (method, params) => send({ method, params: { threadId: thread, ...params } });
  const start = (id, extra) => note("item/started", { item: cmd(id, extra) });
  const out = (itemId, delta) => note("item/commandExecution/outputDelta", { itemId, delta });
  const finish = (id, extra = {}) => note("item/completed", { item: cmd(id, { status: "completed", exitCode: 0, durationMs: 1, ...extra }) });
  const started = () => send({ method: "turn/started", params: { threadId: thread, turn: { id: turn } } });
  if (mode.has("early")) started();
  send({ id: m.id, result: { turn: { id: turn } } });
  if (!mode.has("early")) started();
  ${body}
  send({ method: "turn/completed", params: { threadId: thread, turn: { id: turn, status: "completed" } } });
});
`;
}

/** 320 settled commands, far replays, 64 concurrent live commands and edge cases. */
const LONG_TURN = scripted(`
  for (let j = 0; j < 320; j++) { start("old-" + j); finish("old-" + j, { aggregatedOutput: "old" }); }
  finish("ghost", { aggregatedOutput: "ghost" });
  const replays = [...Array(64).keys(), 150, 257, 319];
  for (const j of replays) { start("old-" + j); out("old-" + j, "late"); }
  start("ghost"); out("ghost", "late");
  for (let j = 0; j < 65; j++) { start("live-" + j); out("live-" + j, "L"); }
  for (let j = 0; j < 65; j++) finish("live-" + j, { aggregatedOutput: "L" });
  for (const j of replays) { start("old-" + j); out("old-" + j, "late"); }
  start("x"); start("y", { exitCode: null, durationMs: null });
  out("x", "a"); out("y", "b"); start("x"); out("x", "c");
  finish("y", { status: "failed", exitCode: 2, durationMs: 5, aggregatedOutput: "b" });
  out("y", "late");
  finish("x", { aggregatedOutput: "ac", command: "run --settled" });
  out("x", "late");
  start("quiet"); finish("quiet");
`);

/** One command whose two output pieces surround notifications of another turn. */
const OTHER_TURN = scripted(`
  const prev = "earlier-turn";
  start("new");
  out("new", "new");
  if (mode.has("completed")) frame("turn/completed", { turn: { id: prev, status: "completed" } });
  if (mode.has("interrupted")) frame("turn/completed", { turn: { id: prev, status: "interrupted" } });
  if (mode.has("error")) frame("error", { turnId: prev, willRetry: false, error: { message: "prior" } });
  if (mode.has("started")) frame("turn/started", { turn: { id: prev } });
  if (mode.has("item")) frame("item/completed", { turnId: prev, item: cmd("new", { status: "completed", aggregatedOutput: "stale" }) });
  if (mode.has("retry")) note("error", { willRetry: true, error: { message: "retry" } });
  start("new");
  out("new", "-done");
  finish("new", { aggregatedOutput: "new-done" });
`);

function runtimeFor(
  source: string,
  mode: string,
  hooks: ConstructorParameters<typeof CodexRuntime>[1],
  experimentalApi?: boolean,
): CodexRuntime {
  const runtime = new CodexRuntime(
    {
      cwd: process.cwd(),
      businessSessionId: "sess-output-scripted",
      bridge,
      ...(experimentalApi === undefined ? {} : { experimentalApi }),
      client: { command: process.execPath, args: [server(source), mode] },
    },
    hooks,
  );
  closers.push(runtime);
  return runtime;
}

const toolIds = (events: StreamEvent[], type: "tool_use_start" | "tool_result") =>
  events.flatMap((event) =>
    event.type === type
      ? [event.type === "tool_use_start" ? event.toolCall.id : event.result.id]
      : [],
  );

test("a long turn tracks every settled command exactly and keeps 64 live streams", async () => {
  const chunks: CodexCommandOutputChunk[] = [];
  const events: StreamEvent[] = [];
  const runtime = runtimeFor(LONG_TURN, "", {
    onEvent: (event) => events.push(event),
    onCommandOutput: (chunk) => chunks.push({ ...chunk }),
  });
  await runtime.start();
  await (
    await runtime.send({ text: "go" })
  ).done;
  const live = Array.from({ length: 64 }, (_, j) => ["live-" + j, 0, "L"]);
  expect(chunks.map((chunk) => [chunk.itemId, chunk.offset, chunk.delta])).toEqual([
    ...live,
    ["x", 0, "a"],
    ["y", 0, "b"],
    ["x", 1, "c"],
  ]);
  expect(new Set(chunks.map((chunk) => chunk.turnId))).toEqual(new Set(["cli-turn-7"]));
  const olds = Array.from({ length: 320 }, (_, j) => "old-" + j);
  const lives = Array.from({ length: 65 }, (_, j) => "live-" + j);
  // A repeated start of the active "x" is forwarded as before; its offset continues.
  expect(toolIds(events, "tool_use_start")).toEqual([...olds, ...lives, "x", "y", "x", "quiet"]);
  expect(toolIds(events, "tool_result")).toEqual([...olds, "ghost", ...lives, "y", "x", "quiet"]);
  const byId = (id: string) =>
    events.flatMap((event) =>
      event.type === "tool_result" && event.result.id === id ? [event.result] : [],
    );
  const startOf = events.find(
    (event) => event.type === "tool_use_start" && event.toolCall.id === "y",
  );
  expect(startOf).toMatchObject({ toolCall: { args: { command: "run" } } });
  expect(JSON.stringify(startOf)).not.toMatch(/exitCode|durationMs/);
  expect(byId("y")).toEqual([
    expect.objectContaining({ result: "b", isError: true, error: "Command exited with code 2." }),
  ]);
  expect(byId("x")).toEqual([expect.objectContaining({ result: "ac" })]);
  expect(
    events.filter((event) => event.type === "tool_use_args_delta" && event.toolCallId === "x"),
  ).toEqual([expect.objectContaining({ args: { command: "run --settled" } })]);
  expect(
    events.filter((event) => event.type === "tool_use_args_delta" && event.toolCallId !== "x"),
  ).toEqual([]);
  expect(byId("quiet")).toEqual([
    { id: "quiet", toolName: "commandExecution", presentation: "commandExecution" },
  ]);
  expect(events.filter((event) => event.type === "turn_complete")).toEqual([
    { type: "turn_complete", reason: "completed" },
  ]);
});

const OTHERS = ["retry", "item", "completed", "interrupted", "error", "started"];
const ORDER_MODES = ["clean", "early", ...OTHERS, ...OTHERS.map((mode) => `early,${mode}`)];

test.each(
  [false, undefined].flatMap((experimentalApi) =>
    ORDER_MODES.map((mode) => [mode, experimentalApi] as const),
  ),
)(
  "the bound turn ignores other-turn notifications (%s, experimental api %p)",
  async (label, experimentalApi) => {
    const mode = label === "clean" ? "" : label;
    const log: string[] = [];
    const chunks: CodexCommandOutputChunk[] = [];
    const runtime = runtimeFor(
      OTHER_TURN,
      mode,
      {
        onNotification: (method, params) => {
          const turn = (params as { turn?: { id?: string } })?.turn;
          if (method === "turn/completed") log.push(`notify:${turn?.id}`);
        },
        onCommandOutput: (chunk) => chunks.push({ ...chunk }),
      },
      experimentalApi,
    );
    await runtime.start();
    for (const turnId of ["cli-turn-7", "cli-turn-8"]) {
      const events: StreamEvent[] = [];
      const handle = await runtime.send({ text: "go" }, (event) => {
        events.push(event);
        if (event.type === "turn_complete") log.push(`complete:${event.reason}`);
      });
      await handle.done;
      log.push(`done:${turnId}`);
      expect(handle.turnId).toBe(turnId);
      expect(
        chunks.splice(0).map((chunk) => [chunk.turnId, chunk.itemId, chunk.offset, chunk.delta]),
      ).toEqual([
        [turnId, "new", 0, "new"],
        [turnId, "new", 3, "-done"],
      ]);
      expect(toolIds(events, "tool_result")).toEqual(["new"]);
      expect(
        events.flatMap((event) => (event.type === "tool_result" ? [event.result.result] : [])),
      ).toEqual(["new-done"]);
      expect(events.filter((event) => event.type === "stream_request_start")).toHaveLength(1);
      expect(events.filter((event) => event.type === "error")).toEqual([]);
      expect(events.filter((event) => event.type === "turn_complete")).toEqual([
        { type: "turn_complete", reason: "completed" },
      ]);
      expect(events.at(-1)).toEqual({ type: "turn_complete", reason: "completed" });
    }
    const own = log.filter((entry) => !entry.startsWith("notify:earlier"));
    expect(own).toEqual([
      "notify:cli-turn-7",
      "complete:completed",
      "done:cli-turn-7",
      "notify:cli-turn-8",
      "complete:completed",
      "done:cli-turn-8",
    ]);
  },
);
