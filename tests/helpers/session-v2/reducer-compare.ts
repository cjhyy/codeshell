import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import frames from "../../fixtures/session-v2.legacy-frames.json";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
} from "../../../packages/core/src/session/item-fold/index.js";
import { normalize, viewOf, type ReplayView } from "./replay-cases.js";
import { journalCarries } from "./replay-journal.js";
import { newEvents, type Item, type Ledger, type Legacy } from "./reducer-ledger.js";

// Frozen from 08388f471: SHA-256 of JSON.stringify(normalize(step.legacy))
// for every frame from replay(ledger(sample)) in matrix().names. The ledger
// reconstructs the expected legacy UI independently of the v3 fold.
const legacyFrames: Record<string, string[]> = frames;

export interface Comparison {
  legacy: { messages: Legacy[]; runs: unknown[] };
  view: ReplayView;
  carried: boolean;
}

// 每次都从空投影开始，按原帧投递。
export function* replay(book: Ledger) {
  const state = createFoldState(book.sample.sessionId),
    snapshot = createFoldSnapshot();
  let n = 0;
  for (const frame of book.sample.frames) {
    const carried = journalCarries(frame);
    applyFoldOps(snapshot, foldEvent(state, frame));
    const view = viewOf(snapshot);
    assert.equal(
      Object.values(snapshot.items).flatMap((t) => Object.values(t)).length,
      view.turns.flatMap((t) => [...t.items, ...Object.values(t.children).flat()]).length,
    );
    yield { legacy: expectedLegacy(book, ++n), view, carried };
  }
}

function expectedLegacy(book: Ledger, n: number) {
  const rows = book.links.flatMap((l) => l.old).sort((a, b) => a.first - b.first);
  const group = (parent?: string) =>
    rows.flatMap((r) => (r.parent === parent ? (r.read(n) ?? []) : []));
  const messages = group().map((m) => {
    if (m.kind !== "agent") return m;
    const toolCalls = group(m.id);
    return { ...m, toolCalls, toolCount: toolCalls.length };
  });
  const users = book.find("session_user_message");
  const runs = book.find("session_started").flatMap(({ at, e }, i, starts) => {
    if (at > n || starts.findIndex((s) => s.e.runId === e.runId) !== i) return [];
    const anchor = users.filter((u) => u.at < at).at(-1);
    if (!anchor) return [];
    const user = "user@" + anchor.at;
    return [
      {
        runId: e.runId,
        clientMessageId: e.clientMessageId,
        user,
        first: user,
        completed: book
          .find("turn_complete")
          .some((t) => t.at <= n && t.e.runId === e.runId && !t.e.agentId),
      },
    ];
  });
  return { messages, runs };
}

// 本组夹具只有两种文件来源。逐帧核对轮摘要，不用 fold 的统计结果推断条目。
function stats(items: Item[]) {
  const byType: Record<string, number> = {};
  let operations = 0;
  const files: Record<string, unknown> = {};
  for (const item of items) {
    if (item.type === "fileChange" && item.scope !== "tool") {
      const rows = item.files as { path: string; added: number; removed: number }[];
      const names = rows.map((f) => f.path);
      if (!item.worktree)
        files.changedFiles = {
          names,
          count: names.length,
          ...(item.scope === "turn"
            ? {
                added: rows.reduce((n, f) => n + f.added, 0),
                removed: rows.reduce((n, f) => n + f.removed, 0),
              }
            : {}),
        };
      if (item.scope === "work")
        files.workChanges = [
          {
            workId: item.workId,
            isolated: !!item.worktree,
            worktree: item.worktree,
            files: names.length,
          },
        ];
      continue;
    }
    byType[item.type] = (byType[item.type] ?? 0) + 1;
    if (
      ["fileRead", "fileChange", "commandExecution", "search", "webSearch", "toolCall"].includes(
        item.type,
      )
    )
      operations++;
  }
  return {
    byType,
    operations,
    subAgents: byType.subAgent ?? 0,
    backgroundRunning: items.filter((i) => i.background && i.status === "inProgress").length,
    ...files,
  };
}

function expectedView(book: Ledger, n: number) {
  const tracks = book.links.flatMap((l) => l.items);
  const active = tracks
    .flatMap((t) => t.read(n) ?? [])
    .sort((a, b) => a.ordinal - b.ordinal || a.ordinalInFrame - b.ordinalInFrame);
  const removed = tracks.flatMap(({ initial: { turnId, itemId }, until }) =>
    until && until <= n ? [{ turnId, itemId, removedOrdinal: until }] : [],
  );
  const turns = book.find("session_started").flatMap(({ at, e }, index, starts) => {
    const turnId = e.runId;
    if (index !== starts.findIndex((s) => s.e.runId === turnId)) return [];
    const user = book.find("session_user_message").find((u) => u.e.runId === turnId);
    const ordinal = user?.at ?? at;
    if (ordinal > n) return [];
    const start = n >= at ? e : undefined;
    const end = book
      .find("turn_complete")
      .find((t) => !t.e.agentId && t.e.runId === turnId && t.at <= n);
    const status = !end ? "inProgress" : end.e.reason === "completed" ? "completed" : "interrupted";
    const inTurn = active.filter((i) => i.turnId === turnId);
    const items = inTurn.filter((i) => !i.parentItemId);
    const children = Object.fromEntries(
      items.flatMap((i) => {
        const list = inTurn.filter((c) => c.parentItemId === i.itemId);
        return list.length ? [[i.itemId, list]] : [];
      }),
    );
    const final = items.find((i) => i.final);
    const reply =
      final ??
      (status !== "completed" ? items.filter((i) => i.type === "agentMessage").at(-1) : undefined);
    const summary = items.filter(
      (i) =>
        i === reply ||
        i.type === "userMessage" ||
        i.status === "waiting" ||
        (i.type === "question" && i.status === "inProgress"),
    );
    const updatedOrdinal = Math.max(
      ordinal,
      end?.at ?? 0,
      start?.trigger ? at : 0,
      ...items.map((i) => i.ordinal),
      ...items
        .filter((i) => i.background && i.status !== "inProgress")
        .map((i) => i.updatedOrdinal),
      ...book
        .find("background_work_started")
        .filter((s) => s.at <= n && s.e.runId === turnId)
        .map((s) => s.at),
      ...book
        .find("agent_backgrounded")
        .filter((s) => s.at <= n && items.some((i) => i.itemId === s.e.agentId))
        .map((s) => s.at),
      ...removed.filter((r) => r.turnId === turnId).map((r) => r.removedOrdinal),
    );
    return [
      {
        turnId,
        ordinal,
        updatedOrdinal,
        status,
        items,
        children,
        summary,
        stats: stats(items),
        trigger: start?.trigger === "background_wake" ? "backgroundWake" : start?.trigger,
        wakeWorkIds: start?.backgroundWorkIds,
        firstUserItemId: user?.e.clientMessageId,
        finalAgentItemId: final?.itemId,
        endOrdinal: end?.at,
        reason: end?.e.reason,
        completionKind: end?.e.completionKind,
        startedAt: start?.startedAt,
        completedAt: end?.e.completedAt,
        durationMs: end?.e.durationMs,
        usage: end?.e.usage,
      },
    ];
  });
  return { turns, removed };
}

export function compare(book: Ledger, n: number, actual: Comparison) {
  const { event } = book.sample.frames[n - 1]!;
  assert.equal(actual.carried, !newEvents.has(event.type));
  const where = book.sample.name + " #" + n + " " + event.type;
  for (const [side, observed, expected] of [
    [
      "旧 stream",
      createHash("sha256")
        .update(JSON.stringify(normalize(actual.legacy)))
        .digest("hex"),
      legacyFrames[book.sample.name]?.[n - 1],
    ],
    ["新 fold", actual.view, expectedView(book, n)],
  ] as const) {
    try {
      assert.deepStrictEqual(normalize(observed), normalize(expected));
    } catch (error) {
      throw new Error(where + " " + side + " 与条目对照不符", { cause: error });
    }
  }
}
