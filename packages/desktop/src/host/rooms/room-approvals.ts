import type { SessionLiveDecisions } from "@cjhyy/code-shell-host/session-v2";
import { ApprovalBridge } from "../../main/cc-room/approval-bridge.js";
import type { RoomSessionJournal } from "./room-journal.js";
import type { RoomRuntimeEvent } from "./runtime.js";

export function roomApprovalBridge(options: {
  emit(event: RoomRuntimeEvent): void;
  decisions?: SessionLiveDecisions;
  journal?: (roomId: string) => RoomSessionJournal;
}) {
  const { emit, decisions } = options;
  const pendingApproval = (roomId: string, turnId: string, requestId: string) => {
    const waiter = decisions?.find("room-" + roomId, requestId);
    return waiter?.kind === "approval" && waiter.runId === turnId && waiter.recorded;
  };
  const approvals = new ApprovalBridge({
    onPush(roomId, req) {
      // Mode changes have a separate requester and no CLI turn. Never journal
      // raw arguments or the control form. The live bridge holds those.
      if (decisions && !req.purpose) {
        const journal = options.journal?.(roomId);
        const { requestId, toolName } = req;
        const runId = journal?.requestApproval(requestId, toolName, req.displayName || toolName);
        if (
          !journal ||
          !runId ||
          !decisions.open({
            sessionId: journal.sessionId,
            runId,
            requestId,
            kind: "approval",
            // The CLI process lives outside worker generations. The run owns this control.
            generation: Number.MAX_SAFE_INTEGER,
            promptToken: runId,
            recorded: true,
          })
        )
          throw Error("No current room turn for approval");
      }
      emit({ type: "session-v2/rooms/cli/approvalRequest", roomId, req });
    },
    onResolve(roomId, requestId, decision, source) {
      const sessionId = "room-" + roomId;
      const waiter = decisions?.find(sessionId, requestId);
      if (
        decisions &&
        waiter?.recorded &&
        waiter.kind === "approval" &&
        waiter.runId &&
        waiter.promptToken === waiter.runId
      ) {
        const ending = {
          type: "approval_resolved",
          runId: waiter.runId,
          requestId,
          decision:
            source === "timeout"
              ? "expired"
              : source === "host"
                ? "cancelled"
                : decision.behavior === "allow"
                  ? "approved"
                  : "denied",
          decidedBy:
            source === "timeout" || source === "host"
              ? { kind: source }
              : { kind: "user" as const, surface: source },
        } as const;
        const saved = options.journal?.(roomId).resolveApproval(ending);
        decisions.settle(sessionId, requestId, saved ? undefined : ending);
      }
      emit({ type: "session-v2/rooms/cli/approvalResolved", roomId, requestId, decision });
    },
  });
  return { approvals, pendingApproval };
}
