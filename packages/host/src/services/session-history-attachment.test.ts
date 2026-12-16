import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import {
  foldHistoryEvent,
  historyAttachmentInput,
  readPublishedOutputStream,
  SessionOutputJournal,
} from "@cjhyy/code-shell-core/internal";
import { sqliteDriver, type StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  createFoldState,
  type SessionAttachmentParamsV3,
  type SessionItem,
} from "@cjhyy/code-shell-core/session-v2";
import { readSessionAttachment } from "./session-attachment.js";
import { resolveSessionHistoryAttachment } from "./session-history-attachment.js";
import { SessionHistoryIndex } from "./session-history-index.js";
import { HistoryBatch, SESSION_HISTORY_FILE } from "./session-history-store.js";

const hostId = "host";
const sessionId = "session";
const turnId = "run";
const itemId = "request";
let cwd: string;
let index: SessionHistoryIndex;
let db: StorageDatabase;

function openIndex() {
  index = new SessionHistoryIndex(join(cwd, "session-v2"), join(cwd, "sessions"), {
    driver: () => (path) => (db = sqliteDriver()!(path)),
  });
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "history-attachment-"));
  mkdirSync(join(cwd, "sessions"));
  openIndex();
});
afterEach(() => {
  index.close();
  rmSync(cwd, { recursive: true, force: true });
});

function createSession(id = sessionId) {
  const root = join(cwd, "sessions");
  const manager = new SessionManager(root);
  const { state } = manager.create(cwd, "fixture", "fixture", id);
  return {
    start(runId = turnId) {
      manager.startSessionRun(state, runId);
      const writer = new SessionOutputJournal(root, id, runId);
      writer.append({ type: "session_started", sessionId: id, promptTokens: 0, runId });
      return writer;
    },
  };
}

function stage(label: string, id = sessionId) {
  const bytes = Buffer.from("合成内容 " + label);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const prefix = sha256.slice(0, 16);
  const dir = ".code-shell/attachments/" + id;
  const path = dir + "/" + prefix + "-staged.png";
  const absPath = join(cwd, path);
  mkdirSync(join(cwd, dir), { recursive: true });
  writeFileSync(absPath, bytes);
  const originalName = label === "digest" ? "copy-" + sha256 + ".png" : label + ".png";
  const meta = {
    id: "att_" + prefix + "_11111111-1111-1111-1111-111111111111",
    sessionId: id,
    kind: "image" as const,
    origin: "picker" as const,
    path,
    absPath,
    size: bytes.length,
    sha256,
    ...(label === "unnamed" ? {} : { originalName }),
    mime: "image/png",
    width: 2,
    height: 3,
    createdAt: 1,
  };
  return { meta, bytes };
}

function message(labels = ["unnamed", "digest", "原图"], id = sessionId, runId = turnId) {
  const staged = labels.map((label) => stage(label, id));
  const historyAttachments = historyAttachmentInput(
    staged.map(({ meta }) => meta),
    id,
    "",
  )!;
  const event = {
    type: "session_user_message" as const,
    sessionId: id,
    runId,
    clientMessageId: itemId,
    text: "model input",
    historyAttachments,
  };
  return { staged, event, files: historyAttachments.files };
}

function project(id = sessionId) {
  const result = index.project(id);
  if (result.status !== "ok") throw new Error(result.status);
  return result;
}
type Projection = ReturnType<typeof project>;

function publish() {
  const input = message();
  const writer = createSession().start();
  writer.append(input.event);
  const params = { hostId, sessionId, turnId, itemId, attachmentId: input.files[0].attachmentId };
  return { ...input, writer, projection: project(), params };
}

function resolve(projection: Projection, params: SessionAttachmentParamsV3) {
  return resolveSessionHistoryAttachment(db, projection, hostId, params);
}

for (const [i, description, name] of [
  [0, "missing original name", "attachment"],
  [1, "digest in original name", "attachment"],
  [2, "ordinary name", "原图.png"],
] as const) {
  test("download name for " + description, async () => {
    const { staged, files, params } = publish();
    const refs = index.attachmentRefs(sessionId, turnId, itemId);
    expect(refs).toEqual(files);
    const raw = refs![i];
    const signal = new AbortController().signal;
    // Negative control: the reader echoes the private name if given the raw reference.
    const unsafe = await readSessionAttachment(cwd, sessionId, raw, signal);
    expect(unsafe).toMatchObject({ status: "ok", name: raw.name });
    if (i === 0) expect(raw.name).toBe(raw.leaf);
    if (i === 1) expect(raw.name).toContain(raw.sha256);

    const resolved = resolve(project(), { ...params, attachmentId: raw.attachmentId });
    expect(resolved).toEqual({ status: "ok", file: { ...raw, name } });
    if (resolved.status !== "ok") throw new Error(resolved.status);
    const result = await readSessionAttachment(cwd, sessionId, resolved.file, signal);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.name).toBe(name);
      expect(result.bytes.byteLength).toBe(raw.size);
      expect(result.bytes).toEqual(staged[i].bytes);
      expect(result.mime).toBe(raw.mime);
    }
  });
}

test("a steer owns only its own files in the current turn", async () => {
  const { writer, params } = publish();
  const { event, files, staged } = message(["steer"]);
  writer.append({
    type: "steer_injected",
    id: "steer",
    runId: turnId,
    text: event.text,
    historyAttachments: event.historyAttachments,
  });
  const projection = project();
  const steer = { ...params, itemId: "steer", attachmentId: files[0].attachmentId };
  expect(resolve(projection, { ...params, itemId: "steer" })).toEqual({ status: "missing" });
  expect(resolve(projection, { ...steer, itemId })).toEqual({ status: "missing" });
  const resolved = resolve(projection, steer);
  expect(resolved).toEqual({ status: "ok", file: files[0] });
  if (resolved.status !== "ok") throw new Error(resolved.status);
  const result = await readSessionAttachment(
    cwd,
    sessionId,
    resolved.file,
    new AbortController().signal,
  );
  expect(result).toEqual({
    status: "ok",
    name: "steer.png",
    mime: "image/png",
    bytes: staged[0].bytes,
  });
});

test("the reader still enforces size, digest and cancellation", async () => {
  const { staged, params, projection } = publish();
  const { bytes, meta } = staged[0];
  const resolved = resolve(projection, params);
  if (resolved.status !== "ok") throw new Error(resolved.status);
  const controller = new AbortController();
  const read = () => readSessionAttachment(cwd, sessionId, resolved.file, controller.signal);
  writeFileSync(meta.absPath, Buffer.alloc(bytes.length));
  expect(await read()).toEqual({ status: "unavailable" });
  writeFileSync(meta.absPath, bytes.subarray(1));
  expect(await read()).toEqual({ status: "unavailable" });
  writeFileSync(meta.absPath, bytes);
  const cancelled = new Error("cancelled");
  controller.abort(cancelled);
  await expect(read()).rejects.toBe(cancelled);
});

test("only the reader checks whether the staged bytes still exist", async () => {
  const { params, projection, staged, files } = publish();
  rmSync(staged[0].meta.absPath);
  const resolved = resolve(projection, params);
  expect(resolved).toEqual({ status: "ok", file: { ...files[0], name: "attachment" } });
  if (resolved.status !== "ok") throw new Error(resolved.status);
  const signal = new AbortController().signal;
  expect(await readSessionAttachment(cwd, sessionId, resolved.file, signal)).toEqual({
    status: "unavailable",
  });
});

test("v3 rejects old, incomplete and extended addresses before any lookup", () => {
  const { projection, params } = publish();
  const lookup = spyOn(db, "get");
  try {
    for (const changes of [
      { after: "cursor" },
      { projectId: "project" },
      { leaf: "other" },
      { turnId: undefined },
      { itemId: "" },
      { sessionId: "../other" },
      { attachmentId: "invalid" },
    ]) {
      expect(resolve(projection, { ...params, ...changes } as SessionAttachmentParamsV3)).toEqual({
        status: "invalid",
      });
    }
    expect(resolve(projection, { ...params, hostId: "elsewhere" })).toEqual({ status: "denied" });
    expect(resolve(projection, { ...params, sessionId: "elsewhere" })).toEqual({
      status: "denied",
    });
    expect(lookup).not.toHaveBeenCalled();
  } finally {
    lookup.mockRestore();
  }
});

test("the same item id in other turns and Sessions does not authorize their files", () => {
  const session = createSession();
  const first = message(["first"]);
  const second = message(["second"], sessionId, "next");
  const other = message(["other"], "other");
  session.start().append(first.event);
  session.start("next").append(second.event);
  createSession("other").start().append(other.event);
  const cases = [first, second, other].map(({ event, files: [file] }) => ({
    params: {
      hostId,
      sessionId: event.sessionId,
      turnId: event.runId,
      itemId,
      attachmentId: file.attachmentId,
    },
    projection: project(event.sessionId),
    file,
  }));
  for (const { params, projection, file } of cases) {
    expect(resolve(projection, params)).toEqual({ status: "ok", file });
    for (const candidate of cases) {
      if (candidate.file === file) continue;
      expect(resolve(projection, { ...params, attachmentId: candidate.file.attachmentId })).toEqual(
        { status: "missing" },
      );
      if (candidate.params.sessionId !== params.sessionId)
        expect(resolve(projection, candidate.params)).toEqual({ status: "denied" });
    }
    for (const change of [{ turnId: "missing" }, { itemId: "missing" }])
      expect(resolve(projection, { ...params, ...change })).toEqual({ status: "missing" });
  }
});

test("only a finished projection matching every checkpoint field is usable", () => {
  const { projection, params, writer } = publish();
  const expired = { status: "expired" } as const;
  const { watermark, incarnation } = projection;
  expect(resolve({ ...projection, watermark: watermark + 1 }, params)).toEqual(expired);
  expect(resolve({ ...projection, status: "busy" } as unknown as Projection, params)).toEqual(
    expired,
  );
  for (const assignment of [
    "incarnation = '" + "a".repeat(64) + "'",
    "nextSequence = nextSequence + 1",
    "nextOffset = nextOffset + 1",
    "hash = '" + "b".repeat(64) + "'",
    "archivedThrough = archivedThrough + 1",
  ]) {
    db.exec("SAVEPOINT checkpoint");
    db.run("UPDATE projection_state SET " + assignment + " WHERE sessionId = ?", [sessionId]);
    expect(resolve(projection, params)).toEqual(expired);
    db.exec("ROLLBACK TO checkpoint; RELEASE checkpoint");
  }
  for (const prefix of ["pending:", "verifying:"]) {
    const unfinished = prefix + incarnation;
    db.run("UPDATE projection_state SET incarnation = ? WHERE sessionId = ?", [
      unfinished,
      sessionId,
    ]);
    expect(resolve(projection, params)).toEqual(expired);
    expect(resolve({ ...projection, incarnation: unfinished }, params)).toEqual(expired);
  }
  db.run("UPDATE projection_state SET incarnation = ? WHERE sessionId = ?", [
    incarnation,
    sessionId,
  ]);
  writer.append({ type: "text_delta", text: "next", runId: turnId });
  const advanced = project();
  expect(resolve(projection, params)).toEqual(expired);
  expect(resolve(advanced, params).status).toBe("ok");
  db.run("DELETE FROM projection_state WHERE sessionId = ?", [sessionId]);
  expect(resolve(advanced, params)).toEqual(expired);
});

const at = "WHERE sessionId = ? AND turnId = ? AND itemId = ?";
const key = [sessionId, turnId, itemId];
function publicItem() {
  const row = db.get<{ json: string }>("SELECT json FROM items " + at, key)!;
  const item = JSON.parse(row.json) as SessionItem;
  if (item.type !== "userMessage" || !item.attachments) throw new Error("missing fixture");
  return item;
}

test("the stored item must match its row, its address and the projected order", () => {
  const { projection, params } = publish();
  const item = publicItem();
  for (const json of [
    "{",
    "null",
    ...[
      { itemId: "other" },
      { turnId: "other" },
      { clientMessageId: "other" },
      { type: "agentMessage" },
      { parentItemId: "child" },
      { source: { ...item.source, agentId: "child" } },
      { authority: "policy" },
      { status: "waiting" },
      { ordinal: item.ordinal - 1 },
      { ordinalInFrame: item.ordinalInFrame + 1 },
      { updatedOrdinal: item.updatedOrdinal - 1 },
      { startedAt: 42 },
      { completedAt: 42 },
      { attachments: undefined },
      { text: "wrong shape" },
    ].map((change) => JSON.stringify({ ...item, ...change })),
  ]) {
    db.run("UPDATE items SET json = ? " + at, [json, ...key]);
    expect(resolve(projection, params)).toEqual({ status: "damaged" });
  }
  db.run("UPDATE items SET json = ? " + at, [JSON.stringify(item), ...key]);
  for (const change of [
    { ordinal: 0 },
    { ordinal: item.ordinal + 1 },
    { updatedOrdinal: projection.watermark + 1 },
    { parentItemId: "child" },
    { status: "waiting" },
  ]) {
    const [column, value] = Object.entries(change)[0];
    db.exec("SAVEPOINT ordering");
    db.run("UPDATE items SET " + column + " = ?, json = ? " + at, [
      value,
      JSON.stringify({ ...item, ...change }),
      ...key,
    ]);
    expect(resolve(projection, params)).toEqual({ status: "damaged" });
    db.exec("ROLLBACK TO ordering; RELEASE ordering");
  }
  db.run("UPDATE items SET type = 'agentMessage' " + at, key);
  expect(resolve(projection, params)).toEqual({ status: "damaged" });
});

test("corruption in any private file invalidates the whole binding", () => {
  const { files, projection, params } = publish();
  const [target, second, last] = files;
  for (const refs of [
    null,
    "[",
    "null",
    ...[
      {},
      [],
      [target, second],
      [target, last, second],
      [target, target, last],
      [target, second, second],
      [...files, last],
      [target, second, { ...last, name: "nested/path" }],
      [target, second, { ...last, leaf: "../escape" }],
      [target, second, { ...last, sha256: target.sha256 }],
      [target, second, { ...last, attachmentId: target.attachmentId }],
      [target, second, { ...last, privateField: "unknown" }],
      [{ ...target, sha256: "bad" }, second, last],
      ...[
        { name: "changed" },
        { size: 1 },
        { mime: "image/jpeg" },
        { width: 10 },
        { height: 20 },
      ].map((change) => [target, second, { ...last, ...change }]),
    ].map((value) => JSON.stringify(value)),
  ]) {
    db.run("UPDATE items SET attachmentRefs = ? " + at, [refs, ...key]);
    expect(resolve(projection, params)).toEqual({ status: "damaged" });
  }
});

test("public fields cannot override the folded display, even for another attachment", () => {
  const { files, projection, params } = publish();
  const item = publicItem();
  const [first, second, last] = item.attachments!;
  for (const attachments of [
    [],
    [first, second],
    [first, second, second],
    [first, last, second],
    [{ ...first, name: files[0].leaf }, second, last],
    [first, { ...second, name: files[1].name }, last],
    [first, second, { ...last, leaf: files[2].leaf }],
    [first, second, { ...last, width: undefined }],
  ]) {
    db.run("UPDATE items SET json = ? " + at, [JSON.stringify({ ...item, attachments }), ...key]);
    expect(resolve(projection, params)).toEqual({ status: "damaged" });
  }
  // Equal display fields cannot legitimize duplicated ids or a path as a name.
  for (const [shown, file] of [
    [second, files[1]],
    [
      { ...last, name: "dir/name" },
      { ...files[2], name: "dir/name" },
    ],
  ]) {
    db.run("UPDATE items SET json = ?, attachmentRefs = ? " + at, [
      JSON.stringify({ ...item, attachments: [first, second, shown] }),
      JSON.stringify([files[0], files[1], file]),
      ...key,
    ]);
    expect(resolve(projection, params)).toEqual({ status: "damaged" });
  }
});

test("hidden inputs and a non-user item cannot supply files", () => {
  const { event, writer, params, files } = publish();
  writer.append({ ...event, clientMessageId: "injected", injected: true });
  writer.append({ ...event, clientMessageId: "policy", authority: "policy" });
  writer.append({ ...event, clientMessageId: "plain", historyAttachments: undefined });
  writer.append({ type: "text_delta", text: "reply", runId: turnId });
  const projection = project();
  const reply = db.get<{ itemId: string }>("SELECT itemId FROM items WHERE type = 'agentMessage'")!;
  for (const id of ["injected", "policy", "plain", reply.itemId])
    expect(resolve(projection, { ...params, itemId: id })).toEqual({ status: "missing" });
  for (const id of ["plain", reply.itemId]) {
    db.run("UPDATE items SET attachmentRefs = ? " + at, [
      JSON.stringify(files),
      sessionId,
      turnId,
      id,
    ]);
    expect(resolve(projection, { ...params, itemId: id })).toEqual({ status: "damaged" });
  }
});

for (const operation of ["replace", "remove"]) {
  test(operation + " discards the old private references", () => {
    const { params, projection } = publish();
    const item = publicItem();
    expect(resolve(projection, params).status).toBe("ok");
    db.transaction(() => {
      const batch = new HistoryBatch(db, sessionId);
      if (operation === "replace") {
        batch.apply([{ op: "upsertItem", item: { ...item, attachments: undefined } }], []);
      } else {
        batch.apply(
          [{ op: "removeItems", turnId, itemIds: [itemId], ordinal: projection.watermark }],
          [],
        );
      }
      batch.write();
    });
    const row = db.get("SELECT attachmentRefs FROM items " + at, key);
    expect(row).toEqual(operation === "replace" ? { attachmentRefs: null } : undefined);
    expect(resolve(projection, params)).toEqual({ status: "missing" });
  });
}

test("replaying the verified events as archived batches needs no detail cursors", async () => {
  const { projection, params, files, staged } = publish();
  const inspect = () =>
    db.get("SELECT json, attachmentRefs, detailFrom, detailThrough FROM items " + at, key)!;
  const retained = inspect();
  expect(retained.detailFrom).not.toBeNull();
  expect(retained.detailThrough).not.toBeNull();
  db.transaction(() => {
    db.run("DELETE FROM items WHERE sessionId = ?", [sessionId]);
    db.run("DELETE FROM turns WHERE sessionId = ?", [sessionId]);
    const batch = new HistoryBatch(db, sessionId);
    const state = createFoldState(sessionId);
    const read = readPublishedOutputStream(join(cwd, "sessions"), sessionId, {}, (entry) => {
      const { ops, attachmentRefs } = foldHistoryEvent(state, {
        event: entry.event,
        ordinal: entry.through.sequence,
      });
      batch.apply(ops, attachmentRefs); // Archive replay supplies no journal span.
    });
    expect(read).toMatchObject({ status: "ok", complete: true, next: projection.head });
    batch.write();
  });
  expect(inspect()).toEqual({ ...retained, detailFrom: null, detailThrough: null });
  const result = resolve(projection, params);
  expect(result).toEqual({ status: "ok", file: { ...files[0], name: "attachment" } });
  if (result.status !== "ok") throw new Error(result.status);
  const read = await readSessionAttachment(
    cwd,
    sessionId,
    result.file,
    new AbortController().signal,
  );
  expect(read).toEqual({
    status: "ok",
    name: "attachment",
    mime: "image/png",
    bytes: staged[0].bytes,
  });
});

test("deleting and rebuilding the index restores the same private bindings", () => {
  const { params, projection, files } = publish();
  const before = files.map(({ attachmentId }) => resolve(projection, { ...params, attachmentId }));
  expect(before.every((entry) => entry.status === "ok")).toBe(true);
  index.close();
  rmSync(join(cwd, "session-v2", SESSION_HISTORY_FILE));
  openIndex();
  expect(resolve(projection, params)).toEqual({ status: "expired" });
  const rebuilt = project();
  expect(rebuilt.rebuilt).toBe(true);
  expect(files.map(({ attachmentId }) => resolve(rebuilt, { ...params, attachmentId }))).toEqual(
    before,
  );
});

test("one snapshot searches both full primary keys without the fold state or detail cursors", () => {
  const { params, projection } = publish();
  const lookup = spyOn(db, "get");
  try {
    expect(resolve(projection, params).status).toBe("ok");
    expect(lookup).toHaveBeenCalledTimes(1);
    const [sql, values] = lookup.mock.calls[0];
    const plan = db
      .all<{ detail: string }>("EXPLAIN QUERY PLAN " + sql, values)
      .map((row) => row.detail);
    expect(plan).toEqual([
      expect.stringContaining(
        "SEARCH p USING INDEX sqlite_autoindex_projection_state_1 (sessionId=?)",
      ),
      expect.stringContaining(
        "SEARCH i USING INDEX sqlite_autoindex_items_1 (sessionId=? AND turnId=? AND itemId=?)",
      ),
    ]);
    for (const field of ["*", "foldState", "detailFrom", "detailThrough"])
      expect(sql).not.toContain(field);
  } finally {
    lookup.mockRestore();
  }
});

test("a storage exception propagates to the caller", () => {
  const { params, projection } = publish();
  const failure = new Error("SQLite failure");
  const lookup = spyOn(db, "get").mockImplementationOnce(() => {
    throw failure;
  });
  try {
    expect(() => resolve(projection, params)).toThrow(failure);
  } finally {
    lookup.mockRestore();
  }
});
