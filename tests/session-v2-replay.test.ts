/**
 * Plan §9.1 for step 1: one event sequence gives the same turns, items, order
 * and final state on four paths. Every recorded sample runs whole, and so does
 * the multi-block regression. See `tests/helpers/session-v2/` for the entry
 * points later batches reuse.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionV3 } from "../packages/core/src/protocol/session-v2.js";
import { sessionTurn } from "../packages/core/src/protocol/session-v3-items.js";
import type { FoldEvent } from "../packages/core/src/session/item-fold/index.js";
import {
  foldLive,
  multiBlockCase,
  normalize,
  recordedCases,
  recordedPool,
  syntheticCase,
  withSupplements,
  type ReplayCase,
  type ReplayView,
} from "./helpers/session-v2/replay-cases.js";
import { expectSemantics } from "./helpers/session-v2/replay-expectations.js";
import { ReplayIndex } from "./helpers/session-v2/replay-index.js";
import {
  carried,
  readJournal,
  rebuildIndex,
  writeArchive,
  writeJournal,
} from "./helpers/session-v2/replay-journal.js";
import { replayScenarios } from "./helpers/session-v2/scenarios.js";
import { ReplayClient, recover } from "./helpers/session-v2/replay-recovery.js";

const work = mkdtempSync(join(realpathSync(tmpdir()), "session-v2-replay-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** Events the journal cannot carry yet, injected by name, plus one fragmented result. */
function supplementCase(): ReplayCase {
  const run = { runId: "r" };
  const base = syntheticCase("supplement", [
    { type: "session_started", sessionId: "replay-session", promptTokens: 0, ...run },
    {
      type: "session_user_message",
      text: "Input",
      sessionId: "replay-session",
      clientMessageId: "c1",
      ...run,
    },
    {
      type: "tool_use_start",
      toolCall: {
        id: "t1",
        toolName: "Bash",
        args: { command: "echo sample" },
        presentation: "commandExecution",
      },
      ...run,
    },
    {
      type: "tool_result",
      result: { id: "t1", toolName: "Bash", result: "x".repeat(150_000) },
      ...run,
    },
    { type: "turn_complete", reason: "completed", text: "x", ...run },
  ] as FoldEvent[]);
  const note = "plan §13.4: the Host does not publish approval events yet";
  return withSupplements(base, [
    {
      after: 3,
      note,
      event: {
        type: "approval_requested",
        requestId: "a1",
        toolName: "Bash",
        action: "echo sample",
        toolCallId: "t1",
        ...run,
      },
    },
    {
      after: 3,
      note,
      event: {
        type: "approval_resolved",
        requestId: "a1",
        decision: "approved",
        decidedBy: { kind: "user", surface: "desktop" },
        ...run,
      },
    },
  ]);
}

const recorded = recordedCases();
// Unmodified scenes refer to the very same case (e.g. parallel and
// changes-update). Run the original matrix exactly once for each input.
const scenarios = replayScenarios(recorded);
const cases = [
  ...new Set([...recorded, ...Object.values(scenarios).map((entry) => entry.sample)]),
  multiBlockCase(),
  supplementCase(),
];
const same = (actual: ReplayView, expected: ReplayView) =>
  expect(normalize(actual)).toEqual(normalize(expected));

/** Deterministic cut points, so a failure names the same batches every run. */
function cuts(length: number, seed: number): number[] {
  const points = new Set<number>();
  let value = seed;
  for (let n = 0; n < Math.min(6, length - 1); n++) {
    value = (Math.imul(value, 1103515245) + 12345) >>> 0;
    points.add(1 + (value % (length - 1)));
  }
  return [...points].sort((a, b) => a - b);
}

test("the recorded pool passes its own validator and is replayed whole", () => {
  const pool = recordedPool();
  expect(pool).toHaveLength(24);
  expect(pool.reduce((sum, sample) => sum + sample.events.length, 0)).toBe(586);
  expect(recorded.map((sample) => sample.frames.map((frame) => frame.event))).toEqual(
    pool.map((sample) => sample.events),
  );
  expect(recorded.every((sample) => sample.frames.every((f) => f.origin === "recorded"))).toBe(
    true,
  );
});

describe.each(cases.map((sample, index) => [sample.name, sample, index] as const))(
  "%s",
  (_name, sample, index) => {
    const { sessionId, frames } = sample;
    const dir = join(work, String(index));
    mkdirSync(dir);
    const live = foldLive(sample);
    const prefix = (k: number) => join(dir, `prefix-${k}.sqlite`);
    /** One frame per batch, each in a freshly opened file: every legal cut point. */
    const prefixes = () => {
      if (existsSync(prefix(0))) return;
      ReplayIndex.open(prefix(0)).close();
      for (let k = 1; k <= frames.length; k++) {
        const index = ReplayIndex.fork(prefix(k - 1), prefix(k));
        index.project(sessionId, [frames[k - 1]!]);
        index.close();
      }
    };
    let scratchCount = 0;
    /** A private copy of the index as it was after `k` frames. */
    const fork = (k: number) =>
      ReplayIndex.fork(prefix(k), join(dir, `scratch-${scratchCount++}.sqlite`));
    const discard = (index: ReplayIndex) => {
      index.close();
      rmSync(index.path);
    };

    test("1 live: every event folded and applied as it arrives", () => {
      for (const turn of live.view.turns) {
        const { children, summary, ...row } = turn;
        sessionTurn.parse({ ...row, itemsView: "full" });
        sessionTurn.parse({ ...row, items: summary, itemsView: "summary" });
        for (const list of Object.values(children)) sessionTurn.parse({ ...row, items: list });
      }
      expectSemantics(sample, live.view);
    });

    test("2 history: any batching through SQLite and the stored fold state", () => {
      prefixes();
      for (let k = 0; k <= frames.length; k++) {
        const index = ReplayIndex.open(prefix(k));
        expect(index.watermark(sessionId)).toBe(k);
        same(index.view(sessionId), foldLive(sample, k).view);
        index.close();
      }
      // Two batches split at every point; k = 0 is the whole case in one batch.
      for (let k = 0; k < frames.length; k++) {
        const index = fork(k);
        index.project(sessionId, frames.slice(k));
        same(index.view(sessionId), live.view);
        discard(index);
      }
      for (const seed of [1, 2, 3]) {
        const index = fork(0);
        const points = [0, ...cuts(frames.length, seed + frames.length), frames.length];
        for (let n = 1; n < points.length; n++)
          index.project(sessionId, frames.slice(points[n - 1], points[n]));
        same(index.view(sessionId), live.view);
        discard(index);
      }
    });

    test("3 recovery: a prefix reader catches up through sessions/changes", () => {
      prefixes();
      const server = fork(frames.length);
      const read = (from: ReplayIndex) => (since: number | string, limit: number) =>
        from.changes(sessionId, since, limit);
      for (let k = 0; k < frames.length; k++) {
        const reader = ReplayIndex.open(prefix(k));
        for (const limit of [1, 3, 500]) {
          const client = ReplayClient.from(reader, sessionId);
          expect(client.watermark).toBe(k);
          const { pages, entries } = recover(client, read(server), { limit });
          if (limit === 1) expect(pages).toBe(Math.max(entries, 1));
          expect(client.watermark).toBe(frames.length);
          same(client.view(), live.view);
          // Nothing is left: the next poll from the new watermark is empty.
          expect(recover(client, read(server), { limit }).entries).toBe(0);
        }
        // The server keeps projecting while the reader pages, one row at a time.
        const middle = k + Math.ceil((frames.length - k) / 2);
        const moving = fork(middle);
        let advanced = false;
        const advance = () => {
          if (!advanced && middle < frames.length) moving.project(sessionId, frames.slice(middle));
          advanced = true;
        };
        const client = ReplayClient.from(reader, sessionId);
        const round = recover(client, read(moving), {
          limit: 1,
          beforePage: (n) => n === 1 && advance(),
        });
        expect(advanced).toBe(round.pages > 1);
        if (advanced) {
          expect(client.watermark).toBe(frames.length);
          same(client.view(), live.view);
        } else advance();
        // Injected faults: the first response is lost and the retry arrives twice.
        const fate = (n: number) => (n === 0 ? "drop" : n === 1 ? "twice" : "apply");
        const requests: (number | string)[] = [];
        const retry = recover(
          client,
          (since, limit) => {
            requests.push(since);
            return moving.changes(sessionId, since, limit);
          },
          { limit: 2, deliver: fate },
        );
        expect(retry.requests).toBe(retry.pages + 1);
        expect(requests[1]).toBe(requests[0]!);
        expect(client.watermark).toBe(frames.length);
        same(client.view(), live.view);
        discard(moving);
        reader.close();
      }
      discard(server);
    });

    test("4 rebuild: close, delete the index, refill it from the journal files", () => {
      const root = join(dir, "sessions");
      mkdirSync(root);
      writeJournal(root, sample);
      const journal = readJournal(root, sessionId);
      expect(carried(sample, journal)).toEqual(
        frames.map(({ event, ordinal }) => ({ event, ordinal })),
      );
      if (sample.frames.every((frame) => frame.origin === "recorded"))
        expect(journal.map((frame) => frame.sequence)).toEqual(frames.map((f) => f.ordinal));

      // The index this case just used is closed and removed before anything is rebuilt.
      prefixes();
      const path = prefix(frames.length);
      const used = ReplayIndex.open(path);
      same(used.view(sessionId), live.view);
      used.close();
      rmSync(path);
      expect(existsSync(path)).toBe(false);
      const empty = ReplayIndex.open(path);
      expect(empty.turns(sessionId)).toEqual([]);
      expect(rebuildIndex(empty, sample, root).archived).toBe(0);
      same(empty.view(sessionId), live.view);
      empty.close();

      // An archived prefix of folded ops plus its checkpoint, joined by the live suffix.
      const archive = join(dir, "history-archive.jsonl");
      for (let boundary = 0; boundary <= frames.length; boundary++) {
        writeArchive(archive, sample, journal, boundary);
        const index = ReplayIndex.open(join(dir, `rebuild-${boundary}.sqlite`));
        const rebuilt = rebuildIndex(index, sample, root, archive);
        expect(rebuilt.archived).toBe(boundary);
        expect(rebuilt.journal.length).toBeLessThanOrEqual(frames.length - boundary);
        expect(index.watermark(sessionId)).toBe(frames.length);
        same(index.view(sessionId), live.view);
        discard(index);
      }
    });

    test("items/list pages cut inside a frame and still join in order", () => {
      const index = ReplayIndex.open(join(dir, "pages.sqlite"));
      index.project(sessionId, frames);
      const result = sessionV3["session-v2/items/list"].result;
      const lists: [string | undefined, string | undefined, unknown[]][] = [
        [
          undefined,
          undefined,
          live.view.turns
            .flatMap((turn) => turn.items)
            .sort((a, b) => a.ordinal - b.ordinal || a.ordinalInFrame - b.ordinalInFrame),
        ],
      ];
      for (const turn of live.view.turns) {
        lists.push([turn.turnId, undefined, turn.items]);
        for (const [parent, children] of Object.entries(turn.children))
          lists.push([turn.turnId, parent, children], [undefined, parent, children]);
      }
      for (const [turnId, parent, expected] of lists)
        for (const limit of [1, 5]) {
          const read: unknown[] = [];
          let cursor: string | undefined;
          do {
            const page = index.itemsPage(sessionId, turnId, parent, limit, cursor);
            result.parse(page);
            expect(page.data.length).toBeLessThanOrEqual(limit);
            read.push(...page.data);
            cursor = page.nextCursor;
            if (read.length > expected.length) break;
          } while (cursor !== undefined);
          expect(normalize(read)).toEqual(normalize(expected));
        }
      discard(index);
    });
  },
);

test("the multi-block frame is read back in message order on every path", () => {
  const sample = multiBlockCase();
  const ids = Array.from({ length: 12 }, (_, n) => `m:block:${n}`);
  const live = foldLive(sample).view.turns[0]!.items;
  expect(live.map((item) => [item.itemId, item.ordinal, item.ordinalInFrame])).toEqual(
    ids.map((id, n) => [id, 2, n]),
  );
  expect(live.map((item) => (item as { text: { text: string } }).text.text)).toEqual(
    ids.map((_, n) => "block " + n),
  );
  const path = join(work, "multi-block.sqlite");
  const index = ReplayIndex.open(path);
  index.project(sample.sessionId, sample.frames.slice(0, 1));
  const client = ReplayClient.from(index, sample.sessionId);
  index.project(sample.sessionId, sample.frames.slice(1));
  expect(index.view(sample.sessionId).turns[0]!.items.map((item) => item.itemId)).toEqual(ids);
  // Twelve items share one watermark; the changes cursor still orders them by id.
  const arrival: string[] = [];
  const stats = recover(
    client,
    (since, limit) => {
      const page = index.changes(sample.sessionId, since, limit);
      arrival.push(...page.items.map((item) => item.itemId));
      return page;
    },
    { limit: 1 },
  );
  expect(stats.pages).toBe(13);
  expect(arrival).toEqual([...ids].sort());
  expect(arrival).not.toEqual(ids);
  expect(client.view().turns[0]!.items.map((item) => item.itemId)).toEqual(ids);
  index.close();
});
