import { SessionQueueDispatcher } from "@cjhyy/code-shell-host/session-v2";
import type { HubAuth } from "../hub/auth-http.js";
import type { HubSession } from "../hub/auth-store.js";
import type { HubInputDispatcher, InputDispatch } from "./hub-input-dispatch.js";
import type { createHubSessionInput } from "./hub-session-input.js";
import { submitHubRun } from "./hub-session-route.js";

type Inputs = ReturnType<typeof createHubSessionInput>;

/** Login ids are references to live grants, never cookies. A new login under
 * the same username must not silently revive a signed-out sender. */
export function hubQueueDispatcher(
  auth: HubAuth,
  inputs: Inputs,
  dispatcher: HubInputDispatcher,
  live: (id: string) => { running: boolean; pendingQuestions: number; pendingApprovals: number },
  route: (
    session: HubSession,
    params: Record<string, unknown>,
    input: InputDispatch,
  ) => Promise<void>,
) {
  const directory = inputs.connectDirectory;
  if (!directory) return;
  return new SessionQueueDispatcher({
    heads: directory.heads,
    async authorize(head) {
      const { dispatchId, principal, sessionId, projectId } = head;
      const current = () =>
        inputs.current() &&
        auth.store
          .listSessions()
          .find((s) => s.id === dispatchId && "hub:" + s.username === principal);
      const session = current();
      if (!session) return;
      const check = () => {
        if (!current()) throw Error("Hub login ended");
      };
      return {
        queue: (action) => directory.queue(head, check, live, action),
        async submit({ inputId, payload }, hostId, dispatchToken) {
          if (!payload || !current()) return "rejected";
          const connection = { version: 3 as const };
          const result = inputs.handle(
            "session-v2/sessions/submitInput",
            {
              sessionId,
              hostId,
              projectId,
              inputId,
              operationId: inputId,
              channel: "work",
              input: payload,
            },
            session.username,
            connection,
            dispatchToken,
          );
          if (!result) return "unknown";
          if ("run" in result && result.run) {
            const run = result.run;
            const { receipt } = submitHubRun(
              inputs,
              connection,
              session.username,
              dispatcher,
              {
                ...run,
                checkDispatch: () => (current() ? run.checkDispatch() : "Hub login ended"),
              },
              (params, input) => route(session, params, input),
            );
            const answer = await receipt;
            return answer.status === "missing" ? "unknown" : answer.status;
          }
          if ("error" in result) return result.error?.code === -32602 ? "rejected" : "unknown";
          const answer = "result" in result ? result.result : undefined;
          if (answer && "receipt" in answer && answer.receipt?.status === "accepted")
            return "accepted";
          return "unknown";
        },
      };
    },
  });
}
