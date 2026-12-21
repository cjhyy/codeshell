/** Shared mechanics of one fold step: turn lookup, item creation, stats, eviction. */
import type { SessionItem, TurnStats } from "../../protocol/session-v3-items.js";
import { selectItemId } from "./presentation.js";
import type { FoldEvent } from "./events.js";
import { idTable } from "./id-table.js";
import {
  foldStateLimits,
  sessionItemLimits,
  type SessionItemChannel,
  type SessionItemStatus,
  type SessionItemType,
} from "./limits.js";
import type {
  FoldAgent,
  FoldOp,
  FoldScope,
  FoldState,
  FoldTurn,
  ItemPatch,
  ItemPosition,
  OpenText,
  TurnPatch,
  TurnRow,
} from "./types.js";

/** Tool-like rows counted as "operations" in a turn's stats. */
const OPERATIONS: ReadonlySet<SessionItemType> = new Set([
  "commandExecution",
  "fileChange",
  "fileRead",
  "search",
  "webSearch",
  "mcpToolCall",
  "toolCall",
]);

/**
 * Events that begin a run. Every producer (native engine, Codex, Claude Code)
 * opens a run with one of these, so any other event carrying a run id the
 * fold does not remember is late output: it joins the latest turn instead of
 * reviving a forgotten one, whose segment ids it would otherwise reuse.
 */
const OPENERS: ReadonlySet<FoldEvent["type"]> = new Set([
  "session_started",
  "session_user_message",
  "stream_request_start",
]);

export const newScope = (): FoldScope => ({ counters: {}, tools: idTable() });

export interface FoldParent {
  agentId: string;
  agent: FoldAgent;
}
/** Where an event's items go: a turn's top level, or under one of its sub-agents. */
export interface FoldTarget {
  turnId: string;
  turn?: FoldTurn;
  parent?: FoldParent;
  scope: FoldScope;
}

/** Distributes `Omit` over the item union, so each variant keeps its own fields. */
type ItemBody<T = SessionItem> = T extends SessionItem
  ? Omit<
      T,
      | "itemId"
      | "turnId"
      | "parentItemId"
      | "ordinal"
      | "ordinalInFrame"
      | "updatedOrdinal"
      | "status"
      | "source"
    >
  : never;

function remember(list: string[], value: string, limit: number): void {
  if (list.includes(value)) return;
  list.push(value);
  if (list.length > limit) list.shift();
}

export class FoldContext {
  readonly ops: FoldOp[] = [];
  readonly channel: SessionItemChannel;
  /** The external CLI's own id for this event's item, when it has one. */
  readonly externalId?: string;
  readonly at?: number;
  private readonly dirty = new Set<string>();

  constructor(
    readonly state: FoldState,
    readonly event: FoldEvent,
    readonly ordinal: number,
  ) {
    this.channel = event.itemSource?.channel ?? "native";
    this.externalId = selectItemId(event.itemSource, "") || undefined;
    const stamp = event.timestamp;
    this.at =
      typeof stamp === "number" && Number.isSafeInteger(stamp) && stamp >= 0 ? stamp : undefined;
  }

  get external(): boolean {
    return this.channel !== "native";
  }

  /** The turn an event belongs to, started if this event may start one. */
  turnFor(runId: string | undefined): FoldTurn {
    const { state } = this;
    if (runId !== undefined && state.turns[runId]) return state.turns[runId]!;
    const latest = state.latestTurnId === undefined ? undefined : state.turns[state.latestTurnId];
    if (runId !== undefined && (OPENERS.has(this.event.type) || !latest))
      return this.startTurn(runId);
    return latest ?? this.startTurn(`pre:${state.sessionId}`);
  }

  private startTurn(turnId: string): FoldTurn {
    const { state } = this;
    if (state.latestTurnId !== undefined) {
      state.retiredTurns.push(state.latestTurnId);
    }
    const turn: FoldTurn = {
      turnId,
      closed: false,
      scope: newScope(),
      stats: { operations: 0, subAgents: 0, byType: {}, backgroundRunning: 0 },

      userIds: [],
      seen: [],
    };
    state.turns[turnId] = turn;
    state.latestTurnId = turnId;
    const row: TurnRow = {
      turnId,
      ordinal: this.ordinal,
      updatedOrdinal: this.ordinal,
      status: "inProgress",
      ...(this.at !== undefined ? { startedAt: this.at } : {}),
      stats: snapshotStats(turn.stats),
    };
    this.ops.push({ op: "startTurn", turn: row });
    return turn;
  }

  turn(turnId: string): FoldTurn | undefined {
    const { turns } = this.state;
    return Object.hasOwn(turns, turnId) ? turns[turnId] : undefined;
  }

  /** Children carry their agent's id, so equal tool ids in two agents never collide. */
  childId(target: FoldTarget, id: string): string {
    return target.parent ? `${target.parent.agentId}:${id}` : id;
  }

  /** `<turn or agent>:<kind>:<n>`, the next unused one in that scope. */
  derivedId(target: FoldTarget, kind: string): string {
    const n = target.scope.counters[kind] ?? 0;
    target.scope.counters[kind] = n + 1;
    return `${target.parent?.agentId ?? target.turnId}:${kind}:${n}`;
  }

  add(
    turnId: string,
    parent: FoldParent | undefined,
    itemId: string,
    status: SessionItemStatus,
    body: ItemBody,
    counted = true,
  ): void {
    const item = {
      ...body,
      itemId,
      turnId,
      ...(parent ? { parentItemId: parent.agent.itemId } : {}),
      ordinal: this.ordinal,
      ordinalInFrame: this.nextInFrame(),
      updatedOrdinal: this.ordinal,
      status,
      source: { channel: this.channel, ...(parent ? { agentId: parent.agentId } : {}) },
      ...(this.at !== undefined && body.startedAt === undefined ? { startedAt: this.at } : {}),
      ...(this.at !== undefined &&
      status !== "inProgress" &&
      status !== "waiting" &&
      body.completedAt === undefined
        ? { completedAt: this.at }
        : {}),
    } as SessionItem;
    this.ops.push({ op: "upsertItem", item });
    if (counted) this.count(turnId, parent, item.type, 1);
  }

  /** Where the next item this event places goes, as `nextInFrame` will number it. */
  position(): ItemPosition {
    const frame = this.state.frame;
    return {
      ordinal: this.ordinal,
      ordinalInFrame: this.ordinal > frame.ordinal ? 0 : frame.next,
    };
  }

  /** Counts every item this frame creates. An earlier ordinal never restarts it. */
  private nextInFrame(): number {
    const frame = this.state.frame;
    if (this.ordinal > frame.ordinal) {
      frame.ordinal = this.ordinal;
      frame.next = 0;
    }
    return frame.next++;
  }

  patch(turnId: string, itemId: string, fields: ItemPatch): void {
    this.ops.push({ op: "patchItem", turnId, itemId, updatedOrdinal: this.ordinal, fields });
  }

  remove(
    turnId: string,
    parent: FoldParent | undefined,
    items: readonly { itemId: string; type: SessionItemType }[],
  ): void {
    if (!items.length) return;
    this.ops.push({
      op: "removeItems",
      turnId,
      itemIds: items.map((item) => item.itemId),
      ordinal: this.ordinal,
    });
    for (const item of items) this.count(turnId, parent, item.type, -1);
  }

  count(turnId: string, parent: FoldParent | undefined, type: SessionItemType, by: number): void {
    if (parent) {
      parent.agent.childCount += by;
      this.patch(parent.agent.turnId, parent.agent.itemId, { childCount: parent.agent.childCount });
      return;
    }
    const turn = this.turn(turnId);
    if (!turn) return;
    const next = (turn.stats.byType[type] ?? 0) + by;
    if (next > 0) turn.stats.byType[type] = next;
    else delete turn.stats.byType[type];
    if (type === "subAgent") turn.stats.subAgents += by;
    else if (OPERATIONS.has(type)) turn.stats.operations += by;
    this.dirty.add(turnId);
  }

  /** Call after changing `turn.stats` directly. */
  touchStats(turnId: string): void {
    if (this.turn(turnId)) this.dirty.add(turnId);
  }

  patchTurn(turnId: string, fields: TurnPatch): void {
    this.ops.push({ op: "patchTurn", turnId, updatedOrdinal: this.ordinal, fields });
  }

  background(turnId: string, by: 1 | -1): void {
    const turn = this.turn(turnId);
    if (!turn) return;
    turn.stats.backgroundRunning = Math.max(0, turn.stats.backgroundRunning + by);
    this.dirty.add(turnId);
  }

  closeText(turnId: string, scope: FoldScope, key: "text" | "reasoning"): void {
    const open: OpenText | undefined = scope[key];
    if (!open) return;
    delete scope[key];
    if (!open.done)
      this.patch(turnId, open.itemId, {
        status: "completed",
        ...(this.at !== undefined ? { completedAt: this.at } : {}),
      });
    if (open.channel !== "native") this.seen(turnId, open.itemId);
  }

  /** A hard boundary: the next text or reasoning is a new item. */
  closeSegments(turnId: string, scope: FoldScope): void {
    delete scope.replyId;
    this.closeText(turnId, scope, "reasoning");
    this.closeText(turnId, scope, "text");
  }

  seen(turnId: string, itemId: string): void {
    const turn = this.turn(turnId);
    if (turn) remember(turn.seen, itemId, foldStateLimits.replayedIds);
  }

  /** A finished item of an external CLI arriving again from another source. */
  replayed(turnId: string, itemId: string): boolean {
    return this.external && (this.turn(turnId)?.seen.includes(itemId) ?? false);
  }

  /** Pending owners stay addressable regardless of the settled history window.
   * Text and argument increments never change eligibility. */
  private collect(): void {
    const s = this.state;
    trimSettled(s.agents, s.agentOrder, foldStateLimits.closedAgents);
    trimSettled(s.works, s.workOrder, foldStateLimits.settledWork);
    if (s.retiredTurns.length <= foldStateLimits.closedTurns) return;
    const pinned = new Set<string>();
    for (const requests of [s.questions, s.approvals])
      for (const request of Object.values(requests)) pinned.add(request.turnId);
    for (const table of [s.agents, s.works])
      for (const entry of Object.values(table)) if (!entry.done) pinned.add(entry.turnId);
    const keepFrom = s.retiredTurns.length - foldStateLimits.closedTurns;
    s.retiredTurns = s.retiredTurns.filter((id, index) => {
      if (index >= keepFrom || pinned.has(id)) return true;
      delete s.turns[id];
      return false;
    });
  }

  /** One stats patch per changed turn, after the item ops it summarizes. */
  finish(): FoldOp[] {
    for (const turnId of this.dirty) {
      const turn = this.turn(turnId);
      if (turn && !this.ops.some((op) => op.op === "endTurn" && op.turnId === turnId))
        this.patchTurn(turnId, { stats: snapshotStats(turn.stats) });
    }
    if (
      (this.event.type !== "text_delta" &&
        this.event.type !== "thinking_delta" &&
        this.event.type !== "tool_use_args_delta") ||
      this.ops.some((op) => op.op === "startTurn")
    )
      this.collect();
    return this.ops;
  }
}

/** Detach the mutable counters and work groups from each emitted snapshot.
 * The file summary and worktree metadata are always replaced as a whole. */
export function snapshotStats(stats: TurnStats): TurnStats {
  return {
    ...stats,
    byType: { ...stats.byType },
    ...(stats.workChanges ? { workChanges: stats.workChanges.map((group) => ({ ...group })) } : {}),
  };
}

export function admit<T>(table: Record<string, T>, order: string[], id: string, entry: T): T {
  table[id] = entry;
  order.push(id);
  return entry;
}

function trimSettled<T extends { done: boolean }>(
  table: Record<string, T>,
  order: string[],
  limit: number,
): void {
  if (order.length <= limit) return;
  let remaining = limit;
  for (let i = order.length - 1; i >= 0; i--) {
    const key = order[i]!;
    if (!table[key]?.done) continue;
    if (remaining-- > 0) continue;
    delete table[key];
    order.splice(i, 1);
  }
}

export const statNames = sessionItemLimits.statNames;
export { remember };
