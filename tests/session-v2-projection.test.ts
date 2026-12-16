/** §9.1, step 2. Only the first path has a journal. The second also admits FoldEvent supplements. */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foldHistoryEvent, readPublishedOutputStream } from "@cjhyy/code-shell-core/internal";
import type { StorageDatabase } from "@cjhyy/code-shell-core/internal/storage";
import {
  createFoldState,
  parseFoldState,
  serializeFoldState,
} from "@cjhyy/code-shell-core/session-v2";
import {
  deleteSessionHistory,
  HistoryBatch,
  openSessionHistoryDatabase,
  readProjectionState,
  writeProjectionState,
} from "../packages/host/src/services/session-history-store.js";
import { replayMatrix } from "./helpers/session-v2/projection-cases.js";
import {
  cursorPosition,
  expectProjection,
  expectStored,
  withHistoryIndex,
} from "./helpers/session-v2/projection-check.js";
import { foldLive, type ReplayCase } from "./helpers/session-v2/replay-cases.js";
import { expectSemantics } from "./helpers/session-v2/replay-expectations.js";
import { journalCarries, readJournal, writeJournal } from "./helpers/session-v2/replay-journal.js";
import { verifyScenario } from "./helpers/session-v2/scenario-source.js";

const { cases, recorded, scenarios, inputs } = replayMatrix();

function isolated(check: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "session-projection-"));
  try {
    check(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the five missing producers are explicit, separate from journalled supplements", () => {
  expect(recorded).toHaveLength(24);
  expect(recorded.flatMap((sample) => sample.frames)).toHaveLength(586);
  expect(Object.keys(scenarios)).toHaveLength(28);
  for (const scenario of Object.values(scenarios)) verifyScenario(scenario);
  expect(inputs).toHaveLength(40);
  expect(inputs.flatMap((sample) => sample.frames)).toHaveLength(792);
  expect(cases).toHaveLength(42);
  const frames = cases.flatMap((sample) => sample.frames);
  expect(frames).toHaveLength(802);
  expect(frames.filter(journalCarries)).toHaveLength(790);
  const missing: Record<string, number> = {};
  for (const frame of frames) {
    if (journalCarries(frame)) continue;
    expect(frame.origin).toBe("supplement");
    expect(frame.note?.trim()).toBeTruthy();
    const type = frame.event.type;
    missing[type] = (missing[type] ?? 0) + 1;
  }
  expect(missing).toEqual({
    approval_requested: 2,
    approval_resolved: 2,
    question_closed: 1,
    background_work_started: 6,
    background_work_updated: 1,
  });
});

function publishedCase(root: string, sample: ReplayCase) {
  mkdirSync(root);
  writeJournal(root, sample);
  const journal = readJournal(root, sample.sessionId);
  const sources = sample.frames.filter(journalCarries);
  expect(journal).toHaveLength(sources.length);
  const positions = journal.map(({ cursor }) => cursorPosition(cursor));
  const frames = journal.map(({ event, sequence }, i) => {
    const source = sources[i]!;
    expect(event, `${source.origin} frame ${source.ordinal}`).toStrictEqual(source.event);
    expect(positions[i]!.sequence).toBe(sequence);
    expect(sequence).toBeGreaterThan(journal[i - 1]?.sequence ?? 0);
    return { ...source, event, ordinal: sequence };
  });
  // The production stream must deliver the same events, including run and Host ownership.
  let delivered = 0;
  const fragmented: string[] = [];
  const stream = readPublishedOutputStream(root, sample.sessionId, {}, (entry) => {
    const { event } = journal[delivered]!;
    expect(entry.event).toStrictEqual(event);
    expect(entry.runId).toBe(event.runId);
    expect(entry.producer).toEqual(
      event.runId === undefined ? { kind: "host", id: "replay" } : undefined,
    );
    expect(entry.through).toEqual(positions[delivered]!);
    if (delivered) expect(entry.from).toEqual(positions[delivered - 1]!);
    if (entry.through.sequence > entry.from.sequence + 1) fragmented.push(event.type);
    delivered++;
  });
  expect(stream).toMatchObject({ status: "ok", complete: true, events: frames.length });
  expect(delivered).toBe(frames.length);
  const split = sample.name === "room-long" || sample.name === "supplement";
  expect(fragmented).toEqual(split ? ["tool_result"] : []);
  return { disk: { ...sample, frames }, positions };
}

function checkJournal(dir: string, sample: ReplayCase) {
  const root = join(dir, "sessions");
  const { disk, positions } = publishedCase(root, sample);
  const live = foldLive(disk);
  const head = positions.at(-1)!;
  const count = disk.frames.length;
  let committed = 0;
  function checkPrefix(reader: StorageDatabase) {
    const state = readProjectionState(reader, sample.sessionId);
    // Creating the base and confirming the identity don't advance the watermark.
    if (!state || state.position.sequence === (positions[committed - 1]?.sequence ?? 0)) return;
    const position = positions[committed]!;
    expect(state.position).toEqual(position);
    committed++;
    expectStored(
      reader,
      foldLive(disk, committed),
      position.sequence,
      `journal through ${position.sequence}`,
    );
  }
  const project = (name: string, batchEvents: number, afterCommit?: typeof checkPrefix) =>
    withHistoryIndex(
      join(dir, name),
      root,
      (index, db) => expectProjection(index, db, live, head),
      {
        batchEvents,
        afterCommit,
      },
    );

  const { result, view } = project("original", 1, checkPrefix);
  expect(committed).toBe(count);
  expectSemantics(disk, view);
  expect(result).toMatchObject({
    rebuilt: true,
    events: count,
    batches: count,
    archiveBatches: 0,
    archivedThrough: 0,
    floor: { sequence: 0 },
  });
  expect(result.bytesRead).toBe(head.offset - result.floor.offset);
  const reopened = project("original", 1);
  expect(reopened.result).toEqual({
    ...result,
    rebuilt: false,
    events: 0,
    batches: 0,
    bytesRead: 0,
  });
  const rebuilt = project("empty", count);
  expect(rebuilt.result).toEqual({ ...result, batches: 1 });
}

/** A logical checkpoint only. There is no physical span, journal hash or usable cursor. */
function writeBatch(db: StorageDatabase, sample: ReplayCase, start: number, end: number) {
  const { sessionId, frames } = sample;
  const saved = readProjectionState(db, sessionId);
  expect(saved?.position.sequence ?? 0).toBe(start);
  const state = saved ? parseFoldState(saved.foldState, sessionId) : createFoldState(sessionId);
  const batch = new HistoryBatch(db, sessionId);
  for (const frame of frames.slice(start, end)) {
    const { ops, attachmentRefs } = foldHistoryEvent(state, frame);
    batch.apply(ops, attachmentRefs);
  }
  batch.write();
  writeProjectionState(db, sessionId, {
    incarnation: "batch-only",
    archivedThrough: 0,
    position: { sequence: frames[end - 1]!.ordinal, offset: 0, hash: "" },
    foldState: serializeFoldState(state),
  });
}

function checkBatches(db: StorageDatabase, sample: ReplayCase) {
  const { sessionId, frames } = sample;
  const n = frames.length;
  const live = foldLive(sample);
  for (let k = 1; k <= n; k++) {
    writeBatch(db, sample, k - 1, k);
    expectStored(db, foldLive(sample, k), k, `one event at a time through ${k}`);
  }
  // Each split starts empty. Its first k events are written in ONE HistoryBatch.
  for (let k = 0; k < n; k++) {
    deleteSessionHistory(db, sessionId);
    if (k) {
      writeBatch(db, sample, 0, k);
      expectStored(db, foldLive(sample, k), k, `first batch through ${k}`);
    }
    writeBatch(db, sample, k, n);
    expectStored(db, live, n, k ? `resumed after ${k}` : "single batch");
  }
}

for (const sample of cases) {
  test(`${sample.name} — published journal, reopen and fresh rebuild`, () =>
    isolated((dir) => checkJournal(dir, sample)));
  test(`${sample.name} — HistoryBatch without a journal, every prefix and split`, () =>
    isolated((dir) => {
      const db = openSessionHistoryDatabase(dir);
      try {
        db.transaction(() => checkBatches(db, sample));
      } finally {
        db.close();
      }
    }));
}
