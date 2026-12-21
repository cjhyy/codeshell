import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type StreamEvent } from "@cjhyy/code-shell-core";
import { outputUserMessage, SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { sqliteDriver, type StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import { sessionItemLimits as limits, sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import type { HistoryRange } from "./session-history-detail.js";
import { SessionHistoryIndex } from "./session-history-index.js";
import { SessionHistoryPages } from "./session-history-pages.js";
import { readSessionHistoryItems } from "./session-history-read.js";

const context = { hostId: "host", access: "project" };
const address = { hostId: context.hostId, sessionId: "sample", turnId: "first" };
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

function fixture() {
  const dir = fs.mkdtempSync(join(tmpdir(), "history-read-"));
  const root = join(dir, "sessions");
  fs.mkdirSync(root);
  const manager = new SessionManager(root);
  let db!: StorageDatabase;
  const index = new SessionHistoryIndex(dir, root, {
    driver: () => (file) => (db = sqliteDriver()!(file)),
  });
  cleanup.push(() => {
    index.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  function session(sessionId = address.sessionId) {
    const { state } = manager.create(root, "model", "fixture", sessionId);
    return (runId = address.turnId) => {
      manager.startSessionRun(state, runId);
      const writer = new SessionOutputJournal(root, sessionId, runId);
      const append = (event: Record<string, unknown>) =>
        writer.append({ runId, ...event } as StreamEvent);
      append({ type: "session_started", sessionId, promptTokens: 0 });
      return append;
    };
  }
  const start = session();
  return { root, index, db, session, start, append: start() };
}

const user = (clientMessageId: string, text: string) => ({
  type: "session_user_message",
  clientMessageId,
  text,
});
const done = { type: "turn_complete", reason: "completed" };
const maxBytes = limits.pageBytes - 1024;
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const schema = sessionV3["session-v2/items/read"];
type Fixture = ReturnType<typeof fixture>;

function read(f: Fixture, itemIds: string[], range?: HistoryRange, at = address) {
  return readSessionHistoryItems(f.index, f.root, { ...at, itemIds, range }, context);
}

function ok(f: Fixture, itemIds: string[], range?: HistoryRange, at = address) {
  const response = read(f, itemIds, range, at);
  if (response.status !== "ok") throw new Error(JSON.stringify(response));
  expect(schema.result.safeParse(response.result).success).toBe(true);
  expect(response.bytes).toBe(jsonBytes(response.result));
  expect(response.bytes).toBeLessThanOrEqual(maxBytes);
  return response.result;
}

const textRange = (offset = 0, length: number = limits.readRangeBytes): HistoryRange => ({
  field: "text",
  offset,
  length,
});

for (const key of ["turnId", "itemId"] as const) {
  test(`索引正文只有 ${key} 与行键不符时，批量读取和分页都拒绝返回其他条目的内容`, () => {
    const f = fixture();
    f.append(user("id", "原文"));
    if (key === "turnId") f.append(done);
    const other = key === "turnId" ? f.start("second") : f.append;
    const turnId = key === "turnId" ? "second" : address.turnId;
    const itemId = key === "turnId" ? "id" : "other";
    other(user(itemId, "不能错回的正文"));
    other(done);
    expect(f.index.project(address.sessionId).status).toBe("ok");
    const row = f.db.get<{ json: string }>(
      "SELECT json FROM items WHERE sessionId=? AND turnId=? AND itemId=?",
      [address.sessionId, turnId, itemId],
    )!;
    const item = JSON.parse(row.json);
    expect(sessionV3["session-v2/items/list"].result.safeParse({ data: [item] }).success).toBe(
      true,
    );
    expect(item).toMatchObject({ turnId, itemId, text: { text: "不能错回的正文" } });
    f.db.run("UPDATE items SET json=? WHERE sessionId=? AND turnId=? AND itemId=?", [
      row.json,
      address.sessionId,
      address.turnId,
      "id",
    ]);
    const pages = new SessionHistoryPages(f.index);
    const failure = new Error("Damaged Session history item address");
    expect(() => read(f, ["other", "id"])).toThrow(failure);
    expect(() => read(f, ["id"], textRange())).toThrow(failure);
    expect(() => pages.items(address, context)).toThrow(failure);
  });
}

test("严格校验请求并核对 Host，拒绝时不读索引、不投影", () => {
  const f = fixture();
  const reads = spyOn(f.index, "read");
  const projects = spyOn(f.index, "project");
  const params = { ...address, itemIds: ["id"] };
  const request = (value: unknown) => readSessionHistoryItems(f.index, f.root, value, context);
  for (const invalid of [
    null,
    { ...params, projectId: "other" },
    { ...params, access: "other" },
    { ...params, sessionId: "../other" },
    { ...params, turnId: "" },
    { ...params, itemIds: [] },
    { ...params, itemIds: Array(101).fill("id") },
    { ...params, itemIds: ["id", "id"], range: textRange() },
    { ...params, range: { ...textRange(), path: "file" } },
    { ...params, range: { ...textRange(), field: "diff" } },
    { ...params, range: { ...textRange(), extra: 1 } },
    { ...params, range: textRange(-1) },
    { ...params, range: textRange(0, 262145) },
  ]) {
    expect(request(invalid)).toEqual({ status: "invalid", reason: "params" });
  }
  expect(request({ ...params, hostId: "wrong" })).toEqual({ status: "invalid", reason: "address" });
  expect(reads).toHaveBeenCalledTimes(0);
  expect(projects).toHaveBeenCalledTimes(0);
});

test("同库跨会话与跨轮的同名条目独立，命中、缺项各按输入顺序保留重复次数", () => {
  const f = fixture();
  const id = '一"\\\n😀';
  f.append(user(id, "第一轮"));
  f.append(user("also", "同一轮"));
  f.append(done);
  const next = f.start("next");
  next(user(id, "第二轮"));
  next(user("later", "下一轮独有"));
  f.session("other")()(user(id, "另一个会话"));
  const second = { ...address, turnId: "next" };
  const other = { ...address, sessionId: "other" };
  expect(ok(f, [id], undefined, other).data[0]).toMatchObject({ text: { text: "另一个会话" } });
  expect(ok(f, [id], undefined, second).data[0]).toMatchObject({ text: { text: "第二轮" } });
  const missing = '缺"\\\u0001';
  const result = ok(f, [missing, "also", "later", id, missing, "also"]);
  expect(result.data.map((item) => item.itemId)).toEqual(["also", id, "also"]);
  expect(result.data[1]).toMatchObject({ turnId: "first", text: { text: "第一轮" } });
  expect(result.data[0]).toEqual(result.data[2]);
  expect(result.missing).toEqual([missing, "later", missing]);
  expect(result).not.toHaveProperty("range");
  expect(ok(f, [id], textRange(), { ...address, turnId: "absent" })).toEqual({
    data: [],
    missing: [id],
    range: { status: "missing" },
  });
});

test("一次投影后每个不同的主键只查一次，重复 100 次仍只用本次连接", () => {
  const f = fixture();
  f.append(user("id", "内容"));
  expect(f.index.project(address.sessionId).status).toBe("ok");
  const reads = spyOn(f.index, "read");
  const projects = spyOn(f.index, "project");
  const gets = spyOn(f.db, "get");
  const scans = spyOn(f.db, "all");
  const result = ok(f, Array(100).fill("id"));
  expect(result.data).toHaveLength(100);
  expect(reads).toHaveBeenCalledTimes(1);
  expect(projects).toHaveBeenCalledTimes(1);
  expect(scans).toHaveBeenCalledTimes(0);
  const queries = gets.mock.calls.filter(([sql]) => sql.includes("FROM items"));
  expect(queries).toHaveLength(1);
  expect(queries[0]![1]).toEqual([address.sessionId, address.turnId, "id"]);
  const [sql, args] = queries[0]!;
  const plan = f.db.all<{ detail: string }>("EXPLAIN QUERY PLAN " + sql, args);
  expect(plan).toHaveLength(1);
  expect(plan[0]!.detail).toContain("SEARCH items");
  expect(plan[0]!.detail).toContain("sessionId=? AND turnId=? AND itemId=?");
  expect(ok(f, ["id"], textRange()).range).toMatchObject({ status: "ok", text: "内容" });
  expect(reads).toHaveBeenCalledTimes(2);
  expect(projects).toHaveBeenCalledTimes(2);
  expect(gets.mock.calls.some(([query]) => query.includes("detailThrough"))).toBe(true);
});

test("子项可直接定位，追加和撤销在下一次读取生效", () => {
  const f = fixture();
  f.append({ type: "agent_start", agentId: "child", description: "demo" });
  f.append({ type: "text_delta", agentId: "child", text: "子项" });
  const child = "child:agentMessage:0";
  const attempt = { channel: "roomAgent", itemId: "attempt" };
  f.append({ type: "stream_request_start", messageId: "request", turnNumber: 1 });
  f.append({ type: "thinking_delta", text: "初", itemSource: attempt });
  const before = ok(f, [attempt.itemId, child]);
  expect(before.data[1]).toMatchObject({ parentItemId: "child", text: { text: "子项" } });
  expect(before.data[0]).toMatchObject({ text: { text: "初" } });
  f.append({ type: "thinking_delta", text: "次", itemSource: attempt });
  expect(ok(f, [attempt.itemId], textRange()).range).toMatchObject({ text: "初次" });
  f.append({ type: "tombstone", messageId: "request" });
  expect(ok(f, [attempt.itemId, child, attempt.itemId])).toEqual({
    data: [before.data[1]],
    missing: ["attempt", "attempt"],
  });
  expect(ok(f, ["attempt"], textRange())).toEqual({
    data: [],
    missing: ["attempt"],
    range: { status: "missing" },
  });
});

test("同帧多块预览相同，按块读原文，按 UTF-8 字节续读并拒绝非字符边界", () => {
  const f = fixture();
  const prefix = "x".repeat(65536);
  f.append({
    type: "assistant_message",
    itemSource: { channel: "fileTracker", itemId: "m" },
    message: {
      role: "assistant",
      content: ["甲😀", "乙😀"].map((tail) => ({ type: "text", text: prefix + tail })),
    },
  });
  const ids = ["m:block:1", "m:block:0"];
  expect(ok(f, ids).data.map((item) => item.ordinalInFrame)).toEqual([1, 0]);
  for (const [i, id] of ids.entries()) {
    const first = ok(f, [id], textRange(65536, 6));
    expect(first.data[0]).toMatchObject({ itemId: id, text: { text: prefix, truncated: true } });
    expect(first.missing).toEqual([]);
    expect(first.range).toEqual({
      status: "ok",
      field: "text",
      offset: 65536,
      text: i === 0 ? "乙" : "甲",
      totalLength: 65543,
      end: false,
    });
    expect(ok(f, [id], textRange(65539, 4)).range).toEqual({
      status: "ok",
      field: "text",
      offset: 65539,
      text: "😀",
      totalLength: 65543,
      end: true,
    });
    expect(ok(f, [id], textRange(65543, 1)).range).toMatchObject({ text: "", end: true });
    for (const range of [textRange(65537), textRange(65539, 3), textRange(65544)]) {
      expect(read(f, [id], range)).toEqual({ status: "invalid", reason: "params" });
    }
  }
});

test("缺字段和隐去结果不算缺条目，附件私有引用和模型正文不出现在回包中", () => {
  const f = fixture();
  const file = {
    attachmentId: "att_bbbbbbbbbbbbbbbb_11111111-1111-1111-1111-111111111111",
    leaf: "bbbbbbbbbbbbbbbb-demo.png",
    name: "demo.png",
    size: 3,
    mime: "image/png",
    sha256: "b".repeat(64),
  };
  const hidden = "MODEL-ONLY /fixture/" + file.leaf;
  f.append(
    outputUserMessage(
      {
        clientMessageId: "image",
        historyAttachments: { text: "图片", files: [file] },
        content: [{ type: "text", text: hidden }],
      },
      address.sessionId,
      "/fixture",
    ),
  );
  f.append({
    type: "tool_result",
    result: {
      id: "private",
      toolName: "Demo",
      withheld: true,
      result: hidden,
      error: hidden,
    },
  });
  for (const [id, status] of [
    ["image", "missing"],
    ["private", "withheld"],
  ] as const) {
    const result = ok(f, [id], { ...textRange(), field: "result" });
    expect(result.range).toEqual({ status });
    expect(result.data).toHaveLength(1);
    expect(result.missing).toEqual([]);
    const json = JSON.stringify(result);
    for (const marker of [
      file.sha256,
      file.leaf,
      "MODEL-ONLY",
      "detailFrom",
      "detailThrough",
      "attachmentRefs",
    ])
      expect(json).not.toContain(marker);
  }
  expect(ok(f, ["image"], textRange()).range).toMatchObject({ text: "图片" });
  expect(
    f.db.get<{ attachmentRefs: string }>("SELECT attachmentRefs FROM items WHERE itemId='image'")!
      .attachmentRefs,
  ).toContain(file.leaf);
});

test("重复的大条目、缺项 ID 和标点恰好装满，超出一个字节即拒绝整批", () => {
  const f = fixture();
  const id = "a";
  f.append(user(id, "\0".repeat(58000)));
  const item = ok(f, [id]).data[0]!;
  const data = [item, item, item];
  const absent = '"中\\\n😀';
  const room = maxBytes - jsonBytes({ data, missing: [absent, ""] });
  const padding = "\u0001".repeat(Math.floor(room / 6)) + "a".repeat(room % 6);
  expect(padding.length).toBeLessThan(512);
  const ids = [id, absent, id, id];
  const full = ok(f, [...ids, padding]);
  expect(jsonBytes(full)).toBe(maxBytes);
  expect(full.missing).toEqual([absent, padding]);
  expect(full.data).toEqual(data);
  const split = { status: "tooLarge", turnId: address.turnId } as const;
  expect(read(f, [...ids, padding + "a"])).toEqual(split);
  expect(read(f, [padding + "a", ...ids])).toEqual(split);
  expect(read(f, Array(100).fill(id))).toEqual(split);
});

test("单条没有可安全缩减的字段时，明确指出超限条目", () => {
  const f = fixture();
  const id = "first:goal:0";
  const questions = Array.from({ length: 4 }, (_, i) => ({
    id: String(i),
    question: "选择",
    options: Array.from({ length: 12 }, (_, j) => ({
      label: String(j),
      description: "字".repeat(8192),
    })),
  }));
  f.append({
    type: "goal_progress",
    status: "not_met",
    round: 1,
    openQuestionDetail: { level: "preference", questions },
  });
  expect(read(f, [id])).toEqual({ status: "tooLarge", turnId: address.turnId, itemId: id });
  const row = f.db.get<{ json: string }>("SELECT json FROM items WHERE itemId=?", [id])!;
  expect(Buffer.byteLength(row.json)).toBeGreaterThan(maxBytes);
  expect(schema.result.safeParse({ data: [JSON.parse(row.json)], missing: [] }).success).toBe(true);
});

test("控制字符按转义后的剩余预算取尽整字符，按实际字节推进到结尾", () => {
  const f = fixture();
  const text = '中😀"\\\n\t' + "\0".repeat(limits.readRangeBytes) + "尾";
  f.append(user("esc", text));
  let received = "";
  for (let i = 0; i < 4; i++) {
    const offset = Buffer.byteLength(received);
    const result = ok(f, ["esc"], textRange(offset));
    const part = result.range;
    if (part?.status !== "ok") throw new Error(part?.status);
    expect(part.offset).toBe(offset);
    expect(part.totalLength).toBe(Buffer.byteLength(text));
    expect(part.text.length).toBeGreaterThan(0);
    received += part.text;
    if (part.end) break;
    expect(maxBytes - jsonBytes(result)).toBeLessThan(6);
    expect(Buffer.byteLength(part.text)).toBeLessThan(limits.readRangeBytes);
  }
  expect(received === text).toBe(true);
});

test("超大改动按完整文件缩减，范围头和下一字符仍能放下，可按末尾路径取 diff 且不改库", () => {
  const f = fixture();
  const id = "first:fileChange:turn";
  const paths = Array.from({ length: 512 }, (_, i) => String(i) + "a".repeat(2100));
  const tail = paths.at(-1)!;
  const change = () =>
    f.append({
      type: "turn_diff",
      turnId: address.turnId,
      cwd: "/fixture",
      complete: true,
      omissions: [],
      toolCallIds: [],
      trackedPaths: [],
      files: paths.map((path, i) => ({
        path,
        status: "modified",
        added: i + 1,
        removed: i,
        diff: path === tail ? "\0😀尾" : "甲",
      })),
    });
  change();
  // 调整前两条路径，让无范围的结果几乎没有余量，再用同一条目请求范围。
  const gap = maxBytes - jsonBytes(ok(f, [id]));
  paths[0] += "b".repeat(Math.floor(gap / 2));
  paths[1] += "b".repeat(Math.ceil(gap / 2));
  change();
  expect(f.index.project(address.sessionId).status).toBe("ok");
  const row = () => f.db.get<{ json: string }>("SELECT json FROM items WHERE itemId=?", [id])!.json;
  const original = row();
  expect(JSON.parse(original).files).toHaveLength(512);
  expect(Buffer.byteLength(original)).toBeGreaterThan(maxBytes);
  const writes = spyOn(f.db, "run");
  const gets = spyOn(f.db, "get");
  expect(read(f, Array(100).fill(id))).toEqual({ status: "tooLarge", turnId: address.turnId });
  expect(gets.mock.calls.filter(([sql]) => sql.includes("FROM items"))).toHaveLength(1);
  const plain = ok(f, [id]);
  expect(maxBytes - jsonBytes(plain)).toBeLessThan(10);
  const diff = (path: string, offset = 0) =>
    ok(f, [id], { ...textRange(offset), field: "diff", path });
  const result = diff(tail);
  const item = result.data[0];
  if (item.type !== "fileChange") throw new Error(item.type);
  expect(item.filesTruncated).toBe(true);
  expect(item.files!.length).toBeGreaterThan(0);
  expect(item.files!.length).toBeLessThan(paths.length);
  expect(item.files).toEqual(
    paths.slice(0, item.files!.length).map((path, i) => ({
      path,
      status: "modified",
      added: i + 1,
      removed: i,
      diffDeferred: true,
    })),
  );
  expect(result.range).toMatchObject({ status: "ok", text: "\0😀尾", end: true });
  expect(diff(tail, 1).range).toMatchObject({ status: "ok", text: "😀尾" });
  expect(diff(paths[0]).range).toMatchObject({ text: "甲" });
  const absent = diff(tail + "x");
  expect(absent.range).toEqual({ status: "missing" });
  expect(absent.missing).toEqual([]);
  expect(row() === original).toBe(true);
  expect(writes).toHaveBeenCalledTimes(0);
});

test("原段实际淘汰后保留索引预览，字段状态为 archived", () => {
  const f = fixture();
  const prefix = "x".repeat(65536);
  f.append(user("early", prefix + "末尾"));
  const original = ok(f, ["early"]);
  const bulk = { type: "session_title", title: "x".repeat(11_000_000) };
  const through = original.data[0].updatedOrdinal;
  let floor = 0;
  for (let n = 0; n < 24 && floor < through; n++) {
    f.append(bulk);
    const projected = f.index.project(address.sessionId);
    if (projected.status !== "ok") throw new Error(projected.status);
    floor = projected.floor.sequence;
  }
  expect(floor).toBeGreaterThanOrEqual(through);
  const result = ok(f, ["early"], textRange(65536));
  expect(result.data[0]).toMatchObject({ text: { text: prefix, truncated: true } });
  expect(result).toEqual({ ...original, range: { status: "archived" } });
});

test("投影损坏、源消失或空会话不回旧数据，数据库错误原样抛出", () => {
  const f = fixture();
  f.append(user("id", "旧数据"));
  expect(ok(f, ["id"]).data).toHaveLength(1);
  const dir = join(f.root, address.sessionId);
  const gets = spyOn(f.db, "get");
  fs.writeFileSync(join(dir, "state.json"), "null");
  expect(read(f, ["id"])).toEqual({ status: "sourceFailed", cause: "damaged" });
  fs.rmSync(dir, { recursive: true });
  expect(read(f, ["id"])).toEqual({ status: "sourceFailed", cause: "unavailable" });
  f.session();
  expect(read(f, ["id"], textRange())).toEqual({ status: "empty" });
  expect(gets.mock.calls.some(([sql]) => sql.includes("FROM items"))).toBe(false);
  const error = new Error("SQLite");
  gets.mockImplementationOnce(() => {
    throw error;
  });
  expect(() => read(f, ["id"])).toThrow(error);
});

test("投影成功后范围过期、源不可用或定位损坏时不交付半个结果", () => {
  const f = fixture();
  const text = "x".repeat(65536) + "尾";
  f.append(user("id", text));
  const params = { ...address, itemIds: ["id"], range: textRange(65536) };
  const replacement = fixture();
  replacement.append(user("id", text));
  const projects = spyOn(f.index, "project");
  expect(readSessionHistoryItems(f.index, replacement.root, params, context)).toEqual({
    status: "expired",
    code: -32021,
  });
  expect(readSessionHistoryItems(f.index, join(f.root, "absent"), params, context)).toEqual({
    status: "sourceFailed",
    cause: "unavailable",
  });
  f.db.run("UPDATE items SET detailFrom=? WHERE itemId='id'", ["bad-position"]);
  expect(read(f, ["id"], params.range)).toEqual({ status: "sourceFailed", cause: "damaged" });
  expect(projects).toHaveBeenCalledTimes(3);
});

test("索引正文混入私有列时不交给客户端", () => {
  const f = fixture();
  f.append(user("id", "公开"));
  expect(f.index.project(address.sessionId).status).toBe("ok");
  f.db.run("UPDATE items SET json=json_set(json, '$.attachmentRefs', ?) WHERE itemId='id'", [
    "private-file",
  ]);
  expect(() => read(f, ["id"])).toThrow(new Error("Damaged Session history item"));
});

test("单条超大工具可返回带总长度的预览，多条合计超限须拆批", () => {
  const f = fixture();
  const id = "令".repeat(512);
  const toolName = "Demo";
  const prefix = "\0".repeat(limits.largeField);
  f.append(user("small", "小"));
  f.append({
    type: "tool_use_start",
    toolCall: { id, toolName, presentation: "commandExecution", args: { command: prefix } },
  });
  f.append({ type: "tool_result", result: { id, toolName, result: prefix + "末", error: prefix } });
  const result = ok(f, [id], { field: "result", offset: limits.largeField, length: 3 });
  expect(result.range).toMatchObject({ status: "ok", text: "末", end: true });
  expect(result.data[0]).toMatchObject({
    itemId: id,
    toolCallId: id,
    command: { truncated: true, totalLength: limits.largeField },
    result: { truncated: true, totalLength: limits.largeField + 3 },
    error: { truncated: true, totalLength: limits.largeField },
  });
  expect(read(f, ["small", id]).status).toBe("tooLarge");
  expect(read(f, [id, "small"]).status).toBe("tooLarge");
});

test("投影返回 busy 或 gap 时只传原因类别，不读取已投影条目", () => {
  const f = fixture();
  f.append(user("id", "已投影"));
  expect(ok(f, ["id"]).data).toHaveLength(1);
  const projects = spyOn(f.index, "project");
  const gets = spyOn(f.db, "get");
  for (const cause of ["busy", "gap"] as const) {
    projects.mockReturnValueOnce({ status: cause, sessionId: address.sessionId, reason: f.root });
    expect(read(f, ["id"], textRange())).toEqual({ status: "sourceFailed", cause });
  }
  expect(projects).toHaveBeenCalledTimes(2);
  expect(gets).toHaveBeenCalledTimes(0);
});
