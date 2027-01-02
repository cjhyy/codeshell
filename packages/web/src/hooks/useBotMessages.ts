import { useEffect } from "react";
import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import { teamEntries, type SessionClient, type TeamScope } from "../session/client.js";
import { botTeam, type BotChat } from "../lib/botChats.js";
import type { WorkSelection } from "./mobileSessionReads.js";

/** Keep the summary and its pending cards, plus the group's recorded deliveries. Use
 * the same Session item order and the reader's already-expanded message text. */
export function withBotMessages(
  selection: WorkSelection | undefined,
  team?: TeamScope,
): WorkSelection | undefined {
  const state = selection?.session;
  if (
    !selection ||
    !state ||
    !team ||
    selection.sessionId !== team.leadSessionId ||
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
  const entries = teamEntries(state.items, team);
  const visibleItems: SessionItem[] = [];
  for (const item of state.items) {
    const known = byTurn.get(item.turnId)?.get(item.itemId);
    if (known) visibleItems.push(known);
    else if (entries.has(item)) visibleItems.push(item);
  }
  return visibleItems.length > state.visibleItems.length
    ? { ...selection, session: { ...state, visibleItems } }
    : selection;
}

/** A deferred list page can omit the member's result as well as the
 * dispatch. Only fetch the reports this team's record names. */
export function botReceiptIds(items: readonly SessionItem[], team: TeamScope) {
  const entries = teamEntries(items, team);
  const dispatches: string[] = [];
  const replies: string[] = [];
  for (const item of items) {
    const kind = entries.get(item)?.kind;
    if (kind === "dispatch" && dispatches.length < 8) dispatches.push(item.itemId);
    else if (
      kind === "report" &&
      replies.length < 8 &&
      item.type === "subAgent" &&
      !item.result?.text &&
      !item.error?.text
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
  const team = botTeam(chat);
  const id = team?.leadSessionId;
  const ready =
    id &&
    selection?.sessionId === id &&
    selection.bound &&
    selection.phase === "ready" &&
    state?.phase === "ready";
  const epoch = client.authorityEpoch;
  const turns =
    ready &&
    // An unverifiable team has no cards to fill.
    team.run !== null &&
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
      team?.roster.map((actor) => actor.sessionId),
      turns.map((turn) => [
        turn.turnId,
        turn.stats.subAgents,
        turn.stats.backgroundRunning,
        turn.status,
        // A report is only known by its order, which can arrive after the turn.
        team?.run?.orders
          .filter((order) => order.turnId === turn.turnId)
          .map((order) => [order.messageId, order.reportedAt !== undefined]),
      ]),
    ]);
  useEffect(() => {
    if (!team || !turns || !turns.length || client.selectedSessionId !== id) return;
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
        const itemIds = botReceiptIds(page.data, team);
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
  return withBotMessages(selection, team);
}
