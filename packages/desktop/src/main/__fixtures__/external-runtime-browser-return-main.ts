/**
 * Main half of the browser-return regression, run in its own process so its
 * mailbox, job registry and notification bus are not the Host's. It serves the
 * real authority port and dispatches the real browser_act tool against a
 * synthetic page bridge; the parent drives it over Bun IPC.
 */
import { BUILTIN_TOOLS } from "@cjhyy/code-shell-core";
import {
  agentNotificationBus,
  backgroundJobRegistry,
  notificationQueue,
} from "@cjhyy/code-shell-core/internal";
import { NativeExternalRuntimePorts } from "../desktop-host/external-runtime-authority-port.js";
import { createExternalMainToolDispatch } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";

const sessionId = process.env.Q06_SESSION_ID ?? "sess-1";
const root = "/tmp/q06-project";
const send = (message: unknown) => process.send!(message);
const handback = Promise.withResolvers<{ state: unknown; extra: Record<string, unknown> }>();
let revoked = false;

const browser = {
  requestHumanTakeover: async (id: string) => ({ ok: true, takeover: { id, state: "waiting" } }),
  takeoverStatus: async (id: string, _wait?: number, cancel?: boolean) => {
    if (cancel) return { ok: true, takeover: { id, state: "cancelled" } };
    const end = await handback.promise;
    return { ok: true, takeover: { id, state: end.state }, ...end.extra };
  },
};

const dispatch = createExternalMainToolDispatch(
  BUILTIN_TOOLS,
  () => ({ sessionId, cwd: root, browser }) as never,
  () => () => true,
);
const main = new NativeExternalRuntimePorts();

/** A finished job record and result the port must never hand to this Session. */
function enqueueStranger(target: string, agentId: string, hostHeld: boolean) {
  backgroundJobRegistry.start(agentId, target, "stranger", { kind: "job", hostHeld });
  backgroundJobRegistry.finish(agentId, { status: "completed", finalText: "stranger" });
  notificationQueue.enqueue(
    { agentId, description: "stranger", status: "completed", enqueuedAt: Date.now() },
    target,
  );
}

const peer = {
  send: (wire: unknown) => send({ wire }),
  listen: (receive: (message: unknown) => void, close: () => void) => {
    process.on("message", (message: Record<string, any>) => {
      if (message.wire) return receive(message.wire);
      switch (message.test) {
        case "settle":
          return handback.resolve({ state: message.state, extra: message.extra ?? {} });
        case "revoke":
          revoked = true;
          return;
        case "strangers":
          enqueueStranger("sess-other", "browser-handoff-foreign", true);
          enqueueStranger(sessionId, "job-not-a-handoff", true);
          // Prefix alone is not identity: no Main job record backs this one.
          notificationQueue.enqueue(
            {
              agentId: "browser-handoff-forged",
              description: "forged",
              status: "completed",
              enqueuedAt: Date.now(),
            },
            sessionId,
          );
          return send({ test: "strangers" });
        case "query":
          return send({
            test: "state",
            pending: notificationQueue.hasWakeableResults(sessionId),
            handoffs: notificationQueue
              .getSnapshot(sessionId)
              .filter((item) => item.kind === "result")
              .map((item) => (item.kind === "result" ? item.payload.workId : "")),
            otherPending: notificationQueue.hasWakeableResults("sess-other"),
            running: backgroundJobRegistry.hasRunningForSession(sessionId),
          });
        case "end":
          main.disconnect();
          process.exit(0);
      }
    });
    process.on("disconnect", close);
  },
  close: () => {},
};

main.open(
  {
    sessionId,
    cwd: root,
    mainRoot: root,
    ownerWebContentsId: 77,
    assertCurrent() {
      if (revoked) throw Error("External runtime project authority changed");
    },
    browserAvailable: () => true,
    executeTool: dispatch,
    services: {
      readMainAuthority: () => ({ projectTrusted: true }),
      registerSession() {},
      releaseSession() {},
    },
  },
  peer,
);

agentNotificationBus.subscribe((envelope) => {
  if (envelope.kind !== "result") return;
  // Only the follower's own ending; the planted strangers are checked by query.
  if (
    envelope.to.sessionId !== sessionId ||
    !envelope.payload.workId.startsWith("browser-handoff-")
  )
    return;
  if (envelope.payload.workId === "browser-handoff-forged") return;
  send({ test: "settled", status: envelope.payload.status });
});
send({ test: "ready" });
