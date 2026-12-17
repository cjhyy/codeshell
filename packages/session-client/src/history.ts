import type {
  SessionItem,
  SessionTurn,
  ItemsView,
  SessionDirectoryEntry,
} from "@cjhyy/code-shell-core/session-v2";
import {
  bytes,
  compareId,
  type ClientOptions,
  type Removal,
  type Opened,
  type Options,
} from "./protocol.js";

export type ChangeSet = { turns: SessionTurn[]; items: SessionItem[]; removed: Removal[] };
export function emptyBatch(): ChangeSet {
  return { turns: [], items: [], removed: [] };
}
export const address = (i: { turnId: string; itemId: string }) =>
  JSON.stringify([i.turnId, i.itemId]);
const views: Record<ItemsView, number> = { full: 3, summary: 1, notLoaded: 0 };
const turnOrder = (a: SessionTurn, b: SessionTurn) =>
  a.ordinal - b.ordinal || compareId(a.turnId, b.turnId);
const itemOrder = (a: SessionItem, b: SessionItem) =>
  a.ordinal - b.ordinal ||
  a.ordinalInFrame - b.ordinalInFrame ||
  compareId(a.itemId, b.itemId) ||
  compareId(a.turnId, b.turnId);

function summaryItem(i: SessionItem) {
  switch (i.type) {
    case "question":
    case "approval":
      return i.status === "waiting" || i.status === "inProgress";
    case "notice":
      return !i.parentItemId && i.level === "error";
    case "userMessage":
      return !i.parentItemId && !i.steer && !i.withinRun;
    case "agentMessage":
      return !i.parentItemId;
    default:
      return false;
  }
}

/** changes has no view parameter. Select the visible addresses without
 * reinterpreting any tool content or changing the normalized rows. */
export function visibleItems(
  { items, turns }: ChangeSet,
  full: (id: string) => boolean,
): SessionItem[] {
  const replies = new Map<string, string>();
  const first = new Map<string, string>();
  for (const t of turns) {
    if (t.finalAgentItemId || t.status === "completed")
      replies.set(t.turnId, t.finalAgentItemId ?? "");
    if (t.firstUserItemId) first.set(t.turnId, t.firstUserItemId);
  }
  for (let index = items.length - 1; index >= 0; index--) {
    const i = items[index]!;
    if (!i.parentItemId && i.type === "agentMessage" && !replies.has(i.turnId))
      replies.set(i.turnId, i.itemId);
  }
  return items.filter((i) => {
    if (full(i.turnId)) return true;
    if (!summaryItem(i)) return false;
    if (i.type === "agentMessage") return i.itemId === replies.get(i.turnId);
    if (i.type === "userMessage") return !first.has(i.turnId) || i.itemId === first.get(i.turnId);
    return true;
  });
}

/** A turn's array is only a page. Keep bodies separately, including pending
 * children returned inside summaries. Equal revisions prefer richer reads. */
export class History {
  turns: Map<string, SessionTurn> = new Map();
  origins = new Map<string, Options<"session-v2/turns/list">>();
  items: Map<string, SessionItem> = new Map();
  removed: Map<string, Removal> = new Map();
  private ranks = new Map<string, number>();
  private costs = new Map<string, number>();
  private size = 0;
  evicted = false;
  olderCursor?: string;
  anchor?: { turnId: string; itemId?: string };
  // When eviction discards a revision fence, outstanding older pages retire with it.
  revision = 0;
  session: SessionDirectoryEntry;
  readonly incarnation: string;
  watermark: number;
  constructor(
    open: Opened,
    private options: ClientOptions,
  ) {
    this.session = open.session;
    this.incarnation = open.incarnation;
    this.watermark = open.watermark;
    this.olderCursor = open.backwardsCursor;
    for (const turn of open.turns) this.putTurn(turn);
    this.trim();
  }
  private charge(key: string, row?: object) {
    this.size -= this.costs.get(key) ?? 0;
    if (!row) {
      this.costs.delete(key);
      return;
    }
    const cost = bytes(JSON.stringify(row));
    this.costs.set(key, cost);
    this.size += cost;
  }
  putTurn(turn: SessionTurn) {
    const { items, itemsView, turnId, ...base } = turn,
      old = this.turns.get(turnId);
    const view =
      old?.itemsView && views[old.itemsView] > views[itemsView ?? "notLoaded"]
        ? old.itemsView
        : (itemsView ?? old?.itemsView);
    const next =
      old && old.updatedOrdinal > turn.updatedOrdinal
        ? { ...old, itemsView: view }
        : { ...base, turnId, itemsView: view };
    this.turns.set(turnId, next);
    this.charge("t" + turnId, next);
    for (const row of items ?? [])
      if (row.turnId === turnId) this.putItem(row, views[itemsView ?? "full"]);
  }
  putItem(item: SessionItem, rank = 3) {
    const key = address(item),
      old = this.items.get(key);
    if ((this.removed.get(key)?.removedOrdinal ?? -1) >= item.updatedOrdinal) return;
    if (
      old &&
      (old.updatedOrdinal > item.updatedOrdinal ||
        (old.updatedOrdinal === item.updatedOrdinal && (this.ranks.get(key) ?? 0) > rank))
    )
      return;
    this.removed.delete(key);
    this.items.set(key, item);
    this.ranks.set(key, rank);
    this.charge(key, item);
  }
  remove(row: Removal) {
    const key = address(row);
    if (
      (this.removed.get(key)?.removedOrdinal ?? -1) >= row.removedOrdinal ||
      (this.items.get(key)?.updatedOrdinal ?? -1) > row.removedOrdinal
    )
      return;
    this.items.delete(key);
    this.ranks.delete(key);
    this.removed.set(key, row);
    this.charge(key, row);
  }
  apply(batch: ChangeSet, full: (id: string) => boolean) {
    for (const t of batch.turns) this.putTurn(t);
    for (const i of batch.items) {
      if (full(i.turnId)) this.putItem(i);
      else if (summaryItem(i)) this.putItem(i, 1);
      else if (this.items.has(address(i))) this.putItem(i, 1);
    }
    for (const r of batch.removed) this.remove(r);
    this.trim();
  }
  view(batch: ChangeSet, live: Map<string, SessionItem>): ChangeSet {
    const turns = new Map(this.turns),
      items = new Map(this.items),
      removed = new Map(this.removed);
    for (const t of batch.turns) {
      const old = turns.get(t.turnId);
      if (!old || old.updatedOrdinal <= t.updatedOrdinal)
        turns.set(t.turnId, { ...t, itemsView: t.itemsView ?? old?.itemsView });
    }
    for (const i of batch.items) {
      const key = address(i);
      if (
        (removed.get(key)?.removedOrdinal ?? -1) >= i.updatedOrdinal ||
        (items.get(key)?.updatedOrdinal ?? -1) > i.updatedOrdinal
      )
        continue;
      removed.delete(key);
      items.set(key, i);
    }
    for (const r of batch.removed) {
      const key = address(r);
      if (
        (items.get(key)?.updatedOrdinal ?? -1) > r.removedOrdinal ||
        (removed.get(key)?.removedOrdinal ?? -1) >= r.removedOrdinal
      )
        continue;
      removed.set(key, r);
      items.delete(key);
    }
    for (const [key, i] of live)
      if (!removed.has(key) && (items.get(key)?.updatedOrdinal ?? -1) <= i.updatedOrdinal)
        items.set(key, i);
    return {
      turns: [...turns.values()].sort(turnOrder),
      items: [...items.values()].sort(itemOrder),
      removed: [...removed.values()].sort(
        (a, b) =>
          a.removedOrdinal - b.removedOrdinal ||
          compareId(a.turnId, b.turnId) ||
          compareId(a.itemId, b.itemId),
      ),
    };
  }

  /** Bound historical bodies independently of the eight-session LRU. Keep
   * the viewport and the page just fetched. A single visible row may exceed
   * a user-specified budget. Evicted intervals can be paged again. */
  trim(focus?: string) {
    const max = this.options.historyBytes ?? 4 * 1024 * 1024,
      count = this.options.historyTurns ?? 80;
    if (this.size <= max && this.turns.size <= count) return;
    const turns = [...this.turns.values()].sort(turnOrder);
    const keep = focus ?? turns[turns.length - 1]?.turnId;
    const remove = new Set<string>();
    for (const t of turns) {
      if (this.size <= max && this.turns.size <= count) break;
      if (t.turnId === this.anchor?.turnId || t.turnId === keep) continue;
      this.turns.delete(t.turnId);
      this.origins.delete(t.turnId);
      this.charge("t" + t.turnId);
      remove.add(t.turnId);
      for (const [k, i] of this.items) if (i.turnId === t.turnId) this.drop(k);
    }
    for (const [k, r] of this.removed)
      if (remove.has(r.turnId) || this.size > max) {
        this.removed.delete(k);
        this.charge(k);
      }
    if (this.size > max)
      for (const [k, i] of this.items) {
        if (this.size <= max || this.items.size === 1) break;
        if (i.turnId === this.anchor?.turnId && i.itemId === this.anchor.itemId) continue;
        this.drop(k);
        const t = this.turns.get(i.turnId);
        if (t) this.turns.set(i.turnId, { ...t, itemsView: "notLoaded" });
      }
    this.revision++;
    this.evicted = true;
  }
  private drop(k: string) {
    this.items.delete(k);
    this.ranks.delete(k);
    this.charge(k);
  }
}
