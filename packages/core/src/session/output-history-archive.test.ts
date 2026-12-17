import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { journalEvents } from "../../../../tests/helpers/session-v2/replay-journal.js";
import { toolResultForDisplay } from "../tool-system/tool-result-redaction.js";
import type { StreamEvent, ToolResult } from "../types.js";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listTurns,
  parseFoldState,
  sessionItemLimits,
  type FoldInput,
  type FoldOp,
  type FoldSnapshot,
} from "./item-fold/index.js";
import {
  ArchivedTexts,
  HISTORY_ARCHIVE_NAME,
  HistoryArchiveError,
  appendHistoryArchive,
  applyHistoryArchiveOps,
  readHistoryArchive,
  type ArchivedFoldOp,
  type HistoryArchiveProgress,
} from "./output-history-archive.js";
import {
  readOutputJournal,
  restoreOutputHistoryArchive,
  SessionOutputJournal,
} from "./output-journal.js";
import { foldHistoryEvent } from "./output-history-attachments.js";
import { SegmentedOutputFile } from "./output-journal-storage.js";
import { outputUserMessage } from "./output-user-message.js";
import { SessionManager } from "./session-manager.js";

// Synthetic placeholder data only: no real paths, prompts or usage figures.
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

const SECRETS = ["SENSITIVE-PLAINTEXT", "WITHHELD-PLAINTEXT", "HIDDEN-ARG", "HIDDEN-RESULT"];
const MANIFEST = "output-journal-segments.json";
const sequenceOf = (cursor: string): number =>
  JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")).sequence;

function fixture(id = "archive-session") {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "codeshell-archive-test-")));
  directories.push(root);
  const manager = new SessionManager(root);
  const session = manager.create(root, "fixture", "fixture", id);
  const runId = session.transcript.appendMessage("user", "fixture").id;
  manager.startSessionRun(session.state, runId);
  const directory = join(root, id);
  const inputs: FoldInput[] = [];
  const cursors: string[] = [];
  const f = {
    root,
    id,
    runId,
    directory,
    archive: join(directory, HISTORY_ARCHIVE_NAME),
    writer: new SessionOutputJournal(root, id, runId),
    inputs,
    cursors,
    /** Publishes through the real writer and remembers what a direct fold would see. */
    append(event: Record<string, unknown>): string {
      const cursor = f.writer.append(event as StreamEvent);
      inputs.push({ event: event as StreamEvent, ordinal: sequenceOf(cursor) });
      cursors.push(cursor);
      return cursor;
    },
    restart(): void {
      f.writer = new SessionOutputJournal(root, id, runId);
    },
    manifest(): any {
      return JSON.parse(fs.readFileSync(join(directory, MANIFEST), "utf8")).manifest;
    },
    segmentFiles(): string[] {
      return fs.readdirSync(directory).filter((name) => name.startsWith("output-segment-"));
    },
  };
  return f;
}
type Fixture = ReturnType<typeof fixture>;

/**
 * About 14 MiB of journal records in two-byte characters. Two never fit one
 * segment, so each bulk seals the segment before it; a small append still fits.
 */
const bulk = (runId: string, lead = "", tail = "") => ({
  type: "text_delta",
  text: lead + "é".repeat(5_500_000) + tail,
  runId,
});

const fileBytes = Buffer.from("SYNTHETIC-FILE-CONTENT");
const sha256 = createHash("sha256").update(fileBytes).digest("hex");
const attachment = {
  attachmentId: "att_" + sha256.slice(0, 16) + "_11111111-1111-1111-1111-111111111111",
  leaf: sha256.slice(0, 16) + "-report.pdf",
  sha256,
  name: "report.pdf",
  mime: "application/pdf",
  size: fileBytes.length,
};
function attachmentEvent(f: Fixture) {
  return {
    ...outputUserMessage(
      {
        content: "<attached-file>/fixture/MODEL-ONLY</attached-file>",
        clientMessageId: "attached",
        historyAttachments: { text: "recorded attachment", files: [attachment] },
      },
      f.id,
      "/fixture",
    ),
    runId: f.runId,
  };
}
function prefix(f: Fixture): void {
  const runId = f.runId;
  for (const event of [
    { type: "session_started", sessionId: f.id, promptTokens: 0, runId, timestamp: 1000 },
    { type: "session_user_message", text: "placeholder request", runId, clientMessageId: "c-1" },
    attachmentEvent(f),
    { type: "stream_request_start", turnNumber: 1, messageId: "m1", runId },
    { type: "thinking_delta", text: "considering", runId },
    { type: "text_delta", text: "Half an ans", runId },
    { type: "tool_use_start", toolCall: { id: "call-x", toolName: "Read", args: {} }, runId },
    { type: "tombstone", messageId: "m1", runId },
    { type: "tombstone", messageId: "call-x", runId },
    { type: "stream_request_start", turnNumber: 1, messageId: "m2", runId },
    { type: "text_delta", text: "Split pair A\ud83d", runId },
    { type: "text_delta", text: "\ude00 then 中文", runId },
    { type: "tool_use_start", toolCall: { id: "call-s", toolName: "Vault", args: {} }, runId },
    {
      type: "tool_result",
      result: {
        id: "call-s",
        toolName: "Vault",
        result: SECRETS[0],
        sensitive: true,
        displayResult: "safe summary",
      },
      runId,
    },
    { type: "tool_use_start", toolCall: { id: "call-w", toolName: "Room", args: {} }, runId },
    {
      type: "tool_result",
      result: { id: "call-w", toolName: "Room", result: SECRETS[1], withheld: true },
      runId,
    },
    {
      type: "tool_use_start",
      toolCall: {
        id: "call-h",
        toolName: "Quiet",
        args: { token: SECRETS[2] },
        uiVisibility: "hidden",
      },
      runId,
    },
    {
      type: "tool_result",
      result: { id: "call-h", toolName: "Quiet", result: SECRETS[3], uiVisibility: "hidden" },
      runId,
    },
    {
      type: "tool_use_start",
      toolCall: {
        id: "call-big",
        toolName: "Bash",
        presentation: "commandExecution",
        args: { command: "echo placeholder" },
      },
      runId,
    },
    // One whole event stored as about a hundred fragments.
    {
      type: "tool_result",
      result: { id: "call-big", toolName: "Bash", result: "P".repeat(6 * 1024 * 1024) },
      runId,
    },
    { type: "agent_start", agentId: "agent-a", description: "task", runId },
    { type: "stream_request_start", turnNumber: 1, messageId: "mc", runId, agentId: "agent-a" },
    { type: "text_delta", text: "child half", runId, agentId: "agent-a" },
    {
      type: "tool_use_start",
      toolCall: { id: "call-open", toolName: "Bash", presentation: "commandExecution", args: {} },
      runId,
    },
    { type: "stream_request_start", turnNumber: 2, messageId: "m3", runId },
    { type: "text_delta", text: "Streaming ", runId },
  ])
    f.append(event);
}

function direct(f: Fixture, through = Infinity) {
  const state = createFoldState(f.id);
  const snapshot = createFoldSnapshot();
  for (const input of f.inputs)
    if (input.ordinal <= through) applyFoldOps(snapshot, foldEvent(state, input));
  return { snapshot, state };
}
/** What the next batch's projector does: archive to the floor, then the journal after it. */
function continueFromJournal(
  f: Fixture,
  snapshot: FoldSnapshot,
  serialized: string,
  after: string,
) {
  const state = parseFoldState(serialized, f.id);
  for (const { event, sequence } of journalEvents(f.root, f.id, after))
    applyFoldOps(snapshot, foldEvent(state, { event, ordinal: sequence }));
  return { snapshot, state };
}
function restored(f: Fixture) {
  const snapshot = createFoldSnapshot();
  const restore = restoreOutputHistoryArchive(f.root, f.id, (batch) =>
    applyHistoryArchiveOps(snapshot, batch.ops),
  );
  if (restore.status !== "ok") throw new Error(`restore ${restore.status}: ${restore.reason}`);
  return { ...continueFromJournal(f, snapshot, restore.foldState, restore.after), restore };
}
function expectSameView(
  actual: { snapshot: FoldSnapshot; state: unknown },
  expected: { snapshot: FoldSnapshot; state: unknown },
) {
  expect(listTurns(actual.snapshot)).toEqual(listTurns(expected.snapshot));
  expect(actual.snapshot.items).toEqual(expected.snapshot.items);
  expect(actual.snapshot.removed).toEqual(expected.snapshot.removed);
  expect(actual.state).toEqual(expected.state);
}
/** Reads the committed archive against a live view, the way a restore does. */
function archiveView(f: Fixture, floor?: HistoryArchiveProgress["through"]) {
  const state = JSON.parse(fs.readFileSync(join(f.directory, "state.json"), "utf8"));
  const anchor = fs.openSync(join(f.directory, "output-journal.jsonl"), "r");
  try {
    const headerEnd = fs.readFileSync(join(f.directory, "output-journal.jsonl")).indexOf(10) + 1;
    const view = new SegmentedOutputFile(
      anchor,
      f.directory,
      join(f.directory, "output-journal.jsonl"),
      headerEnd,
      state.outputJournalStorage,
      state.outputJournalStorage.identity,
    );
    try {
      const progress = view.manifest.archive!;
      const snapshot = createFoldSnapshot();
      const read = readHistoryArchive({
        directory: f.directory,
        sessionId: f.id,
        identity: state.outputJournalStorage.identity,
        progress,
        floor: floor ?? progress.through,
        apply: (batch) => applyHistoryArchiveOps(snapshot, batch.ops),
      });
      return { snapshot, read, progress, view, identity: state.outputJournalStorage.identity };
    } finally {
      view.close();
    }
  } finally {
    fs.closeSync(anchor);
  }
}
function journalBytes(f: Fixture): Buffer[] {
  return fs
    .readdirSync(f.directory)
    .filter((name) => name.startsWith("output-") || name === HISTORY_ARCHIVE_NAME)
    .map((name) => fs.readFileSync(join(f.directory, name)));
}
/** Fails every open of the archive file, as a full disk or a lost permission would. */
function denyArchive(f: Fixture) {
  const open = fs.openSync;
  return spyOn(fs, "openSync").mockImplementation(((...args: any[]) => {
    if (args[0] === f.archive) throw new Error("archive denied");
    return (open as any)(...args);
  }) as typeof fs.openSync);
}

test("a small unsegmented Session has no archive and restores to its journal start", () => {
  const f = fixture();
  f.append({ type: "session_started", sessionId: f.id, promptTokens: 0, runId: f.runId });
  f.append({ type: "text_delta", text: "small", runId: f.runId });
  expect(fs.existsSync(f.archive)).toBe(false);
  expect(fs.existsSync(join(f.directory, MANIFEST))).toBe(false);
  const applied: unknown[] = [];
  const restore = restoreOutputHistoryArchive(f.root, f.id, (batch) => applied.push(batch));
  expect(restore).toMatchObject({ status: "ok", sections: 0, batches: 0 });
  expect(applied).toEqual([]);
  expectSameView(restored(f), direct(f));
});

test("hidden, withheld and sensitive bodies never reach the journal, other events are unchanged", () => {
  const f = fixture();
  const visible = {
    type: "tool_result",
    result: { id: "call-v", toolName: "Bash", result: "visible output" },
    runId: f.runId,
  };
  const sensitive = {
    type: "tool_result",
    result: {
      id: "call-s",
      toolName: "Vault",
      result: SECRETS[0],
      sensitive: true,
      displayResult: "safe summary",
      contentBlocks: [{ type: "text", text: SECRETS[0] }],
    },
    runId: f.runId,
  };
  // What the engine emits for a sensitive result: the display text only.
  const projected = {
    type: "tool_result",
    result: toolResultForDisplay({
      id: "call-p",
      toolName: "Vault",
      result: SECRETS[0],
      displayResult: "[placeholder]",
      sensitive: true,
    }),
    runId: f.runId,
  };
  const withheld = {
    type: "tool_result",
    result: {
      id: "call-w",
      toolName: "Room",
      result: SECRETS[1],
      error: SECRETS[1],
      withheld: true,
    },
    runId: f.runId,
  };
  const hidden = {
    type: "tool_use_start",
    toolCall: {
      id: "call-h",
      toolName: "Quiet",
      args: { token: SECRETS[2] },
      uiVisibility: "hidden",
    },
    runId: f.runId,
  };
  expect(projected.result.result).toBe("[placeholder]");
  const events = [visible, sensitive, projected, withheld, hidden];
  const before = JSON.stringify(events);
  const cursors = f.writer.appendBatch(events as StreamEvent[]);
  // The caller's events are still the caller's: only the persisted copy is redacted.
  expect(JSON.stringify(events)).toBe(before);
  const page = readOutputJournal(f.root, f.id, { through: cursors.at(-1) });
  expect(page.frames.map((frame) => frame.event)).toEqual([
    visible,
    {
      type: "tool_result",
      result: {
        id: "call-s",
        toolName: "Vault",
        withheld: true,
        sensitive: true,
        displayResult: "safe summary",
      },
      runId: f.runId,
    },
    {
      type: "tool_result",
      result: {
        id: "call-p",
        toolName: "Vault",
        displayResult: "[placeholder]",
        sensitive: true,
        withheld: true,
      },
      runId: f.runId,
    },
    {
      type: "tool_result",
      result: { id: "call-w", toolName: "Room", withheld: true },
      runId: f.runId,
    },
    {
      type: "tool_use_start",
      toolCall: { id: "call-h", toolName: "Quiet", args: {}, uiVisibility: "hidden" },
      runId: f.runId,
    },
  ] as any);
  for (const bytes of journalBytes(f))
    for (const secret of SECRETS) expect(bytes.includes(Buffer.from(secret))).toBe(false);
});

test("appendBatch requires provenance for a sensitive result without display fields", () => {
  const f = fixture();
  const secret = "合成私有哨兵";
  const raw = (id: string): ToolResult => ({
    id,
    toolName: "Fixture",
    sensitive: true,
    result: secret,
  });
  const projected = toolResultForDisplay({ ...raw("stream"), displayResult: "safe" });
  const mutated = toolResultForDisplay({ ...raw("mutated"), transcriptResult: "safe copy" });
  mutated.result = secret;
  mutated.error = secret;
  mutated.displayResult = secret;
  const results: ToolResult[] = [
    raw("raw"),
    { ...projected, id: "copy" },
    projected,
    mutated,
    { ...raw("error"), result: undefined, error: secret, displayResult: secret },
    {
      ...raw("nested"),
      result: undefined,
      contentBlocks: [{ type: "tool_result", content: [{ type: "text", text: secret }] }],
      transcriptResult: secret,
    },
    {
      ...raw("blocks"),
      result: undefined,
      contentBlocks: [{ type: "text", text: secret }],
      displayResult: secret,
    },
    {
      ...raw("answer"),
      result: undefined,
      question: { status: "answered", answer: secret },
      displayResult: secret,
    },
    { ...raw("hidden"), uiVisibility: "hidden", displayResult: "hidden summary" },
    toolResultForDisplay({ ...raw("mirror"), displayResult: secret }),
    toolResultForDisplay({
      ...raw("error-copy"),
      result: undefined,
      error: secret,
      transcriptResult: secret,
    }),
    toolResultForDisplay({
      ...raw("hidden-copy"),
      uiVisibility: "hidden",
      displayResult: "hidden summary",
    }),
    toolResultForDisplay(raw("fallback")),
  ];
  const events = results.map(
    (result): StreamEvent => ({ type: "tool_result", result, runId: f.runId }),
  );
  const before = JSON.stringify(events);
  const cursors = f.writer.appendBatch(events);
  expect(JSON.stringify(events)).toBe(before);
  const page = readOutputJournal(f.root, f.id, { through: cursors.at(-1) });
  expect(page.complete).toBe(true);
  expect(page.frames).toHaveLength(events.length);
  for (const bytes of journalBytes(f)) expect(bytes.includes(Buffer.from(secret))).toBe(false);
  expect(JSON.stringify(page)).not.toContain(secret);
  expect(JSON.stringify(page)).not.toContain("hidden summary");
  const live = createFoldState(f.id),
    replay = createFoldState(f.id);
  const snapshot = createFoldSnapshot();
  for (const [index, frame] of page.frames.entries()) {
    const ops = foldEvent(live, { event: events[index]!, ordinal: frame.sequence });
    expect(ops).toEqual(foldEvent(replay, { event: frame.event!, ordinal: frame.sequence }));
    expect(JSON.stringify(ops)).not.toContain(secret);
    applyFoldOps(snapshot, ops);
  }
  expect(replay).toEqual(live);
  const items = snapshot.items[f.runId]!;
  for (const id of ["copy", "raw", "error", "blocks", "nested", "answer"]) {
    expect(items[id]).toMatchObject({ withheld: true });
    expect(items[id]).not.toHaveProperty("result");
  }
  expect(items.stream).toMatchObject({ result: { text: "safe" } });
  expect(items.mutated).toMatchObject({ result: { text: "safe copy" } });
  expect(items.fallback).toMatchObject({ result: { text: results.at(-1)!.result } });
});

test("archived text appends rebuild the bounded preview, lengths and later appends", () => {
  let seed = 7;
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed % limit;
  };
  const alphabet = ["a", "é", "中", "😀", "\n"];
  for (let round = 0; round < 40; round++) {
    const units: string[] = [];
    const total = 20_000 + random(60_000);
    while (units.join("").length < total) {
      const pick = alphabet[random(alphabet.length)]!;
      units.push(pick.repeat(1 + random(4000)));
    }
    const full = units.join("");
    const raw: FoldOp[] = [
      {
        op: "upsertItem",
        item: {
          itemId: "t",
          turnId: "r",
          type: "agentMessage",
          ordinal: 1,
          ordinalInFrame: 0,
          updatedOrdinal: 1,
          status: "inProgress",
          source: { channel: "native" },
          text: { text: "" },
        } as any,
      },
    ];
    // Arbitrary UTF-16 cuts split surrogate pairs between deltas.
    for (let offset = 0, ordinal = 2; offset < full.length; ordinal++) {
      const end = Math.min(full.length, offset + 1 + random(9000));
      raw.push({
        op: "appendItem",
        turnId: "r",
        itemId: "t",
        updatedOrdinal: ordinal,
        field: "text",
        offset,
        delta: full.slice(offset, end),
      });
      if (random(5) === 0)
        // A replay of text the item already has changes nothing but its watermark.
        raw.push({
          op: "appendItem",
          turnId: "r",
          itemId: "t",
          updatedOrdinal: ordinal,
          field: "text",
          offset: Math.max(0, offset - 3),
          delta: full.slice(Math.max(0, offset - 3), end),
        });
      offset = end;
    }
    const state = createFoldState("s");
    state.turns.r = { scope: { text: { itemId: "t" } } } as any;
    let texts = new ArchivedTexts();
    const expected = createFoldSnapshot();
    const actual = createFoldSnapshot();
    const cut = 1 + random(raw.length - 1);
    let stored = 0;
    raw.forEach((op, index) => {
      // A sealed range ends here: only the checkpoint's measures cross it.
      if (index === cut)
        texts = new ArchivedTexts(JSON.parse(JSON.stringify(texts.checkpoint(state))));
      const archived = texts.convert(op);
      if (archived.op === "appendItem") stored += Buffer.byteLength(archived.delta);
      applyFoldOps(expected, [op]);
      applyHistoryArchiveOps(actual, [JSON.parse(JSON.stringify(archived)) as ArchivedFoldOp]);
      expect(actual.items).toEqual(expected.items);
    });
    // Never the raw deltas: only what the 64 KiB preview keeps. (A pair split
    // between two stored deltas measures as two three-byte halves here.)
    expect(stored).toBeLessThanOrEqual(sessionItemLimits.largeField + 2 * raw.length);
    const text = (actual.items.r!.t as any).text;
    expect(text.totalLength ?? Buffer.byteLength(text.text)).toBe(Buffer.byteLength(full));
    expect(texts.checkpoint(state)).toHaveLength(1);
    state.turns = {};
    expect(texts.checkpoint(state)).toEqual([]);
  }
});

/** Archive-only restore: cheap, and what decides whether a rebuild may proceed. */
function archiveStatus(f: Fixture) {
  const applied = createFoldSnapshot();
  return restoreOutputHistoryArchive(f.root, f.id, (batch) =>
    applyHistoryArchiveOps(applied, batch.ops),
  );
}

test("a first uncommitted tail needs both syncs again before manifest publication", () => {
  const f = fixture();
  f.append(attachmentEvent(f));
  f.append({ type: "text_delta", runId: f.runId, text: "x".repeat(2 * 1024 * 1024) });
  const sync = fs.fsyncSync;
  const parent = fs.statSync(f.directory).ino;
  const order: string[] = [];
  const hook = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    const ino = fs.fstatSync(fd).ino;
    if (fs.existsSync(f.archive)) {
      if (ino === fs.statSync(f.archive).ino) {
        order.push("archive");
        if (order.length === 1) throw new Error("first flush");
      } else if (ino === parent) order.push("directory");
      else if (ino === fs.statSync(join(f.directory, MANIFEST)).ino) order.push("manifest");
    }
    sync(fd);
  });
  try {
    f.append(bulk(f.runId));
    expect(f.manifest().archive).toBeUndefined();
    expect(fs.statSync(f.archive).size).toBeGreaterThan(0);
    f.restart();
    f.append({ type: "text_delta", runId: f.runId, text: "retry" });
    expect(f.manifest().archive.sections).toBe(1);
    expect(order).toEqual(
      process.platform === "win32"
        ? ["archive", "archive", "manifest"]
        : ["archive", "archive", "directory", "manifest"],
    );
  } finally {
    hook.mockRestore();
  }
});

test("archive references are validated against their own user operation before delivery", () => {
  const f = fixture();
  f.append(attachmentEvent(f));
  f.append({ type: "text_delta", runId: f.runId, text: "x".repeat(13 * 1024 * 1024) });
  const original = fs.readFileSync(f.archive, "utf8");
  const records = original
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  const row = records.find((line) => line.kind === "ops");
  expect(row.attachmentRefs).toEqual([{ turnId: f.runId, itemId: "attached", file: attachment }]);
  expect(original.split("recorded attachment")).toHaveLength(2);
  for (const value of [
    "MODEL-ONLY",
    "/fixture",
    fileBytes.toString(),
    "transcriptMessage",
    "historyAttachments",
  ])
    expect(original).not.toContain(value);
  const { progress, identity } = archiveView(f);
  const { event, sequence } = journalEvents(f.root, f.id, undefined, f.cursors[0]).next().value!;
  const live = foldHistoryEvent(createFoldState(f.id), { event, ordinal: sequence });
  expect(row.attachmentRefs).toEqual(live.attachmentRefs);
  expect(row.ops).toEqual(live.ops);
  // The file is structurally valid even after changing a non-prefix digest byte.
  // Only the archive chain can detect that mutation.
  const altered = sha256.slice(0, -1) + (sha256.endsWith("0") ? "1" : "0");
  fs.writeFileSync(f.archive, original.replace(sha256, altered));
  expect(() => archiveView(f)).toThrow(HistoryArchiveError);
  const [ref] = row.attachmentRefs;
  for (const invalid of [
    [],
    [ref, ref],
    [{ ...ref, turnId: "wrong" }],
    [{ ...ref, itemId: "wrong" }],
    [{ ...ref, text: "private" }],
    ...[
      { leaf: "../private" },
      { name: "other" },
      { attachmentId: attachment.attachmentId.replace("11111111-", "22222222-") },
      { size: 1 },
      { sha256: "b".repeat(64) },
      { path: "/fixture" },
    ].map((fields) => [{ ...ref, file: { ...attachment, ...fields } }]),
  ]) {
    row.attachmentRefs = invalid;
    fs.writeFileSync(
      f.archive,
      records
        .map((record) => JSON.stringify(record) + "\n")
        .join("")
        .padEnd(progress.bytes, " "),
    );
    const batches: unknown[] = [];
    expect(() =>
      readHistoryArchive({
        directory: f.directory,
        sessionId: f.id,
        identity,
        progress,
        floor: progress.through,
        apply: (batch) => batches.push(batch),
      }),
    ).toThrow(HistoryArchiveError);
    expect(batches).toEqual([]);
  }
  fs.writeFileSync(f.archive, original);
  expect(archiveView(f).read.batches).toBe(1);
});

test("sealed ranges are archived early, retried in order and survive faults and restarts", () => {
  const f = fixture();
  prefix(f);
  const sealedPrefix = f.cursors.at(-1)!;
  expect(archiveStatus(f)).toMatchObject({ status: "ok", batches: 0 });

  // First segmentation: the anchor is sealed, archived and committed by this same append.
  f.append(bulk(f.runId, "", "\ud83d"));
  let stored = f.manifest();
  expect(stored.anchor.retained).toBe(true);
  expect(stored.archive.through).toEqual(stored.anchor.end);
  // The event that caused the segmentation is not archived ahead of its segment.
  expect(stored.archive.through.sequence).toBe(sequenceOf(sealedPrefix));
  expect(stored.archive).toMatchObject({ sections: 1, start: stored.floor });
  expect(fs.statSync(f.archive).size).toBe(stored.archive.bytes);
  // A 6 MiB result and every hidden body are bounded or absent in the archive.
  expect(stored.archive.bytes).toBeLessThan(512 * 1024);
  expect(f.writer.historyArchiveDeferred).toBeUndefined();
  for (const bytes of journalBytes(f))
    for (const secret of SECRETS) expect(bytes.includes(Buffer.from(secret))).toBe(false);

  // Nothing was retired: a restore replays no archived operation and the
  // sealed prefix is projected once, from the journal that still has it.
  const overlap = restored(f);
  expect(overlap.restore).toMatchObject({ status: "ok", batches: 0 });
  expect(overlap.restore.floor.sequence).toBe(0);
  expectSameView(overlap, direct(f));
  // The archive itself already equals a direct fold of exactly that prefix.
  let archived = archiveView(f);
  expectSameView(
    { snapshot: archived.snapshot, state: parseFoldState(archived.read.foldState) },
    direct(f, stored.archive.through.sequence),
  );
  // The normal journal keeps the complete detail of the large result.
  const big = [...journalEvents(f.root, f.id)].find(
    ({ event }) => event.type === "tool_result" && event.result.id === "call-big",
  )!;
  expect((big.event as any).result.result).toHaveLength(6 * 1024 * 1024);

  // A failed early archive is deferred, not fatal, and retried by plain appends.
  const denied = denyArchive(f);
  try {
    f.append(bulk(f.runId, "\ude00", ""));
    expect(f.writer.historyArchiveDeferred).toBeDefined();
    f.append({ type: "text_delta", text: " still denied", runId: f.runId });
    f.append(bulk(f.runId));
  } finally {
    denied.mockRestore();
  }
  stored = f.manifest();
  expect(stored.segments).toHaveLength(3);
  expect(stored.archive.through).toEqual(stored.anchor.end);
  f.append({ type: "text_delta", text: " first retry", runId: f.runId });
  expect(f.manifest().segments).toHaveLength(3);
  expect(f.manifest().archive).toMatchObject({ sections: 2, through: stored.segments[0].end });
  f.append({ type: "text_delta", text: " second retry", runId: f.runId });
  expect(f.manifest().archive).toMatchObject({ sections: 3, through: stored.segments[1].end });
  expect(f.writer.historyArchiveDeferred).toBeUndefined();

  // The payload did not reach the disk: the manifest still names the old end
  // and the unfinished tail is neither trusted by a reader nor kept by a retry.
  const committed = f.manifest().archive;
  const archiveInode = fs.statSync(f.archive).ino;
  const manifestInode = fs.statSync(join(f.directory, MANIFEST)).ino;
  const sync = fs.fsyncSync;
  let failing = archiveInode;
  let failures = 0;
  const hook = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    if (failing && fs.fstatSync(fd).ino === failing) {
      failures++;
      throw new Error("archive flush failed");
    }
    return sync(fd);
  });
  try {
    f.append(bulk(f.runId));
    expect(failures).toBe(1);
    expect(f.manifest().archive).toEqual(committed);
    expect(fs.statSync(f.archive).size).toBeGreaterThan(committed.bytes);
    expect(archiveView(f).read.sections).toBe(3);
    // The manifest commit fails after the payload is durable.
    failing = manifestInode;
    const late = f.append({ type: "text_delta", text: " commit failed", runId: f.runId });
    expect(failures).toBe(2);
    expect(readOutputJournal(f.root, f.id, { after: late, through: late }).complete).toBe(true);
    failing = 0;
    // A restarted writer resumes from the last committed checkpoint.
    f.restart();
    f.append({ type: "text_delta", text: " after restart", runId: f.runId });
  } finally {
    hook.mockRestore();
  }
  stored = f.manifest();
  expect(stored.segments).toHaveLength(4);
  expect(stored.archive).toMatchObject({ sections: 4, through: stored.segments[2].end });
  expect(fs.statSync(f.archive).size).toBe(stored.archive.bytes);
  expect(f.segmentFiles()).toHaveLength(4);

  // Late events for work that began in the sealed prefix.
  f.append({
    type: "tool_result",
    result: { id: "call-open", toolName: "Bash", result: "late result" },
    runId: f.runId,
  });
  f.append({ type: "text_delta", text: " child tail", runId: f.runId, agentId: "agent-a" });
  archived = archiveView(f);
  expect(archived.read).toMatchObject({ sections: 4 });
  const boundary = f.inputs.findLast((input) => input.ordinal <= stored.archive.through.sequence)!;
  expect(boundary.ordinal).toBe(stored.archive.through.sequence);
  expectSameView(
    { snapshot: archived.snapshot, state: parseFoldState(archived.read.foldState) },
    direct(f, boundary.ordinal),
  );
  // Archive to a sealed boundary, then the journal after it: nothing twice.
  expectSameView(
    continueFromJournal(
      f,
      archived.snapshot,
      archived.read.foldState,
      f.cursors[f.inputs.indexOf(boundary)]!,
    ),
    direct(f),
  );
  // Three sealed 11 MiB deltas of one item: its text stays one bounded preview.
  const texts = fs.readFileSync(f.archive, "utf8");
  expect(texts.split("é".repeat(1024)).length).toBeLessThan(40);
  expect(stored.archive.bytes).toBeLessThan(1024 * 1024);

  // Another Session or journal identity cannot adopt these bytes.
  const { progress, identity } = archived;
  const read = (changes: Partial<Parameters<typeof readHistoryArchive>[0]>) => () =>
    readHistoryArchive({
      directory: f.directory,
      sessionId: f.id,
      identity,
      progress,
      floor: progress.through,
      apply: () => {},
      ...changes,
    });
  expect(read({})).not.toThrow();
  expect(read({ sessionId: "another-session" })).toThrow(HistoryArchiveError);
  expect(read({ identity: "a".repeat(64) })).toThrow(HistoryArchiveError);
  expect(read({ floor: { ...progress.through, hash: "b".repeat(64) } })).toThrow(
    HistoryArchiveError,
  );
  // A consumer failure is the consumer's, not a verdict on the archive.
  expect(
    read({
      apply: () => {
        throw new RangeError("index rejected the batch");
      },
    }),
  ).toThrow(RangeError);
});

test("retention waits for the archive, then the retired prefix restores exactly", () => {
  const f = fixture();
  prefix(f);
  const directoryBytes = () =>
    fs
      .readdirSync(f.directory)
      .filter((name) => name.startsWith("output-"))
      .reduce((sum, name) => sum + fs.statSync(join(f.directory, name)).size, 0);

  // Every archive attempt fails while the journal fills its whole budget.
  const denied = denyArchive(f);
  let refused: unknown;
  try {
    for (let index = 0; index < 30 && !refused; index++) {
      try {
        f.append(bulk(f.runId, index ? "" : "😀"));
      } catch (error) {
        refused = error;
      }
    }
    expect(String(refused)).toContain("archive denied");
    const stuck = f.manifest();
    const files = f.segmentFiles().sort();
    const watermark = fs.readFileSync(join(f.directory, "output-journal-head.json"));
    expect(stuck.archive).toBeUndefined();
    expect(stuck.anchor.retained).toBe(true);
    expect(stuck.floor.sequence).toBe(0);
    expect(stuck.segments).toHaveLength(16);
    expect(files).toHaveLength(16);
    // Retrying neither moves the floor nor strands another segment file.
    for (let attempt = 0; attempt < 2; attempt++)
      expect(() => f.writer.append(bulk(f.runId) as StreamEvent)).toThrow("archive denied");
    expect(f.manifest()).toEqual(stuck);
    expect(f.segmentFiles().sort()).toEqual(files);
    expect(fs.readFileSync(join(f.directory, "output-journal-head.json"))).toEqual(watermark);
    expect(directoryBytes()).toBeLessThan(256 * 1024 * 1024);
    expect(fs.existsSync(f.archive)).toBe(false);
    // The old prefix is still exactly readable and an append that fits still works.
    const old = readOutputJournal(f.root, f.id, { after: f.cursors[0], through: f.cursors[1] });
    expect(old).toMatchObject({ status: "ok", complete: true });
    f.append({ type: "text_delta", text: " fits", runId: f.runId });
  } finally {
    denied.mockRestore();
  }

  // A resumed early archive covers the anchor, but not the first segment.
  // Both lose their originals on the next rotation. Even with a valid last
  // checkpoint the writer must reject a same-inode, same-length edit.
  f.append({ type: "text_delta", runId: f.runId, text: " retry anchor" });
  const early = f.manifest();
  expect(early.archive.through).toEqual(early.anchor.end);
  expect(early.floor.sequence).toBe(0);
  const originalAnchor = fs.readFileSync(f.archive);
  const archiveInode = fs.statSync(f.archive).ino;
  const byte = (offset: number, value: number) => {
    const fd = fs.openSync(f.archive, "r+");
    try {
      fs.writeSync(fd, Buffer.from([value]), 0, 1, offset);
    } finally {
      fs.closeSync(fd);
    }
  };
  const edit = originalAnchor.indexOf("placeholder request");
  expect(edit).toBeGreaterThan(0);
  byte(edit, originalAnchor[edit]! ^ 1);
  expect(fs.statSync(f.archive)).toMatchObject({ ino: archiveInode, size: originalAnchor.length });
  f.restart();
  const assertRefused = () => {
    const manifest = f.manifest();
    const names = f.segmentFiles().sort();
    const paths = [
      MANIFEST,
      "output-journal-head.json",
      "output-journal.jsonl",
      manifest.segments[0].name,
    ].map((name) => join(f.directory, name));
    const digest = () =>
      paths.map((path) => createHash("sha256").update(fs.readFileSync(path)).digest("hex"));
    const before = digest();
    expect(() => f.writer.append(bulk(f.runId) as StreamEvent)).toThrow("archive");
    expect(f.manifest()).toEqual(manifest);
    expect(f.segmentFiles().sort()).toEqual(names);
    expect(digest()).toEqual(before);
    if (!manifest.floor.sequence)
      expect(
        readOutputJournal(f.root, f.id, { after: f.cursors[0], through: f.cursors[1] }),
      ).toMatchObject({ status: "ok", complete: true });
  };
  assertRefused();
  byte(edit, originalAnchor[edit]!);
  // A late archive attempt must itself be verified after its flush.
  const syncArchive = fs.fsyncSync;
  let damagedTail = false;
  const damagedFlush = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    syncArchive(fd);
    if (damagedTail || fs.fstatSync(fd).ino !== archiveInode) return;
    damagedTail = true;
    byte(originalAnchor.length + 2, 0x21);
  });
  try {
    assertRefused();
    expect(damagedTail).toBe(true);
  } finally {
    damagedFlush.mockRestore();
  }

  // Healed: the same append archives what its eviction needs, then evicts.
  const started = performance.now();
  f.append(bulk(f.runId));
  const requiredMs = performance.now() - started;
  let stored = f.manifest();
  expect(stored.anchor.retained).toBe(false);
  expect(stored.floor.sequence).toBeGreaterThan(0);
  expect(stored.archive.through.sequence).toBeGreaterThanOrEqual(stored.floor.sequence);
  expect(archiveStatus(f)).toMatchObject({ status: "ok", floor: stored.floor });

  // Catch up to all sealed segments. Simulate a crash just after the last
  // early manifest commit, then change a byte far from that last checkpoint.
  const catchUp = () => f.append({ type: "text_delta", text: " catch up", runId: f.runId });
  for (let i = 0; i < stored.segments.length - 3; i++) catchUp();
  const manifestInode = fs.statSync(join(f.directory, MANIFEST)).ino;
  const crash = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    syncArchive(fd);
    if (fs.fstatSync(fd).ino === manifestInode) throw new Error("after manifest flush");
  });
  try {
    catchUp();
    expect(String(f.writer.historyArchiveDeferred)).toContain("after manifest flush");
  } finally {
    crash.mockRestore();
  }
  f.restart();
  stored = f.manifest();
  const proofs: HistoryArchiveProgress["retained"] = stored.archive.retained;
  expect(proofs).toHaveLength(stored.segments.length - 1);
  expect(proofs[0]!.from).toEqual(stored.floor);
  expect(proofs.at(-1)!.through).toEqual(stored.segments.at(-1).start);
  expect(fs.statSync(join(f.directory, MANIFEST)).size).toBe(32768);
  const covered = fs.readFileSync(f.archive);
  const start = proofs[0]!.offset,
    end = proofs[1]!.offset;
  const section = covered.subarray(start, end);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeLessThan(stored.archive.checkpoint.offset);
  const read = fs.readSync;
  for (const field of ['"totalLength":', '"events":']) {
    const index = section.indexOf(field);
    expect(index).toBeGreaterThan(0);
    const offset = start + index + field.length;
    byte(offset, covered[offset] === 0x31 ? 0x32 : 0x31);
    let bytesRead = 0;
    const seen = spyOn(fs, "readSync").mockImplementation(((...args: any[]) => {
      const n = (read as any)(...args);
      if (fs.fstatSync(args[0]).ino === archiveInode) {
        expect(args[4]).toBe(start + bytesRead);
        bytesRead += n;
        expect(start + bytesRead).toBeLessThanOrEqual(end);
      }
      return n;
    }) as typeof fs.readSync);
    try {
      assertRefused();
      expect(bytesRead).toBe(end - start);
    } finally {
      seen.mockRestore();
    }
    byte(offset, covered[offset]!);
  }

  // A restarted writer keeps archiving, and now real segments are deleted.
  f.restart();
  const first = stored.segments[0].name;
  f.append(bulk(f.runId));
  f.append(bulk(f.runId));
  stored = f.manifest();
  expect(stored.archive.retained).toHaveLength(stored.segments.length - 1);
  expect(stored.archive.retained[0]).toEqual(proofs[2]);
  expect(fs.existsSync(join(f.directory, first))).toBe(false);
  expect(stored.segments.some((segment: any) => segment.name === first)).toBe(false);
  expect(f.segmentFiles()).toHaveLength(stored.segments.length);
  expect(stored.archive.through.sequence).toBeGreaterThanOrEqual(stored.floor.sequence);
  expect(directoryBytes()).toBeLessThan(256 * 1024 * 1024);
  expect(
    readOutputJournal(f.root, f.id, { after: f.cursors[0], through: f.cursors[1] }),
  ).toMatchObject({ status: "incomplete", reason: "retention_expired" });

  // Events for items whose beginning now exists only in the archive: a text
  // increment, a tool result, and a tombstone revoking an archived request.
  for (const event of [
    { type: "text_delta", text: " live tail 😀", runId: f.runId },
    {
      type: "tool_result",
      result: { id: "call-open", toolName: "Bash", result: "late result" },
      runId: f.runId,
    },
    { type: "tombstone", messageId: "mc", runId: f.runId, agentId: "agent-a" },
    { type: "text_delta", text: "child retry", runId: f.runId, agentId: "agent-a" },
    { type: "agent_end", agentId: "agent-a", description: "task", result: "done", runId: f.runId },
    { type: "turn_complete", reason: "completed", runId: f.runId },
  ])
    f.append(event);
  stored = f.manifest();
  const staged = join(f.root, ".code-shell", "attachments", f.id);
  fs.mkdirSync(staged, { recursive: true });
  fs.writeFileSync(join(staged, attachment.leaf), fileBytes);
  const rebuilt = new Map<string, typeof attachment>();
  const rebuild = () => {
    rebuilt.clear();
    const status = restoreOutputHistoryArchive(f.root, f.id, ({ attachmentRefs }) => {
      for (const { turnId, itemId, file } of attachmentRefs)
        rebuilt.set(JSON.stringify([turnId, itemId, file.attachmentId]), file);
    });
    expect(status.status).toBe("ok");
    expect(rebuilt.size).toBe(1);
    const record = rebuilt.get(JSON.stringify([f.runId, "attached", attachment.attachmentId]))!;
    expect(record).toEqual(attachment);
    const bytes = fs.readFileSync(join(staged, record.leaf));
    return (
      bytes.length === record.size &&
      createHash("sha256").update(bytes).digest("hex") === record.sha256
    );
  };
  expect(rebuild()).toBe(true);
  fs.writeFileSync(join(staged, attachment.leaf), Buffer.alloc(fileBytes.length));
  expect(rebuild()).toBe(false);
  const expected = direct(f);
  const readStarted = performance.now();
  const actual = restored(f);
  const restoreMs = performance.now() - readStarted;
  expect(actual.restore.floor).toEqual(stored.floor);
  expect(actual.restore.archivedThrough).toBe(stored.archive.retained[0].offset);
  expect(actual.restore.archivedThrough).toBeLessThan(actual.restore.bytes);
  expect(actual.restore.batches).toBeGreaterThan(0);
  expectSameView(actual, expected);
  const streamed = Object.values(expected.snapshot.items[f.runId]!).find(
    (item: any) => item.type === "agentMessage" && item.text.truncated,
  ) as any;
  let streamedBytes = 0;
  let streamedUnits = 0;
  for (const { event } of f.inputs.slice(
    f.inputs.findIndex((i) => (i.event as any).messageId === "m3"),
  ))
    if (event.type === "text_delta" && !(event as any).agentId) {
      streamedUnits += event.text.length;
      streamedBytes += event.text.length * 3;
    }
  // Split and whole pairs are four bytes, every other unit of this fixture is not three.
  expect(streamed.text.utf16Length).toBe(streamedUnits);
  expect(streamed.text.totalLength).toBeLessThan(streamedBytes);
  expect(streamed.text.totalLength).toBe(
    Buffer.byteLength(
      f.inputs
        .map(({ event }) =>
          event.type === "text_delta" && !(event as any).agentId ? event.text : "",
        )
        .slice(f.inputs.findIndex((i) => (i.event as any).messageId === "m3"))
        .join(""),
    ),
  );
  expect(Buffer.byteLength(streamed.text.text)).toBeLessThanOrEqual(sessionItemLimits.largeField);
  expect(actual.snapshot.removed).toHaveLength(expected.snapshot.removed.length);
  expect(
    actual.snapshot.removed.some((entry) => entry.removedOrdinal > stored.floor.sequence),
  ).toBe(true);

  // Synthetic fixture measurements, printed for the acceptance record.
  const scratch = fs.mkdtempSync(join(tmpdir(), "codeshell-archive-bench-"));
  directories.push(scratch);
  const state = JSON.parse(fs.readFileSync(join(f.directory, "state.json"), "utf8"));
  const anchorPath = join(f.directory, "output-journal.jsonl");
  const anchor = fs.openSync(anchorPath, "r");
  let foldMs: number;
  let rangeBytes: number;
  try {
    const output = new SegmentedOutputFile(
      anchor,
      f.directory,
      anchorPath,
      fs.readFileSync(anchorPath).indexOf(10) + 1,
      state.outputJournalStorage,
      state.outputJournalStorage.identity,
    );
    try {
      const sealed = output.manifest.segments.filter((segment) => segment.end).slice(0, 4);
      rangeBytes = sealed.at(-1)!.end!.offset - sealed[0]!.start.offset;
      const before = performance.now();
      appendHistoryArchive({
        directory: scratch,
        sessionId: f.id,
        identity: state.outputJournalStorage.identity,
        output,
        ranges: sealed.map((segment) => ({ from: segment.start, through: segment.end! })),
      });
      foldMs = performance.now() - before;
    } finally {
      output.close();
    }
  } finally {
    fs.closeSync(anchor);
  }
  console.log(
    `[history-archive] ${JSON.stringify({
      eventBytesAppended: f.inputs.reduce(
        (sum, { event }) => sum + Buffer.byteLength(JSON.stringify(event)),
        0,
      ),
      retainedJournalBytes: directoryBytes(),
      archiveBytes: stored.archive.bytes,
      archiveSections: stored.archive.sections,
      verifiedRetirementBytes: end - start,
      retainedProofs: stored.archive.retained.length,
      manifestUsedBytes: Buffer.byteLength(
        fs.readFileSync(join(f.directory, MANIFEST), "utf8").trimEnd(),
      ),
      archivedThrough: actual.restore.archivedThrough,
      restoredBatches: actual.restore.batches,
      appendWithRequiredArchiveMs: Math.round(requiredMs),
      restoreAndRetainedSuffixFoldMs: Math.round(restoreMs),
      fourSealedRangesBytes: rangeBytes,
      fourSealedRangesArchiveMs: Math.round(foldMs),
    })}`,
  );
  expect(stored.archive.bytes).toBeLessThan(2 * 1024 * 1024);

  // A damaged, replaced, truncated or foreign archive is never accepted.
  const original = fs.readFileSync(f.archive);
  const committed = stored.archive;
  const healthy = archiveStatus(f);
  expect(healthy).toMatchObject({ status: "ok", batches: actual.restore.batches });
  const rejected = (status: "damaged" | "gap") => {
    const restore = archiveStatus(f);
    expect(restore.status).toBe(status);
    expect(restore).not.toHaveProperty("foldState");
  };
  const rewrite = (bytes: Buffer) => {
    const fd = fs.openSync(f.archive, "r+");
    try {
      fs.ftruncateSync(fd, 0);
      fs.writeSync(fd, bytes, 0, bytes.length, 0);
    } finally {
      fs.closeSync(fd);
    }
  };
  for (const offset of [0, 40, Math.floor(committed.bytes / 2), committed.bytes - 3]) {
    const changed = Buffer.from(original);
    changed[offset] = changed[offset] === 0x41 ? 0x42 : 0x41;
    rewrite(changed);
    rejected("damaged");
  }
  // Dropping one whole record keeps every line well formed and still fails.
  const records = original.subarray(0, committed.bytes).toString("utf8").split("\n");
  records.splice(
    records.findIndex((line) => line.startsWith('{"kind":"ops"')),
    1,
  );
  rewrite(Buffer.from(records.join("\n")));
  rejected("damaged");
  rewrite(original.subarray(0, committed.bytes - 1));
  rejected("damaged");
  // A truncated committed archive also stops the next eviction, before any file changes.
  const segments = f.segmentFiles().sort();
  expect(() => f.writer.append(bulk(f.runId) as StreamEvent)).toThrow(/archive/i);
  expect(f.manifest()).toEqual(stored);
  expect(f.segmentFiles().sort()).toEqual(segments);
  rewrite(original);
  expect(archiveStatus(f)).toEqual(healthy);
  fs.renameSync(f.archive, f.archive + ".old");
  rejected("damaged");
  fs.copyFileSync(f.archive + ".old", f.archive);
  rejected("damaged");
  fs.rmSync(f.archive);
  fs.symlinkSync(f.archive + ".old", f.archive);
  rejected("damaged");
  fs.rmSync(f.archive);
  fs.renameSync(f.archive + ".old", f.archive);
  expect(archiveStatus(f)).toEqual(healthy);

  // A retired prefix with no archive record is a gap, never an empty history.
  const manifestPath = join(f.directory, MANIFEST);
  const manifestBytes = fs.readFileSync(manifestPath);
  const { archive: _archive, ...bare } = stored;
  const data = Buffer.from(
    JSON.stringify({
      manifest: bare,
      sha256: createHash("sha256").update(JSON.stringify(bare)).digest("hex"),
    }),
  );
  const block = Buffer.alloc(32768, 0x20);
  data.copy(block);
  fs.writeFileSync(manifestPath, block);
  rejected("gap");
  fs.writeFileSync(manifestPath, manifestBytes);
  expect(archiveStatus(f)).toEqual(healthy);
  // The writer continues on the repaired files and evicts again.
  f.restart();
  f.append(bulk(f.runId));
  expect(f.manifest().floor.sequence).toBeGreaterThan(stored.floor.sequence);
  expect(archiveStatus(f)).toMatchObject({ status: "ok", floor: f.manifest().floor });
});
