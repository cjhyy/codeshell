import { stepItem, stepLine } from "./turn-parts.js";
import {
  type SessionItem,
  type SessionTurn,
  type ItemsView,
  type SessionDirectoryEntry,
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
export const turnOrder = (a: SessionTurn, b: SessionTurn) =>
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
    case "agentMessage":
    case "subAgent":
      return !i.parentItemId;
    default:
      return stepItem(i);
  }
}
/** changes has no view parameter. Select the visible addresses without
 * reinterpreting any tool content or changing the normalized rows. */
export function visibleItems(
  { items, turns }: ChangeSet,
  full: (id: string) => boolean,
): SessionItem[] {
  const continued = new Set<string>();
  const first = new Map<string, string>();
  for (const t of turns) if (t.firstUserItemId) first.set(t.turnId, t.firstUserItemId);
  // Live items may arrive before the updated turn counts. Keep every user
  // message once the conversation includes a top-level follow-up.
  for (const i of items)
    if (
      i.type === "userMessage" &&
      !i.parentItemId &&
      (i.steer || i.withinRun || (first.has(i.turnId) && first.get(i.turnId) !== i.itemId))
    )
      continued.add(i.turnId);
  return items.filter((i) => {
    if (full(i.turnId)) return true;
    if (!summaryItem(i)) return false;
    if (continued.has(i.turnId)) return true;
    if (i.type === "userMessage") return !first.has(i.turnId) || i.itemId === first.get(i.turnId);
    return true;
  });
}

/** How many replies of a turn `items` lacks: a long turn's summary leaves out
 * the oldest ones, and an older Host sends only the last one. */
export function missingReplies(turn: SessionTurn, items: readonly SessionItem[]): number {
  const held = items.filter(
    (i) => i.type === "agentMessage" && i.turnId === turn.turnId && !i.parentItemId,
  ).length;
  return Math.max(0, (turn.stats.byType.agentMessage ?? 0) - held);
}

export type Direction = "asc" | "desc";
export type TurnRequest = Options<"session-v2/turns/list">;
type TurnPage = { data: SessionTurn[]; nextCursor?: string; backwardsCursor?: string };

/** A turn's array is only a page. Keep bodies separately, including pending
 * children returned inside summaries. Equal revisions prefer richer reads. */
export class History {
  turns: Map<string, SessionTurn> = new Map();
  origins = new Map<string, TurnRequest>();
  private reverse = new Map<string, TurnRequest>();
  // Undefined denotes a real end. A route without a cursor starts at the
  // corresponding Host edge, e.g. a partially retained initial open.
  edges: Partial<Record<Direction, TurnRequest>> = {};
  get olderCursor() {
    return this.edges.desc?.cursor;
  }
  get newerCursor() {
    return this.edges.asc?.cursor;
  }
  items: Map<string, SessionItem> = new Map();
  removed: Map<string, Removal> = new Map();
  private ranks = new Map<string, number>();
  private costs = new Map<string, number>();
  private size = 0;
  evicted = false;
  /** Unfinished steps of finished turns already asked for, found or not. */
  readonly openRead = new Set<string>();
  anchor?: { turnId: string; itemId?: string };
  // When eviction discards a revision fence, outstanding older pages retire with it.
  revision = 0;
  // A change outside the retained interval does not leave a row fence.
  // In-flight turn pages must be read again if they overlap such a change.
  outsideRevision = 0;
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
    if (open.backwardsCursor)
      this.edges.desc = { cursor: open.backwardsCursor, sortDirection: "desc" };
    for (const turn of open.turns) this.putTurn(turn);
    this.trim();
  }
  private ordered(): SessionTurn[] {
    return [...this.turns.values()].sort(turnOrder);
  }
  edge(dir: Direction): SessionTurn | undefined {
    const sorted = this.ordered();
    return dir === "desc" ? sorted[0] : sorted.at(-1);
  }
  /** Opposite cursors include the first row. Keep both routes while their
   * originating rows survive, so an eviction inside a page is reversible. */
  ingest(
    page: TurnPage,
    params: TurnRequest,
    dir: Direction,
    mode: "extend" | "seek" | "overlap" = "extend",
  ) {
    const { data, backwardsCursor, nextCursor } = page;
    const opposite = dir === "desc" ? "asc" : "desc";
    const sign = dir === "asc" ? 1 : -1;
    const first = data[0],
      last = data.at(-1);
    const extendsStart =
      mode === "overlap" && first && turnOrder(first, this.edge(opposite)!) * sign < 0;
    const extendsEnd = mode !== "overlap" || (last && turnOrder(last, this.edge(dir)!) * sign > 0);
    if (mode === "seek" || extendsStart)
      this.edges[opposite] = params.cursor
        ? { cursor: backwardsCursor, sortDirection: opposite }
        : undefined;
    if (mode === "seek") {
      for (const t of this.turns.values()) this.dropTurn(t.turnId);
      this.evicted = true;
      this.revision++;
    }
    for (const t of data) {
      this.putTurn(t);
      this.origins.set(t.turnId, { ...params, sortDirection: dir });
    }
    if (first && backwardsCursor)
      this.reverse.set(first.turnId, { cursor: backwardsCursor, sortDirection: opposite });
    if (extendsEnd)
      this.edges[dir] = nextCursor ? { cursor: nextCursor, sortDirection: dir } : undefined;
    this.trim(first?.turnId, extendsStart ? opposite : dir);
  }
  private resume(dir: Direction, retained: SessionTurn[]): TurnRequest {
    // Seek from the nearest retained page on the safe side of the cut.
    const rows = dir === "desc" ? retained : [...retained].reverse();
    for (const t of rows) {
      for (const route of [this.reverse.get(t.turnId), this.origins.get(t.turnId)]) {
        if (route?.sortDirection === dir) return { cursor: route.cursor, sortDirection: dir };
      }
    }
    return { sortDirection: dir };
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
  /** Keeps the newer step index: a turn's own changes arrive without one. */
  private steps(old: SessionTurn | undefined, turn: SessionTurn): Pick<SessionTurn, "steps"> {
    const steps =
      turn.steps && (!old?.steps || turn.steps.through >= old.steps.through)
        ? turn.steps
        : old?.steps;
    if (steps) return { steps };
    // A turn that begins after what was read has all of its steps still to come.
    return !old && !turn.itemsView && turn.ordinal > this.watermark
      ? { steps: { through: turn.ordinal - 1, groups: [] } }
      : {};
  }
  /** A turn's own changes repeat its pages only when there are new ones. */
  private sources(old: SessionTurn | undefined, turn: SessionTurn): Pick<SessionTurn, "sources"> {
    const sources = turn.sources ?? old?.sources;
    return sources ? { sources } : {};
  }
  putTurn(turn: SessionTurn) {
    const { items, itemsView, turnId, ...rest } = turn,
      old = this.turns.get(turnId);
    const { agents, ...steps } = turn.steps ?? {};
    const base = {
      ...rest,
      ...this.steps(old, turn.steps ? { ...turn, steps: steps as SessionTurn["steps"] } : turn),
      ...this.sources(old, turn),
    };
    const view =
      old?.itemsView && views[old.itemsView] > views[itemsView ?? "notLoaded"]
        ? old.itemsView
        : (itemsView ?? old?.itemsView);
    const next =
      old && old.updatedOrdinal > turn.updatedOrdinal
        ? {
            ...old,
            itemsView: view,
            ...(base.steps && { steps: base.steps }),
            ...this.sources(turn, old),
          }
        : { ...base, turnId, itemsView: view };
    this.turns.set(turnId, next);
    this.charge("t" + turnId, next);
    for (const row of items ?? [])
      if (row.turnId === turnId) this.putItem(row, views[itemsView ?? "full"]);
    for (const row of agents ?? []) if (row.turnId === turnId) this.putItem(row, 1);
  }
  /** Every item of the turn is here, or with `false` no longer kept complete. */
  whole(turnId: string, complete: boolean) {
    const turn = this.turns.get(turnId);
    if (!turn || (!complete && turn.itemsView !== "full")) return;
    const row = { ...turn, itemsView: complete ? ("full" as const) : ("summary" as const) };
    this.turns.set(turnId, row);
    this.charge("t" + turnId, row);
  }
  tracks(turnId: string) {
    return this.turns.has(turnId) || (!this.edges.asc && !this.edges.desc);
  }
  putItem(item: SessionItem, rank = 3) {
    if (!this.tracks(item.turnId)) return;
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
    const { turns, items, removed } = this.inWindow(batch);
    if (
      turns.length !== batch.turns.length ||
      items.length !== batch.items.length ||
      removed.length !== batch.removed.length
    )
      this.outsideRevision++;
    for (const t of turns) this.putTurn(t);
    for (const i of items) {
      if (full(i.turnId)) this.putItem(i);
      else if (summaryItem(i) || this.items.has(address(i))) this.putItem(stepLine(i), 1);
    }
    for (const r of removed) this.remove(r);
    this.trim();
  }
  /** A live change outside the contiguous interval will be read from
   * history on return to that edge. It must not bridge an evicted interval. */
  private inWindow(batch: ChangeSet): ChangeSet {
    if (!this.turns.size || (!this.edges.asc && !this.edges.desc)) return batch;
    const low = this.edge("desc")!,
      high = this.edge("asc")!;
    const turns = batch.turns.filter(
      (t) =>
        (!this.edges.desc || turnOrder(t, low) >= 0) &&
        (!this.edges.asc || turnOrder(t, high) <= 0),
    );
    const ids = new Set([...this.turns.keys(), ...turns.map((t) => t.turnId)]);
    return {
      turns,
      items: batch.items.filter((i) => ids.has(i.turnId)),
      removed: batch.removed.filter((r) => ids.has(r.turnId)),
    };
  }
  /** The turns of `view`, without its items. */
  turnView(batch: ChangeSet): SessionTurn[] {
    return this.mergedTurns(this.inWindow(batch));
  }
  private mergedTurns(batch: ChangeSet): SessionTurn[] {
    const turns = new Map(this.turns);
    for (const t of batch.turns) {
      const old = turns.get(t.turnId);
      if (!old || old.updatedOrdinal <= t.updatedOrdinal)
        turns.set(t.turnId, {
          ...t,
          ...this.steps(old, t),
          ...this.sources(old, t),
          itemsView: t.itemsView ?? old?.itemsView,
        });
    }
    return [...turns.values()].sort(turnOrder);
  }
  view(batch: ChangeSet, live: Map<string, SessionItem>): ChangeSet {
    batch = this.inWindow(batch);
    const turns = this.mergedTurns(batch),
      shown = new Set(turns.map((t) => t.turnId)),
      items = new Map(this.items),
      removed = new Map(this.removed);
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
      if (
        ((!this.edges.asc && !this.edges.desc) || shown.has(i.turnId)) &&
        !removed.has(key) &&
        (items.get(key)?.updatedOrdinal ?? -1) <= i.updatedOrdinal
      )
        items.set(key, i);
    return {
      turns,
      items: [...items.values()].sort(itemOrder),
      removed: [...removed.values()].sort(
        (a, b) =>
          a.removedOrdinal - b.removedOrdinal ||
          compareId(a.turnId, b.turnId) ||
          compareId(a.itemId, b.itemId),
      ),
    };
  }

  /** Trim only at the two outside edges. The requested end and the reading
   * anchor span a protected interval. When a page alone cannot fit, retain
   * its adjacent prefix and resume from the actual cut, not the wire tail. */
  trim(focus?: string, dir?: Direction) {
    const max = this.options.historyBytes ?? 4 * 1024 * 1024;
    const count = Math.max(1, this.options.historyTurns ?? 80);
    const over = () => this.size > max || this.turns.size > count;
    if (!over()) return;
    const rows = this.ordered();
    const anchor = rows.findIndex((t) => t.turnId === this.anchor?.turnId);
    const target = rows.findIndex((t) => t.turnId === focus);
    const center = anchor >= 0 ? anchor : target >= 0 ? target : rows.length - 1;
    let left = 0,
      right = rows.length - 1;
    const low = dir === "desc" ? 0 : center,
      high = dir === "asc" ? right : center;
    while (over() && left < right) {
      const cutLeft = left < low && (right <= high || center - left >= right - center);
      if (!cutLeft && right <= high) break;
      this.dropTurn(rows[cutLeft ? left++ : right--]!.turnId);
    }
    // The page exceeds a custom budget even on its own. Keep the side
    // contiguous with the viewport. A pinned row must never disappear.
    const pivot = anchor >= 0 ? anchor : dir === "desc" ? right : dir === "asc" ? left : center;
    while (over() && left < right) {
      if (dir && anchor >= 0 && right - left === 1) break;
      const cutLeft = pivot - left > right - pivot;
      this.dropTurn(rows[cutLeft ? left++ : right--]!.turnId);
    }
    const kept = rows.slice(left, right + 1);
    if (left > 0) this.edges.desc = this.resume("desc", kept);
    if (right < rows.length - 1) this.edges.asc = this.resume("asc", kept);
    for (const [key] of this.removed) {
      if (this.size <= max) break;
      this.removed.delete(key);
      this.charge(key);
    }
    for (const [k, i] of this.items) {
      if (this.size <= max || this.items.size === 1) break;
      if (i.turnId === this.anchor?.turnId && i.itemId === this.anchor.itemId) continue;
      this.drop(k);
      const t = this.turns.get(i.turnId);
      if (t) {
        const row = { ...t, itemsView: "notLoaded" as const };
        this.turns.set(i.turnId, row);
        this.charge("t" + i.turnId, row);
      }
    }
    this.revision++;
    this.evicted = true;
  }
  private dropTurn(id: string) {
    this.turns.delete(id);
    this.origins.delete(id);
    this.reverse.delete(id);
    this.charge("t" + id);
    for (const [k, i] of this.items) if (i.turnId === id) this.drop(k);
    for (const [k, r] of this.removed)
      if (r.turnId === id) {
        this.removed.delete(k);
        this.charge(k);
      }
  }
  private drop(k: string) {
    this.items.delete(k);
    this.ranks.delete(k);
    this.charge(k);
  }
}
