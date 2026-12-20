import type { RoomApprovalForm } from "../../shared/workbench-rooms";
import type { desktopSessions } from "./desktopSessions.fixture";

type Form = RoomApprovalForm & { roomId: string };

export function roomApprovals() {
  const forms = new Map<string, Form>();
  const key = (roomId: string, id: string) => roomId + ":" + id;
  const pending = (sessionId: string) => ({
    approvals: [...forms.values()]
      .filter((form) => "room-" + form.roomId === sessionId)
      .map(({ requestId }) => ({ requestId, turnId: "r1", itemId: "approval-" + requestId })),
    questions: [],
  });
  return {
    read: async (roomId: string, turnId: string, requestId: string) =>
      turnId === "r1" ? (forms.get(key(roomId, requestId)) ?? null) : null,
    install(host: Awaited<ReturnType<typeof desktopSessions>>) {
      const open = host.h.handlers["session-v2/sessions/open"]!;
      host.h.handlers["session-v2/sessions/open"] = async (params) => {
        const result = (await open(params)) as ReturnType<
          typeof import("../../../scripts/session-items-fixture").project
        >["open"];
        const state = pending(params.sessionId);
        return {
          ...result,
          session: { ...result.session, pendingApprovals: state.approvals.length },
          pending: state,
        };
      };
      function publish(roomId: string) {
        const sessionId = "room-" + roomId;
        if (host.h.subscription(sessionId))
          host.notify(sessionId, "session-v2/session/status", {
            status: { sessionId, runState: "running", pending: pending(sessionId) },
          });
      }
      return {
        approval(form: Form) {
          forms.set(key(form.roomId, form.requestId), form);
          publish(form.roomId);
        },
        resolved({ roomId, requestId }: Pick<Form, "roomId" | "requestId">) {
          forms.delete(key(roomId, requestId));
          publish(roomId);
        },
      };
    },
  };
}
