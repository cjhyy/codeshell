/**
 * Reference application of fold ops to an in-memory index, plus the bounded
 * field helpers the fold shares with it. The SQLite projector and the client
 * store follow the same rules; tests compare against this one.
 */
import type { SessionItem, ToolArguments } from "../../protocol/session-v3-items.js";
import { idTable } from "./id-table.js";
import { sessionItemLimits } from "./limits.js";
import { mergeSources } from "./sources.js";
import type { FoldOp, FoldSnapshot, LargeText, TurnRow } from "./types.js";
import { compareIds, utf8Length, utf8Prefix } from "./utf8.js";

// Cache only the byte length of an immutable preview. After JSON recovery the
// first append measures it once. Subsequent appends scan just the fresh suffix.
const measured = new WeakMap<LargeText, number>();

function highAtEnd(text: string): boolean {
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xd800 && last <= 0xdbff;
}

function preview(text: string, bytes: number, units: number, high: boolean): LargeText {
  if (units === text.length) {
    const field = { text };
    measured.set(field, bytes);
    return field;
  }
  return {
    text,
    truncated: true,
    totalLength: bytes,
    ...(units !== bytes ? { utf16Length: units } : {}),
    ...(high ? { trailingHighSurrogate: true as const } : {}),
  };
}

export function boundedText(
  text: string,
  limit: number = sessionItemLimits.largeField,
  totalLength: number = utf8Length(text),
): LargeText {
  const cut = totalLength > limit ? utf8Prefix(text, limit) : text;
  if (totalLength > limit && cut === text) return { text, truncated: true, totalLength };
  return preview(cut, totalLength, text.length, highAtEnd(text));
}

/** Offsets address the full string, even when only a UTF-8 preview remains. */
export function appendLargeText(current: LargeText, offset: number, delta: string): LargeText {
  const held = current.utf16Length ?? current.totalLength ?? current.text.length;
  if (offset > held) throw new RangeError("Missing text before delta");
  const fresh = delta.slice(held - offset);
  if (!fresh) return current;
  const bytes = current.totalLength ?? measured.get(current) ?? utf8Length(current.text);
  const first = fresh.charCodeAt(0);
  const paired =
    first >= 0xdc00 &&
    first <= 0xdfff &&
    (current.truncated ? current.trailingHighSurrogate : highAtEnd(current.text));
  // A surrogate pair split between frames costs four bytes, not two replacements.
  const total = bytes + utf8Length(fresh) - (paired ? 2 : 0);
  let text = current.text;
  if (!current.truncated) {
    if (total <= sessionItemLimits.largeField) text += fresh;
    else if (paired)
      text =
        text.slice(0, -1) +
        utf8Prefix(text.slice(-1) + fresh, sessionItemLimits.largeField - bytes + 3);
    else text += utf8Prefix(fresh, sessionItemLimits.largeField - bytes);
  }
  return preview(text, total, held + fresh.length, highAtEnd(fresh));
}

export function serializeArguments(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(args) ?? "{}";
  } catch {
    return "{}";
  }
}

export function boundedArguments(args: Record<string, unknown>): ToolArguments {
  const serialized = serializeArguments(args);
  const bytes = utf8Length(serialized);
  return bytes <= sessionItemLimits.largeField
    ? { value: JSON.parse(serialized) }
    : {
        preview: utf8Prefix(serialized, sessionItemLimits.largeField),
        truncated: true,
        totalLength: bytes,
      };
}

export function createFoldSnapshot(): FoldSnapshot {
  return { turns: idTable(), items: idTable(), removed: [] };
}

/** A restored snapshot may have ordinary objects at either level. Only
 * normalize the touched turn, and never create a bucket for a missing patch. */
export function turnItems(snapshot: FoldSnapshot, turnId: string) {
  if (!Object.hasOwn(snapshot.items, turnId)) return;
  const items = snapshot.items[turnId]!;
  return Object.getPrototypeOf(items) === null ? items : (snapshot.items[turnId] = idTable(items));
}

function defined<T extends object>(fields: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

/** Mutates `snapshot`. Applying the same ops again leaves it unchanged. */
/**
 * The ids one removal names, in its order, then those its `since` reaches in
 * placement order. `items` must hold every item of the turn that `since` can
 * reach; the SQLite projector loads them first. Items updated after the
 * removal are skipped by the caller, as for named ones.
 */
export function removedItemIds(
  items: Readonly<Record<string, SessionItem>> | undefined,
  op: Extract<FoldOp, { op: "removeItems" }>,
): string[] {
  const { since } = op;
  if (!since || !items) return op.itemIds;
  const named = new Set(op.itemIds);
  const reached = Object.values(items)
    .filter(
      (item) =>
        (item.type === "agentMessage" || item.type === "reasoning") &&
        item.parentItemId === since.parentItemId &&
        !named.has(item.itemId) &&
        (item.ordinal > since.ordinal ||
          (item.ordinal === since.ordinal && item.ordinalInFrame >= since.ordinalInFrame)),
    )
    .sort(
      (a, b) =>
        a.ordinal - b.ordinal ||
        a.ordinalInFrame - b.ordinalInFrame ||
        compareIds(a.itemId, b.itemId),
    );
  return [...op.itemIds, ...reached.map((item) => item.itemId)];
}

export function applyFoldOps(snapshot: FoldSnapshot, ops: readonly FoldOp[]): FoldSnapshot {
  snapshot.turns = idTable(snapshot.turns);
  snapshot.items = idTable(snapshot.items);
  for (const op of ops) {
    switch (op.op) {
      case "startTurn": {
        const existing = snapshot.turns[op.turn.turnId];
        if (!existing) snapshot.turns[op.turn.turnId] = op.turn;
        break;
      }
      case "patchTurn":
      case "endTurn": {
        const turn = snapshot.turns[op.turnId];
        if (!turn || turn.updatedOrdinal > op.updatedOrdinal) break;
        snapshot.turns[op.turnId] = {
          ...turn,
          ...defined(op.fields),
          // A patch names the pages one event added.
          ...(op.fields.sources && { sources: mergeSources(turn.sources, op.fields.sources) }),
          updatedOrdinal: Math.max(turn.updatedOrdinal, op.updatedOrdinal),
        };
        break;
      }
      case "upsertItem": {
        const { turnId, itemId } = op.item;
        const items =
          turnItems(snapshot, turnId) ?? (snapshot.items[turnId] = idTable<SessionItem>());
        const existing = items[itemId];
        if (existing && existing.updatedOrdinal > op.item.updatedOrdinal) break;
        if (
          snapshot.removed.some(
            (entry) =>
              entry.turnId === turnId &&
              entry.itemId === itemId &&
              entry.removedOrdinal > op.item.updatedOrdinal,
          )
        )
          break;
        items[itemId] = existing ? { ...op.item, ...position(existing) } : op.item;
        snapshot.removed = snapshot.removed.filter(
          (entry) => entry.turnId !== turnId || entry.itemId !== itemId,
        );
        break;
      }
      case "patchItem": {
        const items = turnItems(snapshot, op.turnId);
        const item = items?.[op.itemId];
        if (!items || !item || item.updatedOrdinal > op.updatedOrdinal) break;
        const patched: Record<string, unknown> = { ...item };
        for (const key of op.clear ?? []) delete patched[key];
        const receipt =
          op.receiptFrom && turnItems(snapshot, op.receiptFrom.turnId)?.[op.receiptFrom.itemId];
        if (op.receiptFrom && !receipt) break;
        if (receipt) {
          for (const key of [
            "status",
            "completedAt",
            "result",
            "error",
            "exitCode",
            "signal",
            "cancelled",
            "command",
          ] as const)
            if (key in receipt) patched[key] = receipt[key];
        }
        const next = {
          ...patched,
          ...defined(op.fields),
          ...address(item),
          updatedOrdinal: Math.max(item.updatedOrdinal, op.updatedOrdinal),
        };
        if (item.parentItemId === undefined) delete next.parentItemId;
        items[op.itemId] = next as SessionItem;
        break;
      }
      case "appendItem": {
        const items = turnItems(snapshot, op.turnId);
        const item = items?.[op.itemId];
        if (
          !items ||
          !item ||
          item.updatedOrdinal > op.updatedOrdinal ||
          (item.type !== "agentMessage" && item.type !== "reasoning")
        )
          break;
        items[op.itemId] = {
          ...item,
          text: appendLargeText(item.text, op.offset, op.delta),
          updatedOrdinal: Math.max(item.updatedOrdinal, op.updatedOrdinal),
        } as SessionItem;
        break;
      }
      case "removeItems": {
        const items = turnItems(snapshot, op.turnId);
        for (const itemId of removedItemIds(items, op)) {
          if (!items?.[itemId] || items[itemId].updatedOrdinal > op.ordinal) continue;
          delete items[itemId];
          snapshot.removed.push({ turnId: op.turnId, itemId, removedOrdinal: op.ordinal });
        }
        break;
      }
    }
  }
  return snapshot;
}

const position = ({ ordinal, ordinalInFrame }: SessionItem) => ({ ordinal, ordinalInFrame });

/** What no patch may change: where an item is, what it is, and where it first appeared. */
function address(item: SessionItem) {
  const { itemId, turnId, type, parentItemId, source } = item;
  return { itemId, turnId, type, parentItemId, source, ...position(item) };
}

/** Display and paging order. It never depends on the order changes arrived in. */
function compareItems(a: SessionItem, b: SessionItem): number {
  return (
    a.ordinal - b.ordinal || a.ordinalInFrame - b.ordinalInFrame || compareIds(a.itemId, b.itemId)
  );
}

function ordered(snapshot: FoldSnapshot, turnId: string): SessionItem[] {
  return Object.values(snapshot.items[turnId] ?? {}).sort(compareItems);
}

/** Turns in order, each with its top-level items (`itemsView: "full"`). */
export function listTurns(snapshot: FoldSnapshot): (TurnRow & { items: SessionItem[] })[] {
  return Object.values(snapshot.turns)
    .sort((a, b) => a.ordinal - b.ordinal || compareIds(a.turnId, b.turnId))
    .map((turn) => ({
      ...turn,
      items: ordered(snapshot, turn.turnId).filter((item) => item.parentItemId === undefined),
    }));
}

/** What `items/list { parentItemId }` returns for a sub-agent. */
export function listChildren(
  snapshot: FoldSnapshot,
  turnId: string,
  parentItemId: string,
): SessionItem[] {
  return ordered(snapshot, turnId).filter((item) => item.parentItemId === parentItemId);
}

/** Top-level messages beyond the original prompt include steers and in-run answers. */
export function hasFollowUps(turn: Pick<TurnRow, "stats" | "firstUserItemId">): boolean {
  return (turn.stats.byType.userMessage ?? 0) > (turn.firstUserItemId ? 1 : 0);
}

/**
 * The replies a summary shows, given newest first, each cut to the summary
 * budget. The newest is always kept. Older ones follow while they fit `bytes`,
 * so what is left out is the start of a long turn and never a gap in the
 * middle. `replies` is only read as far as needed.
 */
export function summaryReplies(
  replies: Iterable<SessionItem>,
  count: number = sessionItemLimits.itemsPageMax,
  bytes: number = sessionItemLimits.summaryReplyBytes,
): SessionItem[] {
  const kept: SessionItem[] = [];
  if (count < 1) return kept;
  let used = 0;
  for (const item of replies) {
    if (item.type !== "agentMessage") continue;
    const cut = { ...item, text: summaryText(item.text, sessionItemLimits.summaryAgentText) };
    if (kept.length && (used += utf8Length(JSON.stringify(cut)) + 1) > bytes) break;
    kept.push(cut);
    if (kept.length === count) break;
  }
  return kept.reverse();
}

/**
 * The `summary` view of one turn: its user messages and replies in their
 * original order, so a reply never appears to answer the wrong prompt, and
 * every question or approval still waiting. Message text is cut to the summary
 * budget; the full text stays behind `items/read`.
 * `stats.byType.agentMessage` tells how many replies there are in all.
 */
export function summarizeTurn(snapshot: FoldSnapshot, turnId: string): SessionItem[] {
  const turn = snapshot.turns[turnId];
  if (!turn) return [];
  const items = ordered(snapshot, turnId);
  const conversation = hasFollowUps(turn);
  const others = items.flatMap((item): SessionItem[] => {
    if (
      item.type === "userMessage" &&
      !item.parentItemId &&
      (conversation || item.itemId === turn.firstUserItemId)
    )
      return [{ ...item, text: summaryText(item.text, sessionItemLimits.summaryUserText) }];
    return (item.type === "notice" && !item.parentItemId && item.level === "error") ||
      (item.type === "question" && (item.status === "inProgress" || item.status === "waiting")) ||
      (item.type === "approval" && item.status === "waiting")
      ? [item]
      : [];
  });
  const replies = summaryReplies(
    items.filter((item) => item.type === "agentMessage" && !item.parentItemId).reverse(),
    sessionItemLimits.itemsPageMax - others.length,
  );
  return [...others, ...replies].sort(compareItems);
}

/** A sub-agent as a summary lists it: its task and state. The rest is read with the item. */
export function summaryAgent(item: SessionItem): SessionItem {
  if (item.type !== "subAgent") return item;
  const { result: _result, error: _error, worktree: _worktree, cwd: _cwd, ...agent } = item;
  return {
    ...agent,
    description: utf8Prefix(item.description, sessionItemLimits.summaryAgentTask),
  };
}

function summaryText(text: LargeText, limit: number): LargeText {
  return text.truncated
    ? { ...text, text: utf8Prefix(text.text, limit) }
    : boundedText(text.text, limit);
}
