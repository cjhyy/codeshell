/** One physical run. The matrix uses the same frame layout with small bodies. */
import { expect } from "bun:test";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  readOutputJournal,
  SessionOutputJournal,
} from "../../../packages/core/src/session/output-journal.js";
import { redactEventForJournal } from "../../../packages/core/src/session/item-fold/index.js";
import { SessionManager } from "../../../packages/core/src/session/session-manager.js";
import { expectRetiredProjection } from "./projection-check.js";
import { foldLive, normalize } from "./replay-cases.js";
import { ReplayIndex } from "./replay-index.js";
import {
  journalEvents,
  journalCarries,
  restoreArchiveFile,
  writeArchive,
} from "./replay-journal.js";
import { ReplayClient, recover } from "./replay-recovery.js";
import { rotationScenario } from "./scenarios.js";
import { verifyScenario, type Scenario } from "./scenario-source.js";

export function physicalRotation(dir: string, compact: Scenario) {
  const entry = rotationScenario(true);
  verifyScenario(entry);
  expect(entry.trigger).toEqual(compact.trigger);
  expect(entry.sample.frames.map((f) => f.source)).toEqual(
    compact.sample.frames.map((f) => f.source),
  );
  const {
    sample,
    trigger: { after },
  } = entry;
  const { sessionId, frames } = sample;
  const root = join(dir, "sessions");
  const manager = new SessionManager(root);
  const session = manager.create(dir, "fixture", "openai", sessionId);
  const owner = frames[0]!.event.runId!;
  manager.startSessionRun(session.state, owner);
  const writer = new SessionOutputJournal(root, sessionId, owner);
  const manifest = () =>
    JSON.parse(readFileSync(join(root, sessionId, "output-journal-segments.json"), "utf8"))
      .manifest;
  const archive = join(dir, "history-archive.jsonl");
  const path = join(dir, "index.sqlite");
  const append = (start: number, end: number) =>
    frames.slice(start, end).map((frame) => {
      if (!journalCarries(frame) || frame.event.runId !== owner)
        throw new Error("Unexpected pressure input");
      return writer.append(redactEventForJournal(frame.event));
    });

  // Seal the first segment with the next whole event. Read its actual cursor,
  // not the case ordinal (each 6 MiB body occupies many physical frames).
  const cursors = append(0, after + 1);
  const first = manifest().segments[0];
  const retired = join(root, sessionId, first.name);
  expect(existsSync(retired)).toBe(true);
  expect(manifest().floor.sequence).toBe(0);
  const head = [...journalEvents(root, sessionId, undefined, cursors[after - 1])];
  expect(head).toHaveLength(after);
  expect(head.map((frame) => frame.cursor)).toEqual(cursors.slice(0, after));
  const sequence = head.at(-1)!.sequence;
  expect(sequence).toBeGreaterThan(after);
  expect(first.end.sequence).toBe(sequence);
  writeArchive(archive, sample, head, after);
  expect(statSync(archive).size).toBeLessThan(128 * 1024);
  const old = { after: cursors[0], through: cursors[1] };
  const readable = readOutputJournal(root, sessionId, old);
  expect(readable).toMatchObject({ status: "ok", complete: true });
  expect(readable.frames).toHaveLength(1);
  expect(readable.coverageIdentity).toBeDefined();

  const live = foldLive(sample).view;
  const index = ReplayIndex.open(path);
  try {
    index.project(sessionId, frames.slice(0, after));
    const client = ReplayClient.from(index, sessionId);
    const pending = client.snapshot.items.id2!.id5!;
    expect(pending).toMatchObject({ ordinal: 7, status: "inProgress" });
    cursors.push(...append(after + 1, frames.length));
    expect(manifest().floor.sequence).toBe(sequence);
    expect(manifest().anchor.retained).toBe(false);
    expect(existsSync(retired)).toBe(false);
    expect(readOutputJournal(root, sessionId, old)).toMatchObject({
      status: "incomplete",
      reason: "retention_expired",
      complete: false,
      frames: [],
    });
    const retained = readOutputJournal(root, sessionId, { retainedStart: true, maxFrames: 1 });
    expect(retained).toMatchObject({
      status: "ok",
      historicalGap: true,
      from: cursors[after - 1],
      coverageIdentity: readable.coverageIdentity,
    });
    expect(retained.frames[0]?.sequence).toBe(sequence + 1);
    index.project(sessionId, frames.slice(after));
    expect(normalize(index.view(sessionId))).toEqual(normalize(live));
    const stats = recover(client, (since, limit) => index.changes(sessionId, since, limit), {
      limit: 1,
    });
    expect(stats.pages).toBeGreaterThan(1);
    expect(normalize(client.view())).toEqual(normalize(live));
  } finally {
    index.close();
  }
  rmSync(path);
  expect(existsSync(path)).toBe(false);
  const rebuilt = ReplayIndex.open(path);
  try {
    expect(rebuilt.turns(sessionId)).toEqual([]);
    const checkpoint = restoreArchiveFile(rebuilt, sessionId, archive)!;
    expect(checkpoint.through).toBe(after);
    expect(checkpoint.after).toBe(cursors[after - 1]);
    expect(rebuilt.snapshot(sessionId).items.id2!.id5).toMatchObject({
      status: "inProgress",
      ordinal: 7,
    });
    let ordinal = checkpoint.through;
    let previous = sequence;
    for (const { event, sequence: next, cursor } of journalEvents(
      root,
      sessionId,
      checkpoint.after,
    )) {
      // Use the disk event for projection. The case only checks provenance.
      if (!isDeepStrictEqual(event, frames[ordinal]?.event))
        throw new Error("Unexpected retained event");
      expect(cursor).toBe(cursors[ordinal]);
      expect(next).toBeGreaterThan(previous);
      previous = next;
      rebuilt.project(sessionId, [{ ordinal: ++ordinal, event }]);
    }
    expect(ordinal).toBe(frames.length);
    expect(rebuilt.watermark(sessionId)).toBe(ordinal);
    const view = rebuilt.view(sessionId);
    expect(normalize(view)).toEqual(normalize(live));
    const turn = view.turns[0]!;
    expect(turn.items[0]).toMatchObject({ itemId: "id3", text: { text: "Input" } });
    expect(turn.items.find((i) => i.itemId === "id4")).toMatchObject({
      result: { truncated: true, totalLength: 6 * 1024 * 1024, text: "P".repeat(65536) },
    });
    expect(turn.items.find((i) => i.itemId === "id5")).toMatchObject({
      ordinal: 7,
      status: "completed",
      result: { text: "Result" },
      updatedOrdinal: 26,
    });
    expect(turn.items.at(-1)).toMatchObject({ itemId: "id7", result: { text: "Result" } });
    expect(turn).toMatchObject({ endOrdinal: frames.length, status: "interrupted" });
  } finally {
    rebuilt.close();
  }
  expectRetiredProjection(join(dir, "production"), root, sample, after, cursors);
}
