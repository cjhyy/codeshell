import type { SessionItem, SessionTurn } from "@cjhyy/code-shell-core/session-v2";
import { missingReplies, turnState, type TurnState } from "../../src/session/client.js";
import type { HubOptimisticInput, HubSessionFeed } from "./types.js";

export type HubSessionRow =
  | { kind: "item"; id: string; item: SessionItem }
  | { kind: "turn"; id: string; turn: SessionTurn }
  /** The model that answered the turn, with its state now. */
  | { kind: "status"; id: string; turn: SessionTurn; state: TurnState }
  /** Replies of the turn that its summary left out, where they belong. */
  | { kind: "missing"; id: string; turnId: string; count: number }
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
    const turn = turnById.get(turnId);
    const count = turn && feed.expandTurn ? missingReplies(turn, list) : 0;
    const missing = () =>
      rows.push({ kind: "missing", id: JSON.stringify(["missing", turnId]), turnId, count });
    // The oldest replies are the ones left out, so they belong right after the question.
    const after = count ? (list[0]?.itemId === turn?.firstUserItemId ? 1 : 0) : -1;
    if (after === 0) missing();
    for (const [index, item] of list.entries()) {
      if (item.type === "userMessage" && item.clientMessageId) confirmed.add(item.clientMessageId);
      rows.push({ kind: "item", id: hubItemKey(item), item });
      if (index + 1 === after) missing();
    }
    // Its own line already says that a turn was stopped.
    if (turn && (turn.status === "failed" || (turn.status === "interrupted" && !turn.model)))
      rows.push({ kind: "turn", id: JSON.stringify(["turn", turnId]), turn });
    if (turn?.model) {
      const id = JSON.stringify(["status", turnId]);
      rows.push({ kind: "status", id, turn, state: turnState(turn, list) });
    }
  }
  for (const input of feed.optimistic ?? [])
    if (!confirmed.has(input.clientMessageId))
      rows.push({ kind: "input", id: JSON.stringify(["input", input.clientMessageId]), input });
  return rows;
}
