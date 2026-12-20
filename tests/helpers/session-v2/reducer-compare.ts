import assert from "node:assert/strict";
import type {
  Message,
  MessagesReducerState,
} from "../../../packages/desktop/src/renderer/messageTypes";
import { applyTranscriptStreamEvent } from "../../../packages/desktop/src/renderer/transcripts";
import { INITIAL_STATE } from "../../../packages/desktop/src/renderer/types";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
} from "../../../packages/core/src/session/item-fold/index.js";
import { normalize, viewOf, type ReplayView } from "./replay-cases.js";
import { journalCarries } from "./replay-journal.js";
import { newEvents, type Item, type Ledger, type Legacy } from "./reducer-ledger.js";

// 仅换掉 freshId 生成的渲染键，保留请求 id（包括 Claude 重复的 id6）、
// toolCallId、agentId、turn-diff 标记和全部来源字段。同一随机键必须一直指向首次出现帧。
function legacyReader() {
  const keys = new Map<string, string>();
  const read = (id: string, at: number) => {
    for (const prefix of ["assistant", "user", "ctx", "bg-done", "files-changed"]) {
      if (!id.startsWith(prefix + "-")) continue;
      if (!keys.has(id)) keys.set(id, prefix + "@" + at);
      return keys.get(id)!;
    }
    return id;
  };
  function message(m: Message, at: number): Legacy {
    const id = read(m.id, at);
    switch (m.kind) {
      case "user": {
        const { createdAt: _createdAt, turnTiming, ...data } = m;
        return {
          ...data,
          id,
          turnTiming: turnTiming && {
            completed: turnTiming.completed,
            completedCleanly: turnTiming.completedCleanly,
          },
        };
      }
      case "assistant": {
        const { createdAt: _createdAt, doneAt: _doneAt, ...data } = m;
        return { ...data, id };
      }
      case "tool": {
        const { startedAt: _startedAt, endedAt: _endedAt, durationMs: _durationMs, ...data } = m;
        return data;
      }
      case "agent": {
        const { startedAt: _startedAt, endedAt: _endedAt, toolCalls, ...data } = m;
        return { ...data, toolCalls: toolCalls.map((t) => message(t, at)) };
      }
      case "system": {
        const { turnDiffCapturedAt: _turnDiffCapturedAt, ...data } = m;
        return { ...data, id };
      }
      default:
        return { ...m, id };
    }
  }
  return (state: MessagesReducerState | undefined, at: number) => ({
    messages: (state?.messages ?? []).map((m) => message(m, at)),
    runs: Object.values(state?.streamRuns ?? {}).map((r) => ({
      runId: r.runId,
      clientMessageId: r.clientMessageId,
      user: read(r.userMessageId, at),
      first: r.firstUserMessageId && read(r.firstUserMessageId, at),
      completed: r.completed,
      stopped: r.stopped,
    })),
  });
}

export interface Comparison {
  legacy: ReturnType<ReturnType<typeof legacyReader>>;
  view: ReplayView;
  carried: boolean;
}

// 每个序列两个全新的状态，按原帧投递，扩展字段一起进入旧 stream。
export function* replay(book: Ledger) {
  const state = createFoldState(book.sample.sessionId),
    snapshot = createFoldSnapshot();
  const read = legacyReader();
  let legacy: MessagesReducerState = INITIAL_STATE;
  for (const frame of book.sample.frames) {
    const carried = journalCarries(frame);
    if (carried) legacy = applyTranscriptStreamEvent(legacy, frame.event);
    applyFoldOps(snapshot, foldEvent(state, frame));
    const view = viewOf(snapshot);
    assert.equal(
      Object.values(snapshot.items).flatMap((t) => Object.values(t)).length,
      view.turns.flatMap((t) => [...t.items, ...Object.values(t.children).flat()]).length,
    );
    yield { legacy: read(legacy, frame.ordinal), view, carried };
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
    ["旧 stream", actual.legacy, expectedLegacy(book, n)],
    ["新 fold", actual.view, expectedView(book, n)],
  ] as const) {
    try {
      assert.deepStrictEqual(normalize(observed), normalize(expected));
    } catch (error) {
      throw new Error(where + " " + side + " 与条目对照不符", { cause: error });
    }
  }
}
