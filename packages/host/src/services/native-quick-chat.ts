import { SessionManager } from "@cjhyy/code-shell-core";
import { isQuickChatSessionId, outputCoverageIncarnation } from "@cjhyy/code-shell-core/internal";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import type { QuickChatAccess, QuickChatParent } from "./session-quick-chats.js";

export type NativeQuickChatSnapshot = {
  sessionsRoot: string;
  access: Pick<QuickChatAccess, "sessionId" | "projectId" | "rootId" | "cwd">;
  parent: Pick<QuickChatParent, "draft" | "incarnation">;
  sessionId: string;
  proofId: string;
};

/** Private worker input from a single reserved creation. The final publish
 * still checks both identities, the creation receipt and the mount. */
export function createNativeQuickChatSnapshot(input: NativeQuickChatSnapshot) {
  const { sessionsRoot, access, sessionId, proofId, parent } = input;
  if (!isQuickChatSessionId(sessionId) || isQuickChatSessionId(access.sessionId) || !proofId)
    throw Error("Invalid Quick Chat creation");
  const manager = new SessionManager(sessionsRoot);
  if (parent.draft) {
    const project =
      access.projectId === unassignedSessionProject
        ? undefined
        : { projectId: access.projectId, mainRootId: access.rootId };
    // No model has run yet. The parent supplies its effective choices on each turn.
    manager.create(access.cwd, "", "", sessionId, null, "desktop", "work", true, undefined, {
      project,
      capture: true,
      proof: { id: proofId, origin: "desktop", runtime: "native" },
    });
    return;
  }
  const state = manager.readSessionState(access.sessionId);
  if (
    !state ||
    state.sessionId !== access.sessionId ||
    state.ephemeral ||
    outputCoverageIncarnation(
      sessionsRoot,
      access.sessionId,
      state.startedAt,
      state.outputJournalBinding ?? null,
    ) !== parent.incarnation
  )
    throw Error("Quick Chat parent changed");
  // An incomplete or invalid cursor must never be retried as a blank draft.
  manager.fork(access.sessionId, {
    targetSessionId: sessionId,
    creationProofId: proofId,
    ephemeral: true,
    snapshotMode: "completed",
  });
}
