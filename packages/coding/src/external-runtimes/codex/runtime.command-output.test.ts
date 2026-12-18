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
