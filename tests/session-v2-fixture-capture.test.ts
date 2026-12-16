import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SessionManager } from "../packages/core/src/session/session-manager.js";
import {
  readOutputJournal,
  SessionOutputJournal,
  type OutputJournalPage,
} from "../packages/core/src/session/output-journal.js";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listTurns,
} from "../packages/core/src/session/item-fold/index.js";
import type { StreamEvent } from "../packages/core/src/types.js";
import { publish } from "../scripts/fixtures/session-v2/capture.js";
import { readCommitted } from "../scripts/fixtures/session-v2/journal.js";
import { validatePool, type Sample, type Scene } from "../scripts/fixtures/session-v2/validate.js";

const marker = "CANARY_754913";
const secret = "https://example.invalid/" + marker;
const number = 9832715;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sandbox() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "capture-" + marker));
  dirs.push(dir);
  const root = join(dir, "sessions");
  mkdirSync(root);
  return { dir, root, out: join(dir, "private-" + marker) };
}

function synthetic(root: string, provider = "openai", id = marker) {
  const manager = new SessionManager(root);
  const session = manager.create(root, marker, provider, id);
  const turn = (clientMessageId = marker + "-client") => {
    const runId = session.transcript.appendMessage("user", secret).id;
    manager.startSessionRun(session.state, runId, clientMessageId);
    const writer = new SessionOutputJournal(root, id, runId);
    writer.appendBatch([
      {
        type: "session_user_message",
        text: secret,
        clientMessageId,
        sessionId: id,
        attachments: [{ name: marker, size: number, absPath: "/" + marker }],
        transcriptMessage: {
          cwd: secret,
          content: [{ type: "image", source: { media_type: marker, byteLength: number } }],
        },
      },
      { type: "session_started", sessionId: id, promptTokens: number, startedAt: number },
    ]);
    return { writer, runId };
  };
  const host = () => new SessionOutputJournal(root, id, { kind: "host", id: marker });
  return { turn, host, path: join(root, id) };
}
const done: StreamEvent = {
  type: "turn_complete",
  reason: "completed",
  text: secret,
  usage: { promptTokens: number },
  durationMs: number,
};
const delta: StreamEvent = { type: "text_delta", text: secret, tokens: number };
const call = (id: string, toolName: string, args = {}): StreamEvent => ({
  type: "tool_use_start",
  toolCall: { id, toolName, args },
});
const result = (id: string, toolName: string): StreamEvent => ({
  type: "tool_result",
  result: { id, toolName, result: secret },
});
const request = (messageId: string): StreamEvent => ({
  type: "stream_request_start",
  messageId,
  turnNumber: number,
});

const scripts = resolve("scripts/fixtures/session-v2");
function clean(value: string) {
  for (const token of [marker, secret, String(number), Buffer.from(marker).toString("base64")])
    expect(value.includes(token)).toBe(false);
}
function command(file: string, args: string[], success = true) {
  const res = spawnSync(
    process.execPath,
    ["--no-env-file", "--no-install", join(scripts, file), ...args],
    {
      timeout: 10000,
    },
  );
  const stdout = res.stdout.toString();
  clean(stdout);
  clean(res.stderr.toString());
  expect(res.signal).toBeNull();
  expect(res.status).toBe(success ? 0 : 1);
  if (success) expect(res.stderr.length).toBe(0);
  return stdout;
}
function capture(root: string, out: string) {
  const report = JSON.parse(command("capture.ts", ["--root", root, "--out", out]));
  expect(readdirSync(out)).toEqual(["pool.json"]);
  const file = join(out, "pool.json");
  expect(lstatSync(out).mode & 0o777).toBe(0o700);
  expect(lstatSync(file).mode & 0o777).toBe(0o600);
  const data = readFileSync(file, "utf8");
  clean(data);
  command("validate.ts", [file]);
  const pool = validatePool(JSON.parse(data));
  for (const sample of pool) {
    expect(sample.source).toBe("recorded");
    expect(sample.events.length).toBeGreaterThan(1);
    expect(project(sample).length).toBeGreaterThan(0);
  }
  return {
    report,
    data,
    pool,
    sample: (scene: Scene) => pool.find((s) => s.scenes.includes(scene))!,
  };
}
function project(sample: Sample) {
  const state = createFoldState("example");
  const snapshot = createFoldSnapshot();
  sample.events.forEach((event, index) =>
    applyFoldOps(snapshot, foldEvent(state, { event, ordinal: index + 1 })),
  );
  return listTurns(snapshot);
}
function before(root: string) {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const path = join(root, name);
      const stat = lstatSync(path);
      return [name, stat.ino, stat.mtimeMs, stat.size, stat.isFile() ? readFileSync(path) : null];
    });
}

test("full CLI keeps causal windows across runs, removes nested payloads and replays through fold", () => {
  const { dir, root, out } = sandbox();
  const f = synthetic(root);
  const { writer, runId } = f.turn();
  const msg = marker + "-message";
  const q = marker + "-question";
  const a = marker + "-a";
  const b = marker + "-b";
  const child = marker + "-child";
  const unknown = "DriveAgent" + marker;
  const payload = {
    [marker]: [{ [secret]: number }],
    command: secret,
    cwd: secret,
    options: [{ label: marker }],
    model: marker,
  };
  writer.appendBatch([
    request(msg),
    delta,
    { type: "tombstone", messageId: msg },
    request(msg + "2"),
    call(a, "Bash", payload),
    call(b, unknown, payload),
    { type: "tool_use_args_delta", toolCallId: a, args: payload },
    {
      type: "tool_result",
      result: {
        id: b,
        toolName: unknown,
        result: secret,
        error: secret,
        contentBlocks: [
          { type: "image", source: { type: "base64", media_type: marker, data: secret } },
        ],
      },
    },
    result(a, "Bash"),
    { type: "context_compact", strategy: "summary", before: number, after: number },
    call(q, "AskUserQuestionAsync", payload),
    {
      type: "tool_result",
      result: {
        id: q,
        toolName: "AskUserQuestionAsync",
        question: { status: "asked", requestId: q },
        result: secret,
      },
    },
    {
      type: "turn_diff",
      turnId: runId,
      cwd: secret,
      files: [{ path: secret, status: "modified", diff: secret, added: number, removed: number }],
      complete: true,
      omissions: [],
      trackedPaths: [secret],
      toolCallIds: [a],
    },
    { type: "error", error: secret, ...payload } as StreamEvent,
  ]);
  const host = f.host();
  host.appendBatch([
    { type: "agent_start", agentId: child, description: secret },
    { type: "agent_backgrounded", agentId: child, description: secret },
  ]);
  writer.appendBatch([
    request(msg + "3"),
    delta,
    delta,
    {
      type: "assistant_message",
      messageId: msg + "3",
      message: { role: "assistant", content: [{ type: "text", text: secret + secret }] },
    },
    done,
  ]);
  const next = f.turn("ask-user-" + q);
  host.appendBatch([
    { type: "text_delta", agentId: child, text: secret },
    { type: "agent_end", agentId: child, description: secret, text: secret },
  ]);
  next.writer.appendBatch([delta, done]);
  appendFileSync(join(f.path, "output-journal.jsonl"), "{" + marker);
  const original = before(root);
  const { pool, data, sample } = capture(root, out);
  expect(data.includes(runId)).toBe(false);
  expect(data.includes(next.runId)).toBe(false);
  expect(capture(root, join(dir, "again")).data).toBe(data);
  expect(before(root)).toEqual(original);
  expect(pool.flatMap((s) => s.scenes)).not.toContain("drive");
  for (const scene of [
    "native",
    "compact",
    "agent",
    "agent-background",
    "agent-cross-turn",
    "parallel",
    "retry",
    "stream",
    "turn-diff",
    "async-asked",
  ] as const)
    expect(!!sample(scene)).toBe(true);
  const linked = sample("async-next-turn");
  const [first, second] = project(linked);
  const question = first.items.find((item) => item.type === "question")!;
  expect(question.status).toBe("completed");
  expect(
    second.items.some((item) => item.type === "userMessage" && item.answers === question.itemId),
  ).toBe(true);
  expect(first.items.some((item) => item.type === "subAgent" && item.status === "completed")).toBe(
    true,
  );
  const text = linked.events
    .filter((e) => e.type === "text_delta")
    .slice(1, 3)
    .map((e) => e.text)
    .join("");
  const full = linked.events.find((e) => e.type === "assistant_message")!;
  expect(full.message.content).toEqual([{ type: "text", text }]);
  expect(linked.events.find((e) => e.type === "turn_complete")!.text).toBe(text);
  const diff = linked.events.find((e) => e.type === "turn_diff")!;
  expect(diff.turnId).toBe(first.turnId);
  expect(diff.toolCallIds[0]).toBe(
    linked.events.find((e) => e.type === "tool_use_start")!.toolCall.id,
  );
});

test("both external providers, fragments spanning pages, frozen head and hidden results", () => {
  const { root, out } = sandbox();
  const writer = synthetic(root, "codex").turn().writer;
  writer.append(call(marker, "commandExecution"));
  writer.append({
    type: "tool_result",
    result: { id: marker, toolName: "commandExecution", result: secret.repeat(48000) },
  });
  writer.append(done);
  const c = synthetic(root, "claude-code", marker + "cc").turn().writer;
  c.appendBatch([
    call(marker, "Read", { file_path: secret }),
    {
      type: "tool_result",
      result: {
        id: marker,
        toolName: "Read",
        sensitive: true,
        result: secret,
        displayResult: secret,
        transcriptResult: secret,
        error: secret,
        question: { status: "answered", answer: secret },
      },
    },
    {
      type: "tool_use_start",
      toolCall: {
        id: "hidden",
        toolName: "Bash",
        uiVisibility: "hidden",
        args: { command: secret },
      },
    },
    {
      type: "tool_result",
      result: { id: "hidden", toolName: "Bash", uiVisibility: "hidden", result: secret },
    },
    delta,
    done,
  ]);
  const first = readOutputJournal(root, marker, { retainedStart: true, maxFrames: 2048 });
  expect(first.complete).toBe(false);
  const observed: string[] = [];
  let pages = 0;
  readCommitted(
    root,
    marker,
    (event) => observed.push(event.type),
    (base, id, options) => {
      expect(options?.maxFrames).toBe(2048);
      expect(options?.retainedStart).toBe(true);
      if (pages++) expect(options?.through === first.through).toBe(true);
      const page = readOutputJournal(base, id, options);
      if (pages === 1) writer.append({ type: "error", error: secret });
      return page;
    },
  );
  expect(pages).toBeGreaterThan(1);
  expect(observed).toEqual([
    "session_user_message",
    "session_started",
    "tool_use_start",
    "tool_result",
    "turn_complete",
  ]);
  const { sample } = capture(root, out);
  expect(sample("large-result").runtime).toBe("codex");
  expect(sample("claude-code").runtime).toBe("claude-code");
  const hidden = sample("withheld").events.filter((e) => e.type === "tool_result");
  expect(hidden).toHaveLength(2);
  for (const { result } of hidden) {
    expect(result.withheld).toBe(true);
    for (const key of ["result", "question", "displayResult", "error", "transcriptResult"])
      expect(key in result).toBe(false);
  }
});

test("matches structural calls, arguments and receipts without guessing a work binding", () => {
  const { root, out } = sandbox();
  const f = synthetic(root);
  const { writer } = f.turn();
  const client = marker + "-client";
  writer.appendBatch([
    call("sync", "AskUserQuestion", { question: secret }),
    {
      type: "tool_result",
      result: {
        id: "sync",
        toolName: "AskUserQuestion",
        question: { status: "answered", answer: secret },
      },
    },
    call("d", "DriveAgent"),
    {
      type: "tool_use_args_delta",
      toolCallId: "d",
      args: { cli: "codex", isolation: "worktree", background: true, prompt: secret },
    },
    { type: "tool_result", result: { id: "d", toolName: "DriveAgent", result: "jobId=" + marker } },
    call("fg", "DriveAgent", { background: false }),
    result("fg", "DriveAgent"),
    call("s", "Bash", { run_in_background: true, command: secret }),
    result("s", "Bash"),
    done,
  ]);
  const next = f.turn(marker + "-next");
  const host = f.host();
  for (const workKind of ["cc", "shell"] as const)
    host.append({
      type: "background_agent_completed",
      workKind,
      status: workKind === "cc" ? "cancelled" : "completed",
      agentId: marker + workKind,
      originClientMessageId: client,
      description: secret,
      error: secret,
      command: secret,
      enqueuedAt: number,
      changedFiles: [secret],
      ccSessionId: marker,
    });
  next.writer.appendBatch([delta, done]);
  const { sample } = capture(root, out);
  for (const scene of [
    "question",
    "drive-background",
    "drive-foreground",
    "drive-worktree",
    "cc-receipt",
    "cc-cancelled",
    "shell-launch",
    "shell-receipt",
  ] as const)
    expect(!!sample(scene)).toBe(true);
  for (const scene of [
    "cc-origin-later",
    "shell-origin-later",
    "cc-after-turn",
    "shell-after-turn",
  ] as const) {
    const candidate = sample(scene);
    expect(candidate.gaps).toContain("no-work-link");
    const receipt = candidate.events.find((e) => e.type === "background_agent_completed")!;
    expect(receipt.originClientMessageId).toBe(candidate.events[0].clientMessageId);
    expect(receipt.runId).toBeUndefined();
    expect(candidate.events.some((e) => e.type === "background_work_started")).toBe(false);
  }
});

test("rejects missing, stalled, changed, expired or damaged pages and unfinished fragments", () => {
  const { root } = sandbox();
  const { writer } = synthetic(root).turn();
  writer.append({ type: "text_delta", text: secret.repeat(8000) });
  writer.append(done);
  const page = readOutputJournal(root, marker);
  const frames = page.frames;
  expect(!!frames[2].fragment).toBe(true);
  const split = frames[2].cursor;
  const head = { ...page, frames: frames.slice(0, 3), complete: false, next: split };
  const tail = { ...page, from: split, frames: frames.slice(3) };
  for (const patch of [
    { status: "incomplete", reason: "retention_expired" },
    { status: "cursor_invalid" },
    { historicalGap: true },
    { coverageIdentity: "changed" },
    { through: "changed" },
    { from: "changed" },
    { next: undefined },
    { complete: false },
    { frames: [] },
    { frames: frames.slice(4) },
    { frames: [{ ...frames[3], runId: "other" }, ...frames.slice(4)] },
    {
      frames: [{ ...frames[3], fragment: { ...frames[3].fragment, index: 0 } }, ...frames.slice(4)],
    },
    {
      frames: [
        { ...frames[3], fragment: { ...frames[3].fragment, data: "!" } },
        ...frames.slice(4),
      ],
    },
  ]) {
    let calls = 0;
    expect(() =>
      readCommitted(
        root,
        marker,
        () => {},
        () => {
          if (++calls > 2) throw new Error("stalled");
          return calls === 1 ? head : ({ ...tail, ...patch } as OutputJournalPage);
        },
      ),
    ).toThrow();
    expect(calls).toBe(2);
  }
  expect(() =>
    readCommitted(
      root,
      marker,
      () => {},
      () => ({ ...head, through: split, complete: true }),
    ),
  ).toThrow();
});

test("never writes through aliases, overwrites, scans hidden sessions or repairs damaged logs", () => {
  const { root, out, dir } = sandbox();
  const other = sandbox();
  const remote = synthetic(other.root, "codex");
  remote.turn().writer.appendBatch([delta, done]);
  symlinkSync(remote.path, join(root, marker));
  const bad = synthetic(root, "claude-code", "broken");
  bad.turn().writer.appendBatch([delta, done]);
  writeFileSync(join(bad.path, "output-journal-head.json"), marker);
  const state = synthetic(root, "codex", "linked-state");
  state.turn().writer.appendBatch([delta, done]);
  const file = join(state.path, "state.json");
  renameSync(file, join(dir, "offsite"));
  symlinkSync(join(dir, "offsite"), file);
  const linked = synthetic(root, "codex", "linked-journal");
  linked.turn().writer.appendBatch([delta, done]);
  const anchor = join(linked.path, "output-journal.jsonl");
  renameSync(anchor, join(dir, "anchor"));
  symlinkSync(join(dir, "anchor"), anchor);
  const hidden = synthetic(root, "codex", "hidden");
  hidden.turn().writer.appendBatch([delta, done]);
  const path = join(hidden.path, "state.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), kind: marker }));
  synthetic(root, "openai", "good").turn().writer.appendBatch([delta, done]);
  const alias = join(dir, "alias");
  symlinkSync(root, alias);
  const { report, pool, data } = capture(root, out);
  expect(report.skipped).toBeGreaterThanOrEqual(5);
  expect(pool.every((s) => s.runtime === "native")).toBe(true);
  for (const args of [
    [],
    ["--root", root],
    ["--out", out],
    ["--root", alias, "--out", other.out],
    ...[out, join(root, "bad"), join(alias, "bad"), resolve(marker)].map((p) => [
      "--out",
      p,
      "--root",
      root,
    ]),
  ])
    command("capture.ts", args, false);
  expect(existsSync(join(root, "bad"))).toBe(false);
  expect(existsSync(other.out)).toBe(false);
  expect(readFileSync(join(out, "pool.json"), "utf8") === data).toBe(true);
  expect(readFileSync(join(bad.path, "output-journal-head.json"), "utf8") === marker).toBe(true);
});

test("public validator rejects nested keys, arbitrary literals, numbers, unknown ids and provenance", () => {
  const { root, out, dir } = sandbox();
  const { writer } = synthetic(root).turn();
  writer.appendBatch([call("a", "Read"), result("a", "Read"), delta, done]);
  const { data } = capture(root, out);
  for (const mutate of [
    (s) => (s.source = "supplemental"),
    (s) => s.scenes.push(marker),
    (s) => (s.events[0].runId = "id999"),
    (s) => (s.events[1].promptTokens = number),
    (s) => (s.events[2].toolCall.args[marker] = [secret]),
    (s) => (s.events[2].toolCall.toolName = marker),
    (s) => (s.events[3].result.withheld = true),
    (s) => (s.events[3].result.result = secret),
    (s) => (s.events[4].text = "x" + marker),
    (s) => (s.events[5].reason = marker),
    (s) => (s.events[0].usage = { totalTokens: 0 }),
    (s) => (s.events[2].toolCall.args.command = secret),
    (s) =>
      (s.events[3].result.question = {
        status: "answered",
        answer: "Answer",
        metadata: { [marker]: number },
      }),
    (s) => (s.events[4].itemSource = { channel: "native", itemId: marker }),
    (s) => (s.events[0].asyncAnswer = { requestId: "id1", answer: secret }),
  ] as Array<(s: any) => unknown>) {
    const pool = JSON.parse(data);
    mutate(pool[0]);
    expect(() => validatePool(pool)).toThrow();
    const rejected = join(dir, "rejected");
    expect(() => publish(["--root", root, "--out", rejected], pool)).toThrow("invalid pool");
    expect(existsSync(rejected)).toBe(false);
    const file = join(dir, "unsafe");
    writeFileSync(file, JSON.stringify(pool) + "\n");
    command("validate.ts", [file], false);
  }
  for (const text of [
    data.replace('"source":', '"source":"' + marker + '","source":'),
    data + marker,
    data + " ",
  ]) {
    const file = join(dir, "unsafe");
    writeFileSync(file, text);
    command("validate.ts", [file], false);
  }
});

test("long turns retain request, parallel calls, arguments, results and final reply under clipping", () => {
  const { root, out } = sandbox();
  const f = synthetic(root);
  const { writer } = f.turn();
  const noisy: StreamEvent[] = [];
  for (let i = 0; i < 75; i++) {
    const id = marker + i;
    noisy.push(request(id + "m"), call(id, "Read"), result(id, "Read"));
  }
  for (let i = 0; i < noisy.length; i += 50) writer.appendBatch(noisy.slice(i, i + 50));
  writer.appendBatch([
    request("witness"),
    call("first", "DriveAgent"),
    call("second", "AskUserQuestion"),
    {
      type: "tool_use_args_delta",
      toolCallId: "first",
      args: { isolation: "worktree", background: false, cli: "claude" },
    },
    result("second", "AskUserQuestion"),
    result("first", "DriveAgent"),
    request("final"),
    ...Array<StreamEvent>(12).fill(delta),
    {
      type: "assistant_message",
      messageId: "final",
      message: { role: "assistant", content: secret },
    },
    done,
  ]);
  const { sample } = capture(root, out);
  const clipped = sample("parallel");
  expect(clipped.gaps).toContain("trimmed");
  expect(clipped.events.length).toBeLessThanOrEqual(128);
  const starts = clipped.events.filter((e) => e.type === "tool_use_start");
  const ends = clipped.events.filter((e) => e.type === "tool_result");
  expect(starts.map((e) => e.toolCall.toolName)).toEqual(["DriveAgent", "AskUserQuestion"]);
  expect(ends.map((e) => e.result.id)).toEqual(starts.map((e) => e.toolCall.id).reverse());
  const update = clipped.events.find((e) => e.type === "tool_use_args_delta")!;
  expect(update.toolCallId).toBe(starts[0].toolCall.id);
  expect(update.args).toEqual({ cli: "claude", isolation: "worktree", background: false });
  const full = clipped.events.find((e) => e.type === "assistant_message")!;
  expect(full.message.content).toBe(
    clipped.events
      .filter((e) => e.type === "text_delta")
      .map((e) => e.text)
      .join(""),
  );
  expect(project(clipped)[0].status).toBe("completed");
});

test("frame authority, item boundaries, aliases and unknown fields cannot invent scenarios", () => {
  const { root, out } = sandbox();
  const f = synthetic(root, "claude-code");
  const { writer, runId } = f.turn();
  const source = { channel: "externalRuntime" as const, itemId: marker };
  const bait = "DriveAgent AskUserQuestionAsync jobId=" + marker;
  writer.appendBatch([
    {
      type: "text_delta",
      text: bait,
      runId: marker,
      itemSource: { ...source, blockIndex: number },
    },
    { type: "text_delta", text: secret, itemSource: { ...source, blockIndex: number + 1 } },
    {
      type: "assistant_message",
      messageId: marker,
      message: {
        role: "assistant",
        content: [
          { type: "text", text: secret },
          { type: "text", text: secret },
        ],
      },
    },
    call("m", "mcp__" + marker + "__DriveAgent", { jobId: marker, background: true }),
    {
      type: "tool_result",
      result: { id: "m", toolName: "mcp__" + marker + "__DriveAgent", result: bait },
    },
    { type: "tombstone", messageId: "other" },
    { type: "usage_update", promptTokens: number },
    { type: "session_user_message", injected: true, text: bait },
    { type: "context_compact", strategy: "micro", before: number, after: number },
  ]);
  for (let i = 0; i < 2; i++) {
    const paths = Array.from({ length: 4 }, (_, j) => secret + i + j);
    writer.append({
      type: "turn_diff",
      turnId: runId,
      cwd: secret,
      toolCallIds: ["m"],
      complete: true,
      omissions: [],
      trackedPaths: paths,
      files: paths.map((path) => ({
        path,
        status: "added",
        diff: secret,
        added: number,
        removed: number,
      })),
    });
  }
  f.host().append({
    type: "background_agent_completed",
    workKind: "cc",
    agentId: marker,
    description: bait,
    status: "completed",
    originClientMessageId: "not-an-input",
    enqueuedAt: number,
  });
  writer.append(done);
  const { sample, pool } = capture(root, out);
  const cli = sample("claude-code");
  const chunks = cli.events.filter((e) => e.type === "text_delta");
  expect(chunks.every((e) => e.runId === cli.events[0].runId)).toBe(true);
  expect(chunks[0].itemSource?.itemId).not.toBe(chunks[1].itemSource?.itemId);
  for (const gap of [
    "frame-run-conflict",
    "text-unverified",
    "block-alias",
    "origin-missing",
    "filtered",
  ] as const)
    expect(cli.gaps).toContain(gap);
  const labels = pool.flatMap((s) => s.scenes);
  for (const scene of [
    "stream",
    "drive",
    "async-call",
    "async-asked",
    "cc-after-turn",
    "retry",
    "parallel",
  ] as const)
    expect(labels).not.toContain(scene);
  const files = cli.events.filter((e) => e.type === "turn_diff").flatMap((e) => e.files);
  expect(new Set(files.map((f) => f.path)).size).toBe(8);
  expect(cli.events.filter((e) => e.type === "session_user_message")).toHaveLength(1);
  expect(cli.events.find((e) => e.type === "tool_use_start")!.toolCall.toolName).toBe("OtherTool");
});

test("no salvage from a damaged session, including already finished turns", () => {
  const { root, out } = sandbox();
  const f = synthetic(root);
  f.turn().writer.appendBatch([delta, done]);
  const second = f.turn(marker + "-next");
  second.writer.append({ type: "text_delta", text: secret.repeat(50000) });
  second.writer.append(done);
  const file = join(f.path, "output-journal.jsonl");
  const bytes = readFileSync(file);
  writeFileSync(file, bytes.subarray(0, bytes.length - 10));
  const original = before(root);
  const report = JSON.parse(command("capture.ts", ["--root", root, "--out", out], false));
  expect(report.skipped).toBe(1);
  expect(report.samples).toBe(0);
  expect(existsSync(out)).toBe(false);
  expect(before(root)).toEqual(original);
});
