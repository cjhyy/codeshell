import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type StreamEvent } from "@cjhyy/code-shell-core";
import { outputUserMessage, SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { sqliteDriver, type StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import { sessionV3Methods } from "@cjhyy/code-shell-core/session-v2";
import { readSessionHistoryRange, type HistoryRange } from "./session-history-detail.js";
import { SessionHistoryIndex } from "./session-history-index.js";
import { SESSION_HISTORY_FILE } from "./session-history-store.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const prefix = "x".repeat(65536);
const first = prefix + "甲😀";
const second = prefix + "乙😀";
const runId = "run";
const sessionId = "detail";

function fixture(batchEvents = 1) {
  const dir = fs.mkdtempSync(join(tmpdir(), "history-detail-"));
  const root = join(dir, "sessions");
  fs.mkdirSync(root);
  const manager = new SessionManager(root);
  const created = manager.create(root, "model", "fixture", sessionId);
  let owner: string | undefined;
  let writer: SessionOutputJournal;
  let index: SessionHistoryIndex;
  let db: StorageDatabase;
  function open() {
    index = new SessionHistoryIndex(dir, root, {
      batchEvents,
      driver: () => (file) => (db = sqliteDriver()!(file)),
    });
  }
  open();
  cleanups.push(() => {
    index.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  function append(event: Record<string, unknown>, run = runId) {
    if (owner !== run) {
      manager.startSessionRun(created.state, run);
      owner = run;
      writer = new SessionOutputJournal(root, sessionId, run);
    }
    writer.append({ runId: run, ...event } as StreamEvent);
  }
  append({ type: "session_started", sessionId, promptTokens: 0 });
  return {
    root,
    append,
    get db() {
      return db;
    },
    get index() {
      return index;
    },
    reopen(rebuild = false) {
      index.close();
      if (rebuild) fs.unlinkSync(join(dir, SESSION_HISTORY_FILE));
      open();
    },
    project() {
      const projected = index.project(sessionId);
      if (projected.status !== "ok") throw new Error(projected.reason);
      return projected;
    },
    row(id: string, turn = runId) {
      const row = db.get<{ json: string; detailFrom: string; detailThrough: string }>(
        "SELECT json, detailFrom, detailThrough FROM items WHERE sessionId=? AND turnId=? AND itemId=?",
        [sessionId, turn, id],
      )!;
      return {
        item: JSON.parse(row.json),
        from: JSON.parse(row.detailFrom),
        through: JSON.parse(row.detailThrough),
      };
    },
  };
}

function collisions() {
  const f = fixture();
  f.append({
    type: "assistant_message",
    itemSource: { channel: "fileTracker", itemId: "m" },
    message: {
      role: "assistant",
      content: [first, second].map((text) => ({ type: "text", text })),
    },
  });
  for (const id of ["A", "B"])
    f.append({ type: "tool_use_start", toolCall: { id, toolName: "Demo", args: {} } });
  for (const id of ["B", "A"])
    f.append({
      type: "tool_result",
      result: { id, toolName: "Demo", result: id === "A" ? first : second },
    });
  expect(f.project()).toMatchObject({ events: 6, watermark: 10 });
  return f;
}

test("identical previews and physical boundaries still locate different original blocks", () => {
  const f = collisions();
  const blocks = [f.row("m:block:0"), f.row("m:block:1")];
  for (const { item, from, through } of blocks) {
    expect(item.text).toEqual({
      text: prefix,
      truncated: true,
      totalLength: 65543,
      utf16Length: 65539,
    });
    expect([from.sequence, through.sequence]).toEqual([1, 4]);
  }
  expect(blocks.map(({ from }) => from.sources)).toEqual([
    { text: { at: 4, block: 0 } },
    { text: { at: 4, block: 1 } },
  ]);
});

test("out-of-order tool results keep distinct field locations within overlapping ranges", () => {
  const f = collisions();
  const a = f.row("A"),
    b = f.row("B");
  expect(a.item.result).toEqual(b.item.result);
  expect(a.item.result.totalLength).toBe(65543);
  expect([a.from.sequence, a.through.sequence, b.from.sequence, b.through.sequence]).toEqual([
    4, 10, 5, 8,
  ]);
  expect([a.from.sources, b.from.sources]).toEqual([{ result: { at: 10 } }, { result: { at: 8 } }]);
});

type Fixture = ReturnType<typeof fixture>;
const request = (
  field: HistoryRange["field"],
  offset = 65536,
  length = 7,
  path?: string,
): HistoryRange => ({ field, offset, length, ...(path !== undefined ? { path } : {}) });
const ok = (field: HistoryRange["field"], text: string, offset = 65536, totalLength = 65543) => ({
  status: "ok" as const,
  field,
  text,
  offset,
  totalLength,
  end: offset + Buffer.byteLength(text) === totalLength,
});

function reader(f: Fixture, projection = f.project()) {
  return (id: string, range: HistoryRange, budget?: number, turn = runId) => {
    const result = readSessionHistoryRange(f.db, f.root, projection, turn, id, range, budget);
    if (!("reason" in result)) {
      const value = { data: [], missing: [], range: result };
      expect(sessionV3Methods["session-v2/items/read"].result.parse(value)).toEqual(value);
      if (budget !== undefined)
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(budget);
    }
    return result;
  };
}

function checkAndRebuild(f: Fixture, check: (read: ReturnType<typeof reader>) => void) {
  check(reader(f));
  f.reopen(true);
  const p = f.project();
  expect(p.rebuilt).toBe(true);
  check(reader(f, p));
}

test("read only the selected block or tool after the identical 64 KiB prefix", () => {
  const f = collisions();
  checkAndRebuild(f, (read) => {
    for (const [field, ids] of [
      ["text", ["m:block:0", "m:block:1"]],
      ["result", ["A", "B"]],
    ] as const) {
      for (const [i, id] of ids.entries()) {
        expect(read(id, request(field))).toEqual(ok(field, i === 0 ? "甲😀" : "乙😀"));
        expect(read(id, request(field, 65536, 6))).toEqual(ok(field, i === 0 ? "甲" : "乙"));
        expect(read(id, request(field, 65539, 4))).toEqual(ok(field, "😀", 65539));
        expect(read(id, request(field, 65543, 1))).toEqual(ok(field, "", 65543));
        for (const [at, size] of [
          [65537, 7],
          [65540, 7],
          [65544, 7],
          [65536, 2],
          [65539, 3],
          [0, 0],
          [0, 262145],
          [-1, 7],
          [0.5, 1],
        ]) {
          expect(read(id, request(field, at, size)).status).toBe("invalidParams");
        }
        const row = JSON.stringify(f.row(id));
        expect(row).not.toContain("甲");
        expect(row).not.toContain("乙");
      }
    }
    expect(read("A", request("result"), undefined, "else")).toEqual({ status: "missing" });
    expect(read("m:block:0", request("args"))).toEqual({ status: "missing" });
    expect(read("absent", request("result"))).toEqual({ status: "missing" });
  });
});

test("command and args follow cumulative snapshots, including clear, independently of result/error", () => {
  const f = fixture();
  const args = { command: first, nested: ['quoted"🎯', null, 1] };
  f.append({
    type: "tool_use_start",
    toolCall: {
      id: "command",
      toolName: "Command",
      presentation: "commandExecution",
      args: { command: second },
    },
  });
  f.project();
  f.reopen();
  f.append({ type: "tool_use_args_delta", toolCallId: "command", args: { mode: "new" } });
  const read = reader(f);
  expect(read("command", request("command"))).toEqual({ status: "missing" });
  expect(read("command", request("args", 0, 50))).toEqual(ok("args", '{"mode":"new"}', 0, 14));
  expect(f.row("command").from.sources).toBeUndefined();
  f.append({ type: "tool_use_args_delta", toolCallId: "command", args });
  f.append({
    type: "tool_result",
    result: {
      id: "command",
      toolName: "Command",
      result: "model",
      displayResult: second,
      error: first,
    },
  });
  f.append({ type: "tool_use_args_delta", toolCallId: "command", args: { command: second } });
  f.append({ type: "approval_requested", requestId: "approval", toolName: "Demo", action: second });
  checkAndRebuild(f, (read) => {
    expect(read("command", request("command"))).toEqual(ok("command", "甲😀"));
    const serialized = JSON.stringify(args);
    expect(read("command", request("args", 65536, 500))).toEqual(
      ok("args", serialized.slice(65536), 65536, Buffer.byteLength(serialized)),
    );
    expect(read("command", request("result"))).toEqual(ok("result", "乙😀"));
    expect(read("command", request("error"))).toEqual(ok("error", "甲😀"));
    expect(read("approval", request("action"))).toEqual(ok("action", "乙😀"));
  });
});

test("UTF-8 range cost includes escaped controls, quotes, backslashes, metadata and the last end flag", () => {
  const f = fixture();
  const head = '\0\n\r\t\b\f\u001f"\\中한日😀';
  const text = head + "\0".repeat(262144);
  f.append({ type: "error", error: text });
  const read = reader(f);
  const id = "run:notice:0";
  const range = request("text", 0, 262144);
  const total = Buffer.byteLength(text);
  const full = ok("text", head, 0, total);
  const size = Buffer.byteLength(JSON.stringify(full));
  expect(read(id, range, size)).toEqual(full);
  expect(read(id, range, size - 1)).toEqual(ok("text", head.slice(0, -2), 0, total));
  expect(read(id, range, 1).status).toBe("tooLarge");
  expect(read(id, request("text", total, 1), 1).status).toBe("tooLarge");
  expect(read("missing", range, 1).status).toBe("tooLarge");
  const packet = read(id, range, 1024 * 1024);
  if (packet.status !== "ok") throw new Error(packet.status);
  expect(packet.end).toBe(false);
  const next = Buffer.byteLength(packet.text);
  expect(next).toBeGreaterThan(160000);
  expect(next).toBeLessThan(262144);
  expect(Buffer.byteLength(JSON.stringify(packet))).toBeGreaterThan(1024 * 1024 - 6);
  const rest = read(id, request("text", next, 262144));
  if (rest.status !== "ok") throw new Error(rest.status);
  expect(rest.end).toBe(true);
  expect(packet.text + rest.text).toBe(text);
  const exact = Buffer.byteLength(JSON.stringify(rest));
  expect(read(id, request("text", next, 262144), exact)).toEqual(rest);
  expect(read(id, request("text", next, 262144), exact - 1)).toEqual(
    ok("text", rest.text.slice(1), next, total),
  );
});

test("takeover offsets cut only the repeated UTF-16 part, including surrogate halves across events", () => {
  const f = fixture();
  const delta = (text: string, channel = "fileTracker", itemId = "m:raw:block:3") =>
    f.append({ type: "text_delta", text, itemSource: { itemId, channel } });
  delta(prefix.slice(0, -3) + "\ud83d");
  f.project();
  f.reopen();
  delta("\ude00甲\ud83d");
  f.append({ type: "text_delta", agentId: "child", text: second });
  delta("X".repeat(60000), "roomAgent"); // entirely old
  f.project();
  f.reopen();
  delta("Y".repeat(5536) + "😀", "roomAgent"); // the replayed high unit is already held
  delta("尾", "roomAgent");
  const tail = "😀甲😀尾";
  const total = 65533 + Buffer.byteLength(tail);
  checkAndRebuild(f, (read) => {
    expect(read("m:raw:block:3", request("text", 65533, 50))).toEqual(
      ok("text", tail, 65533, total),
    );
    expect(read("m:raw:block:3", request("text", 65536, 1)).status).toBe("invalidParams");
    expect(read("child:agentMessage:0", request("text"))).toEqual(ok("text", "乙😀"));
    const source = f.row("m:raw:block:3").from.sources.text;
    expect(source.prefix).toBe(65533);
    expect(source.runs).toHaveLength(2);
    expect(source.runs[1][2]).toBe(5537);
  });
});

test("a small prefix can overflow after reopen, then be fully replaced by a later display", () => {
  const f = fixture();
  f.append({ type: "text_delta", text: "初" });
  f.project();
  expect(f.row("run:agentMessage:0").from.sources).toBeUndefined();
  f.reopen();
  f.append({ type: "text_delta", text: second });
  expect(reader(f)("run:agentMessage:0", request("text", 65539))).toEqual(
    ok("text", "乙😀", 65539, 65546),
  );
  f.append({
    type: "assistant_message",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: second },
        { type: "tool_use", id: "t" },
        { type: "text", text: prefix },
        { type: "text", text: "甲😀" },
      ],
    },
  });
  expect(reader(f)("run:agentMessage:0", request("text"))).toEqual(ok("text", "甲😀"));
  f.append({ type: "turn_complete", reason: "completed", text: second });
  checkAndRebuild(f, (read) => {
    expect(read("run:agentMessage:0", request("text"))).toEqual(ok("text", "乙😀"));
    const row = f.row("run:agentMessage:0");
    expect(row.from.sources).toEqual({ text: { at: row.through.sequence } });
  });
});

test("two sub-agents with the same tool id finish in a later parent turn", () => {
  const f = fixture(4);
  for (const agentId of ["a", "a:b"]) {
    f.append({ type: "agent_start", agentId, description: "demo" });
    f.append({
      type: "tool_use_start",
      agentId,
      toolCall: { id: "x", toolName: "Demo", args: {} },
    });
    f.append({ type: "agent_backgrounded", agentId, description: "demo" });
  }
  f.append({ type: "turn_complete", reason: "completed" });
  f.project();
  f.reopen();
  f.append({ type: "session_started", sessionId, promptTokens: 0 }, "next");
  f.append(
    { type: "tool_result", result: { id: "a:x", toolName: "Demo", result: second } },
    "next",
  );
  for (const agentId of ["a:b", "a"]) {
    f.append(
      {
        type: "tool_result",
        agentId,
        result: { id: "x", toolName: "Demo", result: agentId === "a" ? first : second },
      },
      "next",
    );
    f.append(
      { type: "agent_end", agentId, description: "demo", text: first, error: second },
      "next",
    );
  }
  checkAndRebuild(f, (read) => {
    expect(read("a:x", request("result"))).toEqual(ok("result", "甲😀"));
    expect(read("a:b:x", request("result"))).toEqual(ok("result", "乙😀"));
    expect(read("a:x", request("result"), undefined, "next")).toEqual(ok("result", "乙😀"));
    expect(read("a:b:x", request("result"), undefined, "next")).toEqual({ status: "missing" });
    expect(read("a:b", request("result"))).toEqual(ok("result", "甲😀"));
    expect(read("a:b", request("error"))).toEqual(ok("error", "乙😀"));
  });
});

test("tombstones drop failed reasoning and tool sources before reusing the exact same ids", () => {
  const f = fixture();
  function attempt(messageId: string, value: string) {
    f.append({ type: "stream_request_start", messageId, turnNumber: 1 });
    f.append({
      type: "tool_use_start",
      toolCall: { id: "same", toolName: "Demo", args: { value } },
    });
    f.append({
      type: "thinking_delta",
      text: value,
      itemSource: { channel: "roomAgent", itemId: "thought" },
    });
  }
  attempt("failed", first);
  const before = f.project();
  expect(reader(f, before)("thought", request("text"))).toEqual(ok("text", "甲😀"));
  f.append({ type: "tombstone", messageId: "failed" });
  f.append({ type: "tombstone", messageId: "same" });
  const revoked = reader(f);
  expect(revoked("same", request("args"))).toEqual({ status: "missing" });
  expect(revoked("thought", request("text"))).toEqual({ status: "missing" });
  f.reopen();
  attempt("retry", second);
  checkAndRebuild(f, (read) => {
    expect(read("same", request("args", 65546, 20))).toEqual(ok("args", '乙😀"}', 65546, 65555));
    expect(read("thought", request("text"))).toEqual(ok("text", "乙😀"));
    expect(f.row("same").from.sequence).toBeGreaterThan(before.watermark);
  });
});

test("a receipt arriving before registration moves command, error and result but preserves args", () => {
  const f = fixture();
  f.append({
    type: "background_agent_completed",
    workKind: "shell",
    agentId: "work",
    description: "demo",
    status: "failed",
    enqueuedAt: 20,
    finalText: first,
    error: second,
    command: first,
  });
  f.append({
    type: "tool_use_start",
    toolCall: {
      id: "owner",
      toolName: "Demo",
      presentation: "commandExecution",
      args: { command: second },
    },
  });
  f.append({
    type: "tool_result",
    result: { id: "owner", toolName: "Demo", result: second, error: first },
  });
  const launch = reader(f);
  expect(launch("owner", request("result"))).toEqual(ok("result", "乙😀"));
  const receipt = f.row("work");
  f.reopen();
  f.append({
    type: "background_work_started",
    workKind: "shell",
    workId: "work",
    toolCallId: "owner",
    background: true,
    description: "demo",
  });
  checkAndRebuild(f, (read) => {
    expect(read("work", request("result"))).toEqual({ status: "missing" });
    expect(read("owner", request("result"))).toEqual(ok("result", "甲😀"));
    expect(read("owner", request("error"))).toEqual(ok("error", "乙😀"));
    expect(read("owner", request("command"))).toEqual(ok("command", "甲😀"));
    expect(read("owner", request("args", 65548, 9))).toEqual(ok("args", '乙😀"}', 65548, 65557));
    expect(f.row("owner").from.sequence).toBe(receipt.from.sequence);
  });
});

test("turn diff keeps path, file position and deferred bytes across a whole-item rewrite", () => {
  const f = fixture();
  const change = (values: string[]) =>
    f.append({
      type: "turn_diff",
      turnId: runId,
      cwd: "/fixture",
      complete: true,
      omissions: [],
      toolCallIds: [],
      trackedPaths: [],
      files: values.map((diff, i) => ({
        path: "file-" + i,
        status: "modified",
        diff,
        added: 1,
        removed: 0,
      })),
    });
  const id = "run:fileChange:turn";
  change([second]);
  f.project();
  const original = f.row(id);
  change([first, second, first, second, first, "小"]);
  checkAndRebuild(f, (read) => {
    const row = f.row(id);
    expect(row.item.ordinal).toBe(original.item.ordinal);
    expect(row.from.sequence).toBe(original.through.sequence);
    expect(
      row.item.files.map((file: { diffDeferred?: true }) => file.diffDeferred === true),
    ).toEqual([false, false, false, false, true, true]);
    for (let i = 0; i < 5; i++)
      expect(read(id, request("diff", 65536, 7, "file-" + i))).toEqual(
        ok("diff", i % 2 ? "乙😀" : "甲😀"),
      );
    expect(read(id, request("diff", 0, 3, "file-5"))).toEqual(ok("diff", "小", 0, 3));
    expect(read(id, request("diff", 0, 3, "file"))).toEqual({ status: "missing" });
    expect(read(id, request("diff")).status).toBe("invalidParams");
    expect(read(id, request("text", 0, 3, "file-0")).status).toBe("invalidParams");
  });
});

test("images only expose historyAttachments.text, and withheld results never expose their bodies", () => {
  const f = fixture();
  const file = {
    attachmentId: "att_bbbbbbbbbbbbbbbb_11111111-1111-1111-1111-111111111111",
    leaf: "bbbbbbbbbbbbbbbb-demo.png",
    name: "demo.png",
    size: 3,
    mime: "image/png",
    sha256: "b".repeat(64),
  };
  const secret = "MODEL-ONLY /fixture/" + file.leaf;
  const visible = "图".repeat(22000) + "乙😀";
  for (const [clientMessageId, text] of [
    ["image", visible],
    ["empty", ""],
  ]) {
    f.append(
      outputUserMessage(
        {
          clientMessageId,
          historyAttachments: { text, files: [file] },
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: "YWJj" } },
            { type: "text", text: secret },
          ],
        },
        sessionId,
        "/fixture",
      ),
    );
  }
  for (const id of ["sensitive", "withheld"])
    f.append({
      type: "tool_result",
      result: {
        id,
        toolName: "Demo",
        [id]: true,
        result: secret,
        error: secret,
        displayResult: second,
      },
    });
  f.append({
    type: "tool_result",
    result: { id: "hidden", toolName: "Demo", uiVisibility: "hidden", result: secret },
  });
  checkAndRebuild(f, (read) => {
    expect(f.index.attachmentRefs(sessionId, runId, "image")).toEqual([file]);
    expect(read("image", request("text", 66000))).toEqual(ok("text", "乙😀", 66000, 66007));
    expect(read("empty", request("text", 0, 4))).toEqual(ok("text", "", 0, 0));
    for (const id of ["sensitive", "withheld"]) {
      expect(f.row(id).item.withheld).toBe(true);
      expect(read(id, request("result"))).toEqual({ status: "withheld" });
      expect(read(id, request("error", 0))).toEqual({ status: "withheld" });
    }
    expect(read("hidden", request("result"))).toEqual({ status: "missing" });
    const rows = JSON.stringify(f.db.all("SELECT json, detailFrom, detailThrough FROM items"));
    for (const marker of [file.leaf, file.sha256, secret, "YWJj", "乙😀"])
      expect(rows).not.toContain(marker);
  });
});

test("consecutive deltas occupy a single run across batches and reopen", () => {
  const f = fixture(128);
  const id = "run:agentMessage:0";
  f.append({ type: "text_delta", text: first });
  const measure = () => {
    const row = f.row(id);
    const { sources, sourceHash, ...position } = row.from;
    expect(sources).toEqual({ text: { prefix: 0, runs: [[1, row.through.sequence, 0]] } });
    expect(sourceHash).toHaveLength(22);
    const extra =
      Buffer.byteLength(JSON.stringify(row.from)) - Buffer.byteLength(JSON.stringify(position));
    return { selectors: Buffer.byteLength(JSON.stringify(sources)), extra };
  };
  f.project();
  expect(measure()).toEqual({ selectors: 38, extra: 87 });
  for (let n = 1; n <= 3072; n++) {
    f.append({ type: "text_delta", text: "日😀" });
    if (n === 1024) {
      f.project();
      expect(measure()).toEqual({ selectors: 41, extra: 90 });
      f.reopen();
    }
  }
  const p = f.project();
  expect(p.events).toBe(2048);
  expect(p.batches).toBe(16);
  expect(measure()).toEqual({ selectors: 41, extra: 90 });
  const total = 65543 + 3072 * 7;
  expect(reader(f, p)(id, request("text", total - 7))).toEqual(
    ok("text", "日😀", total - 7, total),
  );
});

test("retiring a prefix preserves late fields and small values, before and after rebuilding", () => {
  const f = fixture(4);
  const start = (id: string, command: string) =>
    f.append({
      type: "tool_use_start",
      toolCall: { id, toolName: "Demo", presentation: "commandExecution", args: { command } },
    });
  f.append({ type: "session_user_message", text: "small", clientMessageId: "small" });
  f.append({
    type: "background_agent_completed",
    workKind: "shell",
    agentId: "old-work",
    description: "demo",
    status: "completed",
    enqueuedAt: 1,
    finalText: first,
  });
  start("late", first);
  f.append({ type: "text_delta", text: first });
  const original = f.project();
  const bulk = { type: "session_title", title: "x".repeat(11_000_000) };
  let current = original;
  for (let n = 0; n < 24 && current.floor.sequence < original.watermark; n++) {
    f.append(bulk);
    current = f.project();
  }
  expect(current.floor.sequence).toBeGreaterThanOrEqual(original.watermark);
  expect(current.incarnation).toBe(original.incarnation);
  expect(current.rebuilt).toBe(false);
  f.append({ type: "text_delta", text: "late suffix" });
  f.append({ type: "tool_result", result: { id: "late", toolName: "Demo", result: second } });
  start("new-owner", second);
  f.append({
    type: "background_work_started",
    workKind: "shell",
    workId: "old-work",
    toolCallId: "new-owner",
    background: true,
    description: "demo",
  });
  checkAndRebuild(f, (read) => {
    expect(read("late", request("command"))).toEqual({ status: "archived" });
    expect(read("late", request("args"))).toEqual({ status: "archived" });
    expect(read("late", request("result"))).toEqual(ok("result", "乙😀"));
    expect(read("small", request("text", 0, 5))).toEqual(ok("text", "small", 0, 5));
    expect(read("run:agentMessage:0", request("text"))).toEqual({ status: "archived" });
    expect(read("new-owner", request("command"))).toEqual(ok("command", "乙😀"));
    expect(read("new-owner", request("result"))).toEqual({ status: "archived" });
  });
});

test("small fields stay indexed, while the journal proof covers even damage after the requested window", () => {
  const f = fixture();
  f.append({
    type: "tool_use_start",
    toolCall: { id: "t", toolName: "Demo", args: { key: "值" } },
  });
  f.append({ type: "text_delta", text: first });
  f.append({ type: "text_delta", text: "last journal bytes" });
  const p = f.project();
  const read = reader(f, p);
  const journal = join(f.root, sessionId, "output-journal.jsonl");
  const bytes = fs.readFileSync(journal);
  expect(bytes.length).toBe(p.head.offset);
  const at = bytes.indexOf("last journal bytes");
  expect(at).toBeGreaterThan(f.row("run:agentMessage:0").from.offset);
  const changed = Buffer.from(bytes);
  changed[at] ^= 1;
  fs.writeFileSync(journal, changed);
  const failure = read("run:agentMessage:0", request("text", 0, 1));
  expect(failure.status).toBe("damaged");
  expect(failure).not.toHaveProperty("text");
  fs.renameSync(journal, journal + ".away");
  expect(read("t", request("args", 0, 32))).toEqual(ok("args", '{"key":"值"}', 0, 13));
  expect(f.row("t").from.sources).toBeUndefined();
  fs.renameSync(journal + ".away", journal);
  fs.writeFileSync(journal, bytes);
  fs.appendFileSync(journal, '{"event":{"type":"text_delta","text":"not committed"}}\n{"version":');
  expect(f.project()).toMatchObject({ events: 0, head: p.head });
  expect(read("run:agentMessage:0", request("text", 65543, 50))).toEqual(
    ok("text", "last journal bytes", 65543, 65561),
  );
});

test("stale projections, physical cursor damage and a replacement with the same session id fail closed", () => {
  const f = collisions();
  const p = f.project();
  const read = reader(f, p);
  expect(reader(f, { ...p, incarnation: "0".repeat(64) })("A", request("args", 0)).status).toBe(
    "expired",
  );
  const row = f.row("A");
  for (const [column, position] of [
    ["detailFrom", row.from],
    ["detailThrough", row.through],
  ] as const) {
    const update = (next: object) =>
      f.db.run(`UPDATE items SET ${column}=? WHERE itemId='A'`, [JSON.stringify(next)]);
    update({ ...position, hash: "f".repeat(64) });
    expect(read("A", request("result")).status).toBe("damaged");
    update({ ...position, offset: position.offset - 1 });
    expect(read("A", request("result")).status).toBe("damaged");
    update(position);
    expect(read("A", request("result"))).toEqual(ok("result", "甲😀"));
  }
  f.append({ type: "text_delta", text: "fresh" });
  expect(read("A", request("result")).status).toBe("expired");
  const current = f.project();
  expect(read("A", request("args", 0)).status).toBe("expired");
  const replacement = collisions();
  expect(replacement.project().incarnation).not.toBe(current.incarnation);
  expect(
    readSessionHistoryRange(f.db, replacement.root, current, runId, "A", request("result")).status,
  ).toBe("expired");
});

test("non-text blocks and already settled siblings do not renumber a streamed block patch", () => {
  const f = fixture();
  const itemSource = { itemId: "m:looks:block:0", channel: "fileTracker" };
  f.append({ type: "text_delta", text: second, itemSource: { ...itemSource, blockIndex: 2 } });
  f.project();
  f.reopen();
  f.append({
    type: "assistant_message",
    itemSource,
    message: {
      role: "assistant",
      content: [
        { type: "tool_use", id: "t" },
        { type: "text", text: "" },
        { type: "text", text: first },
        { type: "text", text: second },
      ],
    },
  });
  checkAndRebuild(f, (read) => {
    for (const [index, expected] of [
      [2, "甲😀"],
      [3, "乙😀"],
    ] as const) {
      const id = "m:looks:block:0:block:" + index;
      expect(f.row(id).from.sources.text.block).toBe(index);
      expect(read(id, request("text"))).toEqual(ok("text", expected));
    }
  });
});

test("a corrupted selector cannot substitute an equally long neighbour from a valid chain", () => {
  const f = collisions();
  const read = reader(f);
  for (const [id, field, wrong] of [
    ["m:block:0", "text", { at: 4, block: 1 }],
    ["A", "result", { at: 8 }],
  ] as const) {
    const { from } = f.row(id);
    from.sources[field] = wrong;
    f.db.run("UPDATE items SET detailFrom=? WHERE itemId=?", [JSON.stringify(from), id]);
    expect(read(id, request(field)).status).toBe("damaged");
  }
});
