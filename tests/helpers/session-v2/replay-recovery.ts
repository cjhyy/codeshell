/**
 * Path 3: a client that read a prefix catches up through `sessions/changes`.
 * The client keeps rows by id and replaces them from each page; it never
 * replays events and never sees the server's snapshot. Every page is checked
 * against the published v3 schema before it is applied.
 *
 *   const client = ReplayClient.from(prefixIndex, sessionId);
 *   recover(client, (since, limit) => server.changes(sessionId, since, limit), {
 *     limit: 1,
 *     beforePage: (n) => n === 1 && server.project(sessionId, laterFrames),  // update mid-paging
 *     deliver: (n) => (n === 0 ? "drop" : "apply"),                           // fault injection
 *   });
 *   client.view();                                // compare with the live view
 */
import { sessionV3 } from "../../../packages/core/src/protocol/session-v2.js";
import type { FoldSnapshot } from "../../../packages/core/src/session/item-fold/index.js";
import type { ReplayIndex } from "./replay-index.js";
import { viewOf, type ReplayView } from "./replay-cases.js";

const changesResult = sessionV3["session-v2/sessions/changes"].result;
type Position = number | string;

export class ReplayClient {
  private constructor(
    readonly snapshot: FoldSnapshot,
    /** The last watermark this client fully read. */
    public watermark: number,
  ) {}

  static prefix(snapshot: FoldSnapshot, watermark: number) {
    return new ReplayClient(snapshot, watermark);
  }

  /** What a client holds after reading everything the index had at that time. */
  static from(index: ReplayIndex, sessionId: string): ReplayClient {
    return new ReplayClient(index.snapshot(sessionId), index.watermark(sessionId));
  }

  /** Replace by id. Arrival order carries no meaning; positions are on the rows. */
  apply(page: unknown): { next: Position; more: boolean; entries: number } {
    const result = changesResult.parse(page);
    if (result.reset) throw new Error("This replay does not exercise the reset budget");
    const { turns, items } = this.snapshot;
    for (const turn of result.turns) {
      if (turn.items !== undefined || turn.itemsView !== undefined)
        throw new Error("A changes page must not carry a turn's items");
      turns[turn.turnId] = turn;
    }
    const drop = (turnId: string, itemId: string) =>
      (this.snapshot.removed = this.snapshot.removed.filter(
        (entry) => entry.turnId !== turnId || entry.itemId !== itemId,
      ));
    for (const item of result.items) {
      (items[item.turnId] ??= {})[item.itemId] = item;
      drop(item.turnId, item.itemId);
    }
    for (const entry of result.removed) {
      const held = items[entry.turnId]?.[entry.itemId];
      if (held && held.updatedOrdinal > entry.removedOrdinal) continue;
      if (held) delete items[entry.turnId]![entry.itemId];
      drop(entry.turnId, entry.itemId);
      this.snapshot.removed.push(entry);
    }
    return {
      next: result.next,
      more: result.more,
      entries: result.turns.length + result.items.length + result.removed.length,
    };
  }

  view(): ReplayView {
    return viewOf(this.snapshot);
  }
}

export interface RecoverOptions {
  limit: number;
  /** Runs before request `index`: advance the server here to update rows mid-paging. */
  beforePage?: (index: number) => void;
  /** `drop` loses the response, so the same position is asked again; `twice` applies it twice. */
  deliver?: (index: number) => "apply" | "drop" | "twice";
}

/** Pages from the client's watermark until `more` is false, then advances the watermark. */
export function recover(
  client: ReplayClient,
  read: (since: Position, limit: number) => unknown,
  options: RecoverOptions,
): { requests: number; pages: number; entries: number } {
  const start = client.watermark;
  let since: Position = start;
  let requests = 0;
  let pages = 0;
  let entries = 0;
  for (;;) {
    if (requests > 100_000) throw new Error("Recovery did not finish");
    options.beforePage?.(requests);
    const page = read(since, options.limit);
    const fate = options.deliver?.(requests) ?? "apply";
    requests++;
    if (fate === "drop") continue;
    const parsed = changesResult.parse(page);
    if (parsed.reset) throw new Error("Unexpected reset");
    for (const row of [...parsed.turns, ...parsed.items])
      if (row.updatedOrdinal <= start) throw new Error("A row at or before the client's watermark");
    for (const row of parsed.removed)
      if (row.removedOrdinal <= start) throw new Error("A removal the client already has");
    const applied = client.apply(page);
    if (fate === "twice") client.apply(page);
    if (applied.entries > options.limit) throw new Error("Page over its limit");
    pages++;
    entries += applied.entries;
    since = applied.next;
    if (applied.more) continue;
    if (typeof applied.next !== "number") throw new Error("The last page must give a watermark");
    client.watermark = applied.next;
    return { requests, pages, entries };
  }
}
