import { randomUUID } from "node:crypto";
import { SessionQueueDispatcher } from "@cjhyy/code-shell-host/session-v2";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import type { RemoteHostManager } from "@cjhyy/code-shell-server/mobile-remote";
import type { CallShellBusiness } from "../../shared/shell-business-contracts.js";
import type { MobileRemoteOrchestrator } from "../mobile-remote-orchestrator.js";
import { submitPhoneSessionInput } from "./session-v2-input.js";

/** The local device store, uploads and runtime launchers live in Main. The
 * directory and all mutations stay behind the private Desktop Host port. */
export function mobileQueueDispatcher(
  call: CallShellBusiness,
  mobile: Pick<
    MobileRemoteOrchestrator,
    "queuedSelection" | "captureSessionV2Input" | "submitSessionInput"
  >,
  remote: Pick<RemoteHostManager, "isTrustedDevice">,
  commands: Parameters<typeof submitPhoneSessionInput>[0],
) {
  return new SessionQueueDispatcher({
    heads: () => call("session/mobileQueueHeads", undefined),
    async authorize(head) {
      const { sessionId, projectId, dispatchId } = head;
      if (!dispatchId.startsWith("mobile:")) return;
      const deviceId = dispatchId.slice("mobile:".length);
      const lifetime = new AbortController();
      const valid = () => !lifetime.signal.aborted && remote.isTrustedDevice(deviceId);
      if (!valid()) return;
      return {
        queue: (action) => call("session/mobileQueueDispatch", { head, action }),
        async submit({ inputId, payload }, hostId, dispatchToken) {
          if (!valid() || !payload) return "rejected";
          // Only a registered turn can be resumed here. Never inherit the
          // active tab, its project, its newly minted draft or its consent.
          const viewerId = randomUUID();
          const selected = await mobile.queuedSelection(viewerId, deviceId, sessionId, valid);
          try {
            const reply = await submitPhoneSessionInput(
              {
                ...commands,
                reserve: (deviceId, params, signal) =>
                  call("mobile/sessionV2Reserve", { deviceId, params, dispatchToken }, signal),
                capture: (viewer, device, key, signal) =>
                  mobile.captureSessionV2Input(viewer, device, key, signal, selected),
                dispatch: (command, token, authority) =>
                  mobile.submitSessionInput(command, token, authority, selected),
              },
              {
                viewerId,
                deviceId,
                sessionVersion: 3,
                params: {
                  hostId,
                  sessionId,
                  projectId,
                  inputId,
                  operationId: inputId,
                  channel: "mobile",
                  input: payload,
                },
              },
              lifetime.signal,
            );
            if ("error" in reply) return reply.error.code === -32602 ? "rejected" : "unknown";
            const { receipt } = sessionV3["session-v2/sessions/submitInput"].result.parse(
              reply.result,
            );
            return receipt.status === "missing" ? "unknown" : receipt.status;
          } finally {
            selected.left(viewerId);
          }
        },
        close: () => lifetime.abort(),
      };
    },
  });
}
