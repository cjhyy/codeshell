import type { SessionItem, SessionItemOf, SessionTurn } from "@cjhyy/code-shell-core/session-v2";
import {
  missingReplies,
  teamEntries,
  turnParts,
  turnState,
  unplacedSteps,
  type StepsPart,
  type TeamEntry,
  type TeamScope,
  type TurnState,
} from "../../src/session/client.js";
import type { HubOptimisticInput, HubSessionFeed } from "./types.js";

export type HubSessionRow =
  | { kind: "item"; id: string; item: SessionItem; incoming?: true; team?: TeamEntry }
  /** Neighbouring steps, folded behind one line where they happened. */
  | { kind: "steps"; id: string; turnId: string; part: StepsPart }
  /** The files the whole turn changed. `item` holds their diffs once it was read. */
  | { kind: "changes"; id: string; turn: SessionTurn; item?: SessionItemOf<"fileChange"> }
  /** The web pages the turn and its sub-agents used, below its answer. */
  | { kind: "sources"; id: string; turnId: string; sources: NonNullable<SessionTurn["sources"]> }
  | { kind: "turn"; id: string; turn: SessionTurn }
  /** The model that answered the turn, with its state now. */
  | { kind: "status"; id: string; turn: SessionTurn; state: TurnState }
  /** Replies its summary left out, or with 0 steps an older Host cannot place. */
  | { kind: "missing"; id: string; turnId: string; count: number }
  | { kind: "input"; id: string; input: HubOptimisticInput };

/** An item is identified by its turn: item ids repeat across turns. */
export const hubItemKey = (item: { turnId: string; itemId: string }) =>
  JSON.stringify(["item", item.turnId, item.itemId]);

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Display order only; the controlled feed remains the single history. */
export function hubSessionRows(feed: HubSessionFeed, team?: TeamScope): HubSessionRow[] {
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
  const entries = team && teamEntries(items, team);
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
    for (const item of list)
      if (item.type === "userMessage" && item.clientMessageId) confirmed.add(item.clientMessageId);
    const changed = turn?.stats?.changedFiles;
    const changes = changed?.count
      ? list.find(
          (item): item is SessionItemOf<"fileChange"> =>
            item.type === "fileChange" && item.scope === "turn",
        )
      : undefined;
    const parts = turn
      ? turnParts(
          turn,
          list.filter((item) => item !== changes),
          entries && ((item) => (entries.has(item) ? "entry" : undefined)),
        )
      : list.map((item) => ({ kind: "item" as const, id: item.itemId, item }));
    const count = turn && feed.expandTurn ? missingReplies(turn, list) : 0;
    const unplaced = !count && !!turn && !!feed.expandTurn && unplacedSteps(turn, parts);
    const missing = () =>
      rows.push({ kind: "missing", id: JSON.stringify(["missing", turnId]), turnId, count });
    // The oldest replies are the ones left out, so they belong right after the question.
    const after = count || unplaced ? (list[0]?.itemId === turn?.firstUserItemId ? 1 : 0) : -1;
    if (after === 0) missing();
    for (const [index, part] of parts.entries()) {
      const entry = part.kind === "item" ? entries?.get(part.item) : undefined;
      if (part.kind === "item")
        rows.push({
          kind: "item",
          id: hubItemKey(part.item),
          item: part.item,
          ...(entry && { team: entry }),
          ...(turn?.trigger === "hostMessage" &&
            turn.firstUserItemId === part.item.itemId && { incoming: true as const }),
        });
      else
        rows.push({ kind: "steps", id: JSON.stringify(["steps", turnId, part.id]), turnId, part });
      if (index + 1 === after) missing();
    }
    if (changed?.count)
      rows.push({
        kind: "changes",
        id: JSON.stringify(["changes", turnId]),
        turn: turn!,
        item: changes,
      });
    if (turn?.sources?.length)
      rows.push({
        kind: "sources",
        id: JSON.stringify(["sources", turnId]),
        turnId,
        sources: turn.sources,
      });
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
