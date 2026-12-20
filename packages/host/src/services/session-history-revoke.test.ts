import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  cleanupHistoryFixtures,
  context,
  everyItem,
  home,
  HOST,
  openPage,
  reader,
  reference,
  session,
  started,
  user,
} from "./session-history-pages.fixture";

// Synthetic placeholder content only. A revoked model request removes every
// text and reasoning item it placed from the real index, whatever its size,
// before the retry arrives, across reopening, rebuilding and archived ranges.

type Event = Record<string, unknown>;
const draftOf = (kind: string, n: number, runId: string): Event[] => {
  if (kind === "blocks")
    return [
      {
        type: "assistant_message",
        messageId: "revoked",
        message: {
          role: "assistant",
          content: Array.from({ length: n }, (_, i) => ({ type: "text", text: "b" + i })),
        },
        itemSource: { channel: "externalRuntime", itemId: "message" },
        runId,
      },
    ];
  const events: Event[] = [];
  for (let i = 0; i < n; i++) {
    if (kind === "native" && i > 0) events.push({ type: "thinking_delta", text: "t", runId });
    events.push({
      type: "text_delta",
      text: "draft",
      runId,
      ...(kind === "external"
        ? { itemSource: { channel: "externalRuntime", itemId: "b" + i } }
        : {}),
    });
  }
  return events;
};
type Item = { itemId: string; type: string; ordinal: number; text?: { text: string } };
type Db = ReturnType<typeof reader>["db"];
const removedIds = (db: Db, sessionId: string, turnId: string): string[] =>
  db
    .all<{
      itemId: string;
    }>("SELECT itemId FROM removed_items WHERE sessionId = ? AND turnId = ?", [sessionId, turnId])
    .map((row) => row.itemId)
    .sort();

describe("a revoked request in the real index", () => {
  afterEach(cleanupHistoryFixtures);
  for (const n of [8, 513])
    for (const kind of ["native", "external", "blocks"])
      for (const stopFirst of [true, false])
        test(`${kind} ${n}, stop ${stopFirst ? "before" : "after"} the tombstone`, () => {
          const h = home(),
            s = session(h, "revoke"),
            runId = "one";
          const stop = { type: "turn_complete", reason: "aborted_streaming", runId };
          const start = (messageId: string) => ({
            type: "stream_request_start",
            turnNumber: 1,
            messageId,
            runId,
          });
          s.write([
            started(runId),
            user(runId, "go"),
            start("prior"),
            { type: "text_delta", text: "prior", runId },
            start("revoked"),
            ...draftOf(kind, n, runId),
            ...(stopFirst ? [stop] : []),
          ]);
          const all = (pages: unknown) =>
            everyItem(pages as never, { sessionId: s.id, turnId: runId, limit: 61 }) as Item[];
          const first = reader(h);
          const opened = openPage(first.pages, s.id, { itemsView: "notLoaded" });
          const before = all(first.pages);
          const draft = before.filter(
            (i) =>
              i.type === "reasoning" || (i.type === "agentMessage" && i.text?.text !== "prior"),
          );
          // Native: one answer streamed across n - 1 thoughts. Otherwise one item per part.
          expect(draft).toHaveLength(n);
          first.index.close();

          // Reopened between the tombstone and the retry: nothing of the draft is left.
          s.write([{ type: "tombstone", messageId: "revoked", runId }]);
          const mid = reader(h);
          const midway = all(mid.pages);
          expect(midway.map((i) => i.text?.text)).toEqual(["go", "prior"]);
          expect(removedIds(mid.db, s.id, runId)).toEqual(draft.map((i) => i.itemId).sort());
          mid.index.close();

          s.write([
            {
              type: "assistant_message",
              messageId: "revoked",
              message: { role: "assistant", content: "final" },
              runId,
            },
            ...(stopFirst ? [] : [stop]),
          ]);
          const last = reader(h);
          const changed = last.pages.changes(
            {
              hostId: HOST,
              sessionId: s.id,
              incarnation: opened.incarnation,
              since: opened.watermark,
              limit: 50,
            },
            context,
          );
          if (changed.status !== "ok") throw new Error("changes " + changed.status);
          if (!changed.result.reset)
            expect(changed.result.removed.map((r) => r.itemId).sort()).toEqual(
              draft.map((i) => i.itemId).sort(),
            );
          const view = all(last.pages);
          expect(view.map((i) => i.text?.text)).toEqual(["go", "prior", "final"]);
          const retry = view[2]!;
          expect(draft.some((i) => i.itemId === retry.itemId || i.ordinal === retry.ordinal)).toBe(
            false,
          );
          const discarded = removedIds(last.db, s.id, runId);
          expect(
            reference(h, s.id)
              .removed.map((r) => r.itemId)
              .sort(),
          ).toEqual(discarded);
          const turn = last.db.get(
            "SELECT stats, status FROM turns WHERE sessionId = ? AND turnId = ?",
            [s.id, runId],
          ) as { stats: string; status: string };
          expect(turn.status).toBe("interrupted");
          expect(JSON.parse(turn.stats).byType).toEqual({ userMessage: 1, agentMessage: 2 });

          const cold = reader({ ...h, v2: join(h.dir, "rebuilt") });
          expect(all(cold.pages)).toEqual(view);
          expect(removedIds(cold.db, s.id, runId)).toEqual(discarded);
        });
});

describe("a request revoked after its events were archived", () => {
  afterAll(cleanupHistoryFixtures);
  test("seed, retire through the production writer, revoke and rebuild", () => {
    const h = home(),
      s = session(h, "archived-revoke");
    const samples = [
      { kind: "native", n: 513 },
      { kind: "external", n: 513 },
    ];
    const id = ({ kind, n }: { kind: string; n: number }) => kind + "-" + n;
    const advance = (x: ReturnType<typeof reader>) => {
      const r = x.index.project(s.id);
      if (r.status !== "ok") throw new Error("projection " + r.status);
      return r;
    };
    const kept = reader(h);
    let mark = -1;
    const file = join(s.directory, "output-journal-segments.json");
    const floor = () =>
      existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).manifest.floor.sequence : 0;
    for (const sample of samples) {
      const runId = id(sample);
      s.write([
        started(runId),
        user(runId, "go"),
        { type: "stream_request_start", messageId: "prior", turnNumber: 1, runId },
        { type: "text_delta", text: "prior", runId },
        { type: "stream_request_start", messageId: "revoked", turnNumber: 1, runId },
        ...draftOf(sample.kind, sample.n, runId),
        { type: "turn_complete", reason: "aborted_streaming", runId },
      ]);
      mark = advance(kept).head.sequence;
    }
    s.write([started("bulk"), user("bulk", "bulk")]);
    const text = "é".repeat(5_500_000);
    for (let j = 0; j < 30 && floor() <= mark; j++) {
      s.write([{ type: "text_delta", text, runId: "bulk" }]);
      expect(advance(kept).rebuilt).toBe(false);
    }
    expect(floor()).toBeGreaterThan(mark);
    expect(statSync(join(s.directory, "history-archive.jsonl")).size).toBeGreaterThan(0);

    for (const sample of samples)
      s.write([{ type: "tombstone", runId: id(sample), messageId: "revoked" }]);
    expect(advance(kept).rebuilt).toBe(false);
    const cold = reader({ ...h, v2: join(h.dir, "cold") });
    const restored = advance(cold);
    expect(restored.rebuilt).toBe(true);
    expect(restored.archivedThrough).toBeGreaterThan(0);

    for (const sample of samples) {
      const turnId = id(sample);
      const collect = (x: ReturnType<typeof reader>) =>
        everyItem(x.pages, { turnId, sessionId: s.id, limit: 47 }) as Item[];
      const actual = collect(kept);
      expect(actual.map((i) => i.text?.text)).toEqual(["go", "prior"]);
      expect(collect(cold)).toEqual(actual);
      const removed = removedIds(kept.db, s.id, turnId);
      expect(removed).toHaveLength(sample.n);
      expect(removedIds(cold.db, s.id, turnId)).toEqual(removed);
    }
  });
});
