import { afterEach, expect, test } from "bun:test";
import { SessionManager } from "@cjhyy/code-shell-core";
import { SessionOutputJournal, type OutputStreamPosition } from "@cjhyy/code-shell-core/internal";
import { SessionHistoryIndex, type SessionHistoryProjection } from "./session-history-index.js";
import { SessionHistoryPages } from "./session-history-pages.js";
import {
  MiB,
  cleanupHistoryFixtures,
  context,
  home,
  openPage,
  run,
  turnsPage,
} from "./session-history-pages.fixture.js";

afterEach(cleanupHistoryFixtures);

const sessionId = "large-open";
const request = (id: string) => id + "é".repeat(500);
const reply = (id: string) => id + "é".repeat(1000);
const tools = 10;
const toolBytes = 205 * 1024;
const eventsPerTurn = 4 + 2 * tools;

function publisher(root: string) {
  const manager = new SessionManager(root);
  const { state } = manager.create(root, "fixture-model", "fixture", sessionId);
  const body = "x".repeat(toolBytes);
  return (runId: string): OutputStreamPosition => {
    manager.startSessionRun(state, runId);
    const journal = new SessionOutputJournal(root, sessionId, runId);
    journal.appendBatch([
      { type: "session_started", runId, sessionId, promptTokens: 0 },
      { type: "session_user_message", runId, text: request(runId) },
    ]);
    for (let i = 0; i < tools; i++) {
      const tool = { id: `${runId}-${i}`, toolName: "Synthetic" };
      journal.appendBatch([
        { type: "tool_use_start", runId, toolCall: { ...tool, args: {} } },
        { type: "tool_result", runId, result: { ...tool, result: body } },
      ]);
    }
    const text = reply(runId);
    const [, cursor] = journal.appendBatch([
      { type: "text_delta", runId, text },
      { type: "turn_complete", runId, reason: "completed", text },
    ]);
    // The writer's final position includes all fragments of each large tool result.
    return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  };
}

class MeasuredIndex extends SessionHistoryIndex {
  readonly pages = new SessionHistoryPages(this);
  private readonly reads: SessionHistoryProjection[] = [];

  override project(id: string) {
    const projection = super.project(id);
    this.reads.push(projection);
    return projection;
  }

  takeProjection() {
    expect(this.reads).toHaveLength(1);
    const read = this.reads.pop()!;
    if (read.status !== "ok") throw new Error(read.reason);
    return read;
  }
}

const idle = { rebuilt: false, events: 0, bytesRead: 0 };
type View = "summary" | "full";

function open(index: MeasuredIndex, phase: string, head: OutputStreamPosition, itemsView: View) {
  const summary = itemsView === "summary";
  const start = performance.now();
  // Both page helpers check the v3 schema, reported JSON bytes and the JSON-RPC envelope.
  const result = openPage(index.pages, sessionId, { limit: summary ? 20 : 10, itemsView });
  const envelope = { type: "session.v2.reply", requestId: "\u0001".repeat(128), result };
  const bytes = Buffer.byteLength(JSON.stringify(envelope));
  const ms = performance.now() - start;
  const projection = index.takeProjection();
  const { bytesRead, events } = projection;
  console.log(JSON.stringify({ phase, itemsView, ms, bytes, bytesRead, events }));
  expect(bytes).toBeLessThanOrEqual(summary ? 100 * 1024 : MiB);
  expect(result.watermark).toBe(head.sequence);
  expect(projection.head.offset).toBe(head.offset);
  expect(result.turns[0]!.endOrdinal).toBe(head.sequence);
  // Ten 64 KiB previews per turn leave room for exactly one full turn.
  if (!summary) expect(bytes).toBeGreaterThan(tools * 64 * 1024);
  expect(result.turns).toHaveLength(summary ? 20 : 1);
  expect(result.backwardsCursor).toBeDefined();
  return { result, projection, itemsView };
}

function checkHistory(index: MeasuredIndex, first: ReturnType<typeof open>, ids: string[]) {
  expect(first.projection).toMatchObject(idle);
  const view = first.itemsView;
  let seen = 0;
  let turns = first.result.turns;
  let cursor = first.result.backwardsCursor;
  for (;;) {
    expect(turns.length).toBeGreaterThan(0);
    for (const { turnId, itemsView, items } of turns) {
      expect(turnId).toBe(ids[seen++]);
      expect(itemsView).toBe(view);
      expect(items).toHaveLength(view === "summary" ? 2 : tools + 2);
      expect(items![0]).toMatchObject({ type: "userMessage", text: { text: request(turnId) } });
      for (const item of items!.slice(1, -1)) {
        expect(item).toMatchObject({
          type: "toolCall",
          result: { truncated: true, totalLength: toolBytes },
        });
      }
      expect(items!.at(-1)).toMatchObject({
        type: "agentMessage",
        final: true,
        text: { text: reply(turnId) },
      });
    }
    if (!cursor) break;
    const page = turnsPage(index.pages, { sessionId, cursor, itemsView: view, limit: 3 });
    expect(index.takeProjection()).toMatchObject(idle);
    turns = page.data;
    cursor = page.nextCursor;
  }
  expect(seen).toBe(ids.length);
}

test("open builds from 65+ MiB once, pages back to the start and reads only the next run", () => {
  const h = home();
  const append = publisher(h.root);
  const ids = Array.from({ length: 25 }, (_, i) => run(i));
  const head = ids.map(append).at(-1)!;
  ids.reverse();
  let index = new MeasuredIndex(h.v2, h.root);
  try {
    const cold = open(index, "cold", head, "summary");
    expect(cold.projection).toMatchObject({
      rebuilt: true,
      events: ids.length * eventsPerTurn,
      bytesRead: head.offset - cold.projection.floor.offset,
    });
    expect(cold.projection.bytesRead).toBeGreaterThanOrEqual(65 * MiB);
    for (const view of ["summary", "full"] as const) {
      const hot = open(index, "hot", head, view);
      if (view === "summary") expect(hot.result.turns).toEqual(cold.result.turns);
      checkHistory(index, hot, ids);
    }

    index.close();
    index = new MeasuredIndex(h.v2, h.root);
    const reopened = open(index, "reopened", head, "summary");
    expect(reopened.projection).toMatchObject(idle);
    expect(reopened.result.turns).toEqual(cold.result.turns);

    const newest = run(ids.length);
    const next = append(newest);
    const grown = open(index, "appended", next, "summary");
    expect(grown.projection).toMatchObject({
      rebuilt: false,
      events: eventsPerTurn,
      bytesRead: next.offset - head.offset,
    });
    expect(grown.result.turns[0]!.turnId).toBe(newest);
    for (const since of [head.sequence, next.sequence]) {
      const start = performance.now();
      const delta = index.pages.changes(
        { sessionId, hostId: context.hostId, incarnation: grown.result.incarnation, since },
        context,
      );
      if (delta.status !== "ok" || delta.result.reset) throw Error("incremental read failed");
      const bytes = Buffer.byteLength(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: delta.result }),
      );
      const ms = performance.now() - start;
      const projection = index.takeProjection();
      expect(projection).toMatchObject(idle);
      const changed = since === head.sequence;
      console.log(
        JSON.stringify({
          phase: changed ? "changes" : "idle",
          ms,
          bytes,
          bytesRead: projection.bytesRead,
        }),
      );
      expect(delta.result.items.length).toBe(changed ? tools + 2 : 0);
      expect(delta.result.turns.length).toBe(changed ? 1 : 0);
      expect(delta.result.next).toBe(next.sequence);
    }
  } finally {
    index.close();
  }
});
