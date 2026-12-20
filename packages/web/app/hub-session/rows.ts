import type { SessionItem, SessionTurn } from "@cjhyy/code-shell-core/session-v2";
import type { HubOptimisticInput, HubSessionFeed } from "./types.js";

export type HubSessionRow =
  | { kind: "item"; id: string; item: SessionItem }
  | { kind: "turn"; id: string; turn: SessionTurn }
  | { kind: "input"; id: string; input: HubOptimisticInput };

/** An item is identified by its turn: item ids repeat across turns. */
export const hubItemKey = (item: { turnId: string; itemId: string }) =>
  JSON.stringify(["item", item.turnId, item.itemId]);

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Display order only; the controlled feed remains the single history. */
export function hubSessionRows(feed: HubSessionFeed): HubSessionRow[] {
  const turns = [...feed.turns].sort((a, b) => a.ordinal - b.ordinal || byId(a.turnId, b.turnId));
  const items = feed.items
    .filter((item) => item.parentItemId === undefined)
    .sort(
      (a, b) =>
        a.ordinal - b.ordinal ||
        a.ordinalInFrame - b.ordinalInFrame ||
        byId(a.itemId, b.itemId) ||
        byId(a.turnId, b.turnId),
    );
  const grouped = new Map<string, SessionItem[]>();
  for (const turn of turns) grouped.set(turn.turnId, []);
  for (const item of items) {
    const list = grouped.get(item.turnId);
    if (list) list.push(item);
    else grouped.set(item.turnId, [item]);
  }
  const turnById = new Map(turns.map((turn) => [turn.turnId, turn]));
  const rows: HubSessionRow[] = [];
  const confirmed = new Set<string>();
  for (const [turnId, list] of grouped) {
    for (const item of list) {
      if (item.type === "userMessage" && item.clientMessageId) confirmed.add(item.clientMessageId);
      rows.push({ kind: "item", id: hubItemKey(item), item });
    }
    const turn = turnById.get(turnId);
    if (turn && (turn.status === "failed" || turn.status === "interrupted"))
      rows.push({ kind: "turn", id: JSON.stringify(["turn", turnId]), turn });
  }
  for (const input of feed.optimistic ?? [])
    if (!confirmed.has(input.clientMessageId))
      rows.push({ kind: "input", id: JSON.stringify(["input", input.clientMessageId]), input });
  return rows;
}
