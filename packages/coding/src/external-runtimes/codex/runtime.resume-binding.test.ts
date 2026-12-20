/**
 * A resumed Codex thread (`excludeTurns`) may deliver notifications of turns
 * this process never saw before `turn/start` answers. Only the answered turn id
 * owns the turn: driven by a FAKE app-server over the real stdio client, older
 * turns' starts, items, output, errors and terminals never reach the turn, and
 * a Stop pressed early reaches the answered turn exactly once.
 *
 * The server orders everything with protocol messages only: frames written
 * before the `turn/start` answer, the answer itself, and (for Stop cases) the
 * `turn/interrupt` request it waits for. Nothing here sleeps.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import type { McpBridgeHandle } from "../shared/mcp-bridge.js";
import type { CodexCommandOutputChunk } from "./event-translator.js";
import { CodexRuntime } from "./runtime.js";

const dirs: string[] = [];
const closers: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  for (const closer of closers.splice(0)) await closer.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * argv: flow (`fresh`, `resume-first`, `resume-second`) and mode. The target
 * turn is the first `turn/start` of the process, or the second for
 * `resume-second`; an earlier turn runs cleanly. Mode picks the frames sent
 * before the target turn's answer.
 */
const SERVER = `
import { createInterface } from "node:readline";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const thread = "t-fake";
const old = "prior-unknown";
const [flow, mode] = process.argv.slice(2);
let turns = 0;
let afterStop;
const stops = [];
const cmd = (id, extra = {}) => ({ id, type: "commandExecution", command: "run", status: "inProgress", ...extra });
const start = (t) => send({ method: "turn/started", params: { threadId: thread, turn: { id: t } } });
const end = (t, status = "completed") => send({ method: "turn/completed", params: { threadId: thread, turn: { id: t, status } } });
const note = (t, method, params) => send({ method, params: { threadId: thread, turnId: t, ...params } });
const tool = (t, label) => {
  note(t, "item/started", { item: cmd("same") });
  note(t, "item/commandExecution/outputDelta", { itemId: "same", delta: label });
  note(t, "item/commandExecution/outputDelta", { itemId: "same", delta: "-done" });
  note(t, "item/completed", { item: cmd("same", { status: "completed", exitCode: 0, aggregatedOutput: label + "-done" }) });
};
createInterface({ input: process.stdin }).on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.method === "initialize") return send({ id: m.id, result: {} });
  if (m.method === "thread/start") return send({ id: m.id, result: { thread: { id: thread } } });
  if (m.method === "thread/resume") {
    if (m.params.threadId !== thread || m.params.excludeTurns !== true) process.exit(3);
    return send({ id: m.id, result: { thread: { id: thread } } });
  }
  if (m.method === "thread/backgroundTerminals/list") return send({ id: m.id, result: { data: [] } });
  if (m.method === "turn/interrupt") {
    stops.push(m.params.turnId);
    send({ id: m.id, result: {} });
    const next = afterStop;
    afterStop = undefined;
    return next?.();
  }
  if (m.method !== "turn/start") return;
  const own = "cli-turn-" + (7 + turns++);
  const respond = () => send({ id: m.id, result: { turn: { id: own } } });
  const target = flow === "resume-second" ? turns === 2 : turns === 1;
  if (!target) { respond(); start(own); tool(own, "first"); end(own); return; }
  let started = false, ran = false, ended = false;
  const startOwn = () => { if (!started) { started = true; start(own); } };
  let reported = false;
  const report = () => { if (!reported) { reported = true; send({ method: "probe/stops", params: { stops: [...stops] } }); } };
  switch (mode) {
    case "old-start": start(old); break;
    case "old-items": tool(old, "old"); break;
    case "old-completed": end(old); break;
    case "old-interrupted": end(old, "interrupted"); break;
    case "old-error": note(old, "error", { willRetry: false, error: { message: "old" } }); break;
    case "old-all": start(old); tool(old, "old"); end(old); break;
    case "known-old": start("cli-turn-7"); tool("cli-turn-7", "stale"); end("cli-turn-7"); break;
    case "two-starts": start(old); startOwn(); tool(own, "new"); ran = true; break;
    case "own-early": startOwn(); tool(own, "new"); ran = true; report(); end(own); ended = true; break;
    case "retry": note(own, "error", { willRetry: true, error: { message: "retry" } }); break;
    case "no-turn-id": send({ method: "error", params: { threadId: thread, willRetry: true, error: { message: "retry" } } }); break;
    case "stop": start(old); break;
    case "fresh-stop": startOwn(); break;
  }
  if (mode === "fresh-stop") {
    afterStop = () => { respond(); report(); end(own, "interrupted"); };
    return;
  }
  respond();
  if (mode === "stop") {
    afterStop = () => { startOwn(); report(); end(own, "interrupted"); };
    return;
  }
  startOwn();
  if (!ran) tool(own, "new");
  report();
  if (!ended) end(own);
});
`;

function server(): string {
  const dir = mkdtempSync(join(tmpdir(), "codeshell-codex-resume-"));
  dirs.push(dir);
  const file = join(dir, "server.mjs");
  writeFileSync(file, SERVER);
  return file;
}

const bridge: McpBridgeHandle = {
  url: "http://127.0.0.1:1/mcp",
  token: "T",
  tokenEnvVar: "CODESHELL_CODEX_MCP_TOKEN",
  close: async () => {},
};

/** Frames each mode sends for turns other than the target, as the hook sees them. */
const OTHER_FRAMES: Record<string, number> = {
  "old-start": 1,
  "old-items": 4,
  "old-completed": 1,
  "old-interrupted": 1,
  "old-error": 1,
  "old-all": 6,
  "known-old": 6,
  "two-starts": 1,
  stop: 1,
};

const RESUMED = [
  "clean",
  "old-start",
  "old-items",
  "old-completed",
  "old-interrupted",
  "old-error",
  "old-all",
  "two-starts",
  "own-early",
  "retry",
  "no-turn-id",
  "stop",
];
const CASES = [
  ...["clean", "own-early", "fresh-stop"].map((mode) => ["fresh", mode] as const),
  ...RESUMED.map((mode) => ["resume-first", mode] as const),
  ...[...RESUMED, "known-old"].map((mode) => ["resume-second", mode] as const),
];

test.each(
  [false, undefined].flatMap((experimentalApi) =>
    CASES.map(([flow, mode]) => [flow, mode, experimentalApi] as const),
  ),
)(
  "%s turn with %s frames (experimental api %p) belongs only to the answered turn",
  async (flow, mode, experimentalApi) => {
    const second = flow === "resume-second";
    const own = second ? "cli-turn-8" : "cli-turn-7";
    const stopping = mode === "stop" || mode === "fresh-stop";
    const chunks: CodexCommandOutputChunk[] = [];
    const unified: StreamEvent[] = [];
    const sequence: string[] = [];
    const seen: string[] = [];
    const started: string[][] = [];
    let stops: unknown;
    const runtime = new CodexRuntime(
      {
        cwd: process.cwd(),
        businessSessionId: "sess-resume-binding",
        bridge,
        ...(flow === "fresh" ? {} : { resumeRuntimeSessionId: "t-fake" }),
        ...(experimentalApi === undefined ? {} : { experimentalApi }),
        client: { command: process.execPath, args: [server(), flow, mode] },
      },
      {
        onTurnStarted: (threadId, turnId) => started.push([threadId, turnId]),
        onNotification: (method, params) => {
          const record = params as { turnId?: string; turn?: { id?: string }; stops?: unknown };
          const turnId = record?.turn?.id ?? record?.turnId;
          seen.push(`${method}:${turnId ?? ""}`);
          if (method === "probe/stops") stops = record.stops;
          if (method === "turn/completed" && turnId === own) sequence.push("end");
        },
        onEvent: (event) => {
          unified.push(event);
          if (event.type === "turn_complete") sequence.push("published");
        },
        onCommandOutput: (chunk) => chunks.push({ ...chunk }),
      },
    );
    closers.push(runtime);
    await runtime.start();

    const perTurn: StreamEvent[] = [];
    const sink = second
      ? (event: StreamEvent) => {
          perTurn.push(event);
          if (event.type === "turn_complete") sequence.push("published");
        }
      : undefined;
    if (second) {
      const first = await runtime.send({ text: "first" }, sink);
      await first.done;
      expect(first.turnId).toBe("cli-turn-7");
      expect(chunks.splice(0).map((chunk) => [chunk.turnId, chunk.delta])).toEqual([
        ["cli-turn-7", "first"],
        ["cli-turn-7", "-done"],
      ]);
      perTurn.length = 0;
      unified.length = 0;
      sequence.length = 0;
      seen.length = 0;
      started.length = 0;
    }
    const sending = runtime.send({ text: "go" }, sink);
    const stopping2 = stopping ? Promise.all([runtime.interrupt(), runtime.interrupt()]) : null;
    const handle = await sending;
    await stopping2;
    await handle.done;

    const events = second ? perTurn : unified;
    expect(handle.turnId).toBe(own);
    expect(started).toEqual([["t-fake", own]]);
    expect(stops).toEqual(stopping ? [own] : []);
    expect(chunks.map((chunk) => [chunk.turnId, chunk.offset, chunk.delta])).toEqual(
      stopping
        ? []
        : [
            [own, 0, "new"],
            [own, 3, "-done"],
          ],
    );
    expect(events.filter((event) => event.type === "stream_request_start")).toHaveLength(1);
    expect(
      events.flatMap((event) => (event.type === "tool_use_start" ? [event.toolCall.id] : [])),
    ).toEqual(stopping ? [] : ["same"]);
    expect(
      events.flatMap((event) => (event.type === "tool_result" ? [event.result.result] : [])),
    ).toEqual(stopping ? [] : ["new-done"]);
    expect(events.filter((event) => event.type === "error")).toEqual([]);
    expect(events.filter((event) => event.type === "turn_complete")).toEqual([
      { type: "turn_complete", reason: stopping ? "aborted_streaming" : "completed" },
    ]);
    expect(events.at(-1)?.type).toBe("turn_complete");
    expect(sequence).toEqual(["end", "published"]);
    // A per-turn sink takes the whole turn; nothing leaks to the shared sink.
    if (second) expect(unified).toEqual([]);
    // The raw hook still sees every frame once, immediately.
    expect(seen.filter((entry) => entry === `turn/completed:${own}`)).toHaveLength(1);
    const others = seen.filter(
      (entry) => !entry.endsWith(`:${own}`) && !entry.endsWith(":") && !entry.startsWith("probe/"),
    );
    expect(others).toHaveLength(OTHER_FRAMES[mode] ?? 0);
  },
  5000,
);

/**
 * Abnormal answers to a resumed turn's `turn/start`. argv: mode. Every mode
 * first sends frames of an unknown older turn, then answers the first
 * `turn/start` per mode; the second `turn/start` always runs cleanly.
 */
const ABNORMAL = `
import { createInterface } from "node:readline";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const thread = "t-fake";
const old = "prior-unknown";
const mode = process.argv[2];
let turns = 0;
let afterStop;
const cmd = (id, extra = {}) => ({ id, type: "commandExecution", command: "run", status: "inProgress", ...extra });
const start = (t) => send({ method: "turn/started", params: { threadId: thread, turn: { id: t } } });
const end = (t, status = "completed") => send({ method: "turn/completed", params: { threadId: thread, turn: { id: t, status } } });
const note = (t, method, params) => send({ method, params: { threadId: thread, turnId: t, ...params } });
const tool = (t, label) => {
  note(t, "item/started", { item: cmd("same") });
  note(t, "item/commandExecution/outputDelta", { itemId: "same", delta: label });
  note(t, "item/completed", { item: cmd("same", { status: "completed", exitCode: 0, aggregatedOutput: label }) });
};
createInterface({ input: process.stdin }).on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.method === "initialize") return send({ id: m.id, result: {} });
  if (m.method === "thread/resume") return send({ id: m.id, result: { thread: { id: thread } } });
  if (m.method === "thread/backgroundTerminals/list") return send({ id: m.id, result: { data: [] } });
  if (m.method === "turn/interrupt") {
    send({ method: "probe/stop", params: { stopped: m.params.turnId } });
    send({ id: m.id, result: {} });
    const next = afterStop;
    afterStop = undefined;
    return next?.();
  }
  if (m.method !== "turn/start") return;
  const own = "cli-turn-" + (7 + turns++);
  if (turns === 2) {
    send({ id: m.id, result: { turn: { id: own } } });
    start(own); tool(own, "next"); end(own);
    return;
  }
  start(old); tool(old, "old");
  if (mode === "overflow") for (let j = 0; j < 1100; j++) note(old, "item/commandExecution/outputDelta", { itemId: "same", delta: "x" });
  send({ method: "probe/ready", params: {} });
  if (mode === "reject") return send({ id: m.id, error: { code: -32000, message: "refused" } });
  if (mode === "disconnect") return process.exit(0);
  if (mode === "close") return;
  if (mode === "no-id") return send({ id: m.id, result: { turn: {} } });
  // overflow: answer, then the abandoned turn keeps running until stopped.
  send({ id: m.id, result: { turn: { id: own } } });
  afterStop = () => { start(own); tool(own, "late"); end(own, "interrupted"); };
});
`;

function abnormal(): string {
  const dir = mkdtempSync(join(tmpdir(), "codeshell-codex-resume-"));
  dirs.push(dir);
  const file = join(dir, "abnormal.mjs");
  writeFileSync(file, ABNORMAL);
  return file;
}

test.each(["reject", "no-id", "overflow", "close", "disconnect"])(
  "a resumed turn answered by %s settles once and holds nothing back",
  async (mode) => {
    const unified: StreamEvent[] = [];
    const chunks: CodexCommandOutputChunk[] = [];
    const stops: string[] = [];
    let ready!: () => void;
    const readySignal = new Promise<void>((resolve) => (ready = resolve));
    const runtime = new CodexRuntime(
      {
        cwd: process.cwd(),
        businessSessionId: "sess-resume-abnormal",
        bridge,
        resumeRuntimeSessionId: "t-fake",
        client: { command: process.execPath, args: [abnormal(), mode] },
      },
      {
        onNotification: (method, params) => {
          if (method === "probe/ready") ready();
          if (method === "probe/stop") stops.push((params as { stopped: string }).stopped);
        },
        onEvent: (event) => unified.push(event),
        onCommandOutput: (chunk) => chunks.push({ ...chunk }),
      },
    );
    closers.push(runtime);
    await runtime.start();
    unified.length = 0;
    const first: StreamEvent[] = [];
    let settled = 0;
    const sending = runtime.send({ text: "go" }, (event) => first.push(event));
    const settling = sending.then(
      async (handle) => {
        await handle.done;
        settled += 1;
        return handle.turnId;
      },
      (error: unknown) => {
        settled += 1;
        return error instanceof Error ? "rejected" : "rejected?";
      },
    );
    if (mode === "close") {
      await readySignal;
      await runtime.close();
    }
    const outcome = await settling;
    expect(settled).toBe(1);
    const kinds = first.map((event) =>
      event.type === "turn_complete" ? `${event.type}:${event.reason}` : event.type,
    );
    if (mode === "no-id") {
      // Held frames cannot be attributed without an id: the turn ends
      // incomplete once instead of adopting the older turn or waiting forever.
      expect(outcome).toBeUndefined();
      expect(kinds).toEqual(["error", "turn_complete:replay_incomplete"]);
      expect(chunks).toEqual([]);
    } else if (mode === "overflow") {
      expect(outcome).toBe("cli-turn-7");
      expect(kinds).toEqual(["error", "turn_complete:replay_incomplete"]);
      expect(chunks).toEqual([]);
    } else {
      expect(outcome).toBe("rejected");
      expect(kinds).toEqual([]);
      expect(chunks).toEqual([]);
    }
    expect(unified).toEqual([]);
    if (mode === "close" || mode === "disconnect") return;

    // The next turn starts clean: nothing held from the first one leaks into it.
    const next: StreamEvent[] = [];
    const handle = await runtime.send({ text: "again" }, (event) => next.push(event));
    await handle.done;
    expect(handle.turnId).toBe("cli-turn-8");
    expect(stops).toEqual(mode === "overflow" ? ["cli-turn-7"] : []);
    expect(chunks.filter((chunk) => chunk.turnId !== "cli-turn-7")).toEqual([
      { threadId: "t-fake", turnId: "cli-turn-8", itemId: "same", offset: 0, delta: "next" },
    ]);
    expect(
      next.flatMap((event) => (event.type === "tool_result" ? [event.result.result] : [])),
    ).toEqual(["next"]);
    expect(next.filter((event) => event.type === "turn_complete")).toEqual([
      { type: "turn_complete", reason: "completed" },
    ]);
    expect(unified).toEqual([]);
    if (mode === "overflow") expect(chunks).toHaveLength(1);
  },
  5000,
);
