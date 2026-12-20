import { createContext, useContext } from "react";
import type { SessionItem, SessionItemOf } from "@cjhyy/code-shell-core/session-v2";
import type { SessionMessageActions } from "../messages/session/scope";

export interface SubagentSelection {
  parentSessionId?: string | null;
  /** Address in the root Session's journal. Never substitute the child Session id. */
  agentId?: string;
  turnId?: string;
  parentItemId?: string;
  childSessionId?: string;
  label?: string;
  /** Explicit chat reopen requests reset local list/detail navigation. */
  navigationNonce?: number;
}

export type LinkedAgent = SessionItemOf<"subAgent"> & { childSessionId: string };

export function linkedAgent(item: SessionItem): item is LinkedAgent {
  return item.type === "subAgent" && item.agentKind === "native" && !!item.childSessionId;
}

export function selection(parentSessionId: string, item: LinkedAgent) {
  return {
    parentSessionId,
    agentId: item.itemId,
    turnId: item.turnId,
    parentItemId: item.parentItemId,
    childSessionId: item.childSessionId,
    label: item.name || item.description || item.itemId,
  };
}

export function openChild(
  onView: (target: SubagentSelection) => void,
): NonNullable<SessionMessageActions["onChild"]> {
  return ({ sessionId, item, childSessionId }) => {
    if (linkedAgent(item) && item.childSessionId === childSessionId)
      onView(selection(sessionId, item));
  };
}

// Delivery review in older message cards needs only the owning Session.
export const SubagentNavigationContext = createContext<{ sessionId?: string | null } | null>(null);
export function useSubagentNavigation() {
  return useContext(SubagentNavigationContext);
}
