import { useEffect } from "react";
import { teamExchange, type SessionItem } from "@cjhyy/code-shell-core/session-v2";
import type { SessionClient } from "../session/client.js";
import type { BotChat } from "../lib/botChats.js";
import type { WorkSelection } from "./mobileSessionReads.js";

type Receipts = NonNullable<BotChat["receipts"]>;

/** Keep the summary and its pending cards, plus proven group deliveries. Use
 * the same Session item order and the reader's already-expanded message text. */
export function withBotMessages(
  selection: WorkSelection | undefined,
  receipts?: Receipts,
): WorkSelection | undefined {
  const state = selection?.session;
  if (
    !selection ||
    !state ||
    !receipts ||
    selection.sessionId !== receipts.leadSessionId ||
    state.phase !== "ready" ||
    selection.phase !== "ready"
  )
    return selection;
  const byTurn = new Map<string, Map<string, SessionItem>>();
  for (const item of state.visibleItems) {
    const turn = byTurn.get(item.turnId) ?? new Map<string, SessionItem>();
    turn.set(item.itemId, item);
    byTurn.set(item.turnId, turn);
  }
  const visibleItems: SessionItem[] = [];
  for (const item of state.items) {
    const known = byTurn.get(item.turnId)?.get(item.itemId);
    if (known) visibleItems.push(known);
    else if (!item.parentItemId && teamExchange(item, receipts)) visibleItems.push(item);
  }
  return visibleItems.length > state.visibleItems.length
    ? { ...selection, session: { ...state, visibleItems } }
    : selection;
}

function isDispatch(item: SessionItem) {
  if (item.type !== "toolCall" || item.withheld || !item.args || !("value" in item.args))
    return false;
  return (
    item.toolName === "SendMessageToSession" || item.toolName === "TeamControl" ||
    (item.toolName === "CallTool" &&
      (item.args.value.name === "SendMessageToSession" || item.args.value.name === "TeamControl"))
  );
}

/** A deferred list page can omit the member's result as well as the
 * dispatch. Only fetch replies addressed to this group's verified roster. */
export function botReceiptIds(items: readonly SessionItem[], receipts: Receipts) {
  const dispatches: string[] = [];
  const replies: string[] = [];
  for (const item of items) {
    if (item.parentItemId) continue;
    if (dispatches.length < 8 && isDispatch(item)) dispatches.push(item.itemId);
    else if (
      replies.length < 8 &&
      item.type === "subAgent" &&
      !item.result?.text &&
      !item.error?.text &&
      teamExchange(item, receipts)?.report
    )
      replies.push(item.itemId);
  }
  return [...dispatches, ...replies];
}

/** A group needs the member's reply even on a phone with folded process
 * details. Read a bounded recent window through the selected Session view.
 * No subscription changes, no new reader, no full results of unrelated tools. */
export function useBotMessages(client: SessionClient, selection?: WorkSelection, chat?: BotChat) {
  const state = selection?.session;
  const receipts = chat?.receipts;
  const id = receipts?.leadSessionId;
  const ready =
    id &&
    selection?.sessionId === id &&
    selection.bound &&
    selection.phase === "ready" &&
    state?.phase === "ready";
  const epoch = client.authorityEpoch;
  const turns =
    ready &&
    state.turns
      .slice(-6)
      .reverse()
      .filter(
        (turn) =>
          turn.stats.subAgents &&
          turn.itemsView !== "full" &&
          !state.expanded.includes(turn.turnId),
      );
  const key =
    turns &&
    JSON.stringify([
      receipts?.roster.map((actor) => actor.sessionId),
      turns.map((turn) => [
        turn.turnId,
        turn.stats.subAgents,
        turn.stats.backgroundRunning,
        turn.status,
      ]),
    ]);
  useEffect(() => {
    if (!receipts || !turns || !turns.length || client.selectedSessionId !== id) return;
    const view = client.current;
    if (!view) return;
    let live = true;
    const current = () =>
      live &&
      client.authorityEpoch === epoch &&
      client.current === view &&
      client.selectedSessionId === id;
    const read = async () => {
      for (const { turnId } of turns) {
        if (!current()) break;
        const page = await view.listItems({ turnId, deferOutput: true });
        const itemIds = botReceiptIds(page.data, receipts);
        if (current() && itemIds.length) await view.readItems({ turnId, itemIds });
      }
    };
    // A partial/older turn can still be explicitly expanded. The Session
    // client owns revocation and discards replies from prior selections.
    void read().catch(() => {});
    return () => {
      live = false;
    };
  }, [client, epoch, key, id, state?.incarnation]);
  return withBotMessages(selection, receipts);
}
