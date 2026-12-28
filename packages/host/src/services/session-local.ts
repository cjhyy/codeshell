import {
  AgentClient,
  AgentServer,
  ErrorCodes,
  createInProcessTransport,
  type AgentServerOptions,
} from "@cjhyy/code-shell-core";
import { asyncAgentRegistry } from "@cjhyy/code-shell-core/internal";
import type { LocalSessionPort } from "@cjhyy/code-shell-core/session-v2";
import { SessionCommandQueue } from "./session-input-submission.js";
import { SessionRuntime, nativeSessionCapabilities } from "./session-runtime.js";
import { SessionApprovals, type ApprovalRoute } from "./session-approvals.js";

export interface LocalSessionOptions extends Omit<AgentServerOptions, "transport"> {
  /** Saved Sessions for the `sessions` query, which otherwise names only the loaded ones. */
  listSessions?(): readonly unknown[];
  sessionCwd?(sessionId: string): string;
}

/** Standalone Host. No desktop directory, credentials or device identity
 * are carried into a terminal. The caller supplies its configured runtime. */
export function openLocalSession({ listSessions, sessionCwd, ...options }: LocalSessionOptions) {
  const [serverTransport, clientTransport] = createInProcessTransport();
  const server = new AgentServer({ ...options, transport: serverTransport });
  const client = new AgentClient({ transport: clientTransport });
  const port = localSessionPort(client);
  if (listSessions) {
    port.query = async (type, ...args) =>
      type === "sessions" ? { type, data: listSessions() } : client.query(type, ...args);
  }
  const manager = options.chatManager;
  let shown: string[] = [];
  let selecting = false;
  if (manager && sessionCwd) {
    port.selectSession = async (sessionId) => {
      if (selecting) throw Error("Another Session is opening");
      selecting = true;
      try {
        const previous = manager.get(shown[0] ?? "");
        const model = previous?.nextModelKey;
        const session = await manager.getOrCreate(sessionId, {
          cwd: sessionCwd(sessionId),
          permissionMode: previous?.engine.getPermissionMode("next"),
        });
        if (model && session.nextModelKey !== model) session.requestModelSwitch(model);
        // The preceding Session may still be saving its title and memories.
        shown = [sessionId, ...shown.slice(0, 1)];
      } finally {
        selecting = false;
      }
    };
  }
  return { port, keepResident: (id: string) => shown.includes(id), shutdown: () => server.close() };
}

export function localSessionPort(client: AgentClient): LocalSessionPort {
  const commands = new SessionCommandQueue();
  const runtime = new SessionRuntime();
  const capabilities = nativeSessionCapabilities();
  const approvals = new SessionApprovals<ApprovalRoute>("producer");
  let closed = false;
  client.onApprovalRequest((requestId, _, meta) => {
    const route = { ...meta, sessionId: meta?.sessionId ?? "", requestId };
    if (!approvals.open(route, route)) approvals.update(route, route);
  });
  client.onApprovalResolved(({ sessionId, requestId }) => {
    const route = approvals.byRequest(requestId);
    if (route && (sessionId === undefined || route.sessionId === sessionId))
      approvals.resolve(route);
  });

  const answer = async (
    sessionId: string | undefined,
    requestId: string,
    dispatch: () => Promise<void>,
    waiting = false,
  ) => {
    const route = approvals.byRequest(requestId);
    const claim =
      route && (sessionId === undefined || sessionId === route.sessionId)
        ? approvals.submit(route)
        : undefined;
    if (!claim) throw Error("Approval is unavailable");
    try {
      await dispatch();
      claim.finish(waiting ? "retry" : "accepted");
    } catch (error) {
      claim.finish(
        error instanceof Error && "code" in error && typeof error.code === "number"
          ? "retry"
          : "unknown",
      );
      throw error;
    }
  };
  return {
    submit: (input, accepted, onResponse) =>
      commands.run(input.sessionId ?? "", async (slot) => {
        slot.assertCurrent();
        if (closed) throw Error("Session closed");
        const turn = runtime.send(
          {
            capabilities,
            send: (params) => client.run(params, undefined, onResponse, accepted),
          },
          input,
          { goal: !!input.goal, permission: input.permissionMode },
        );
        slot.release();
        return turn;
      }),
    control(sessionId, action, reason) {
      return runtime.control(
        sessionId,
        {
          capabilities,
          async control(command) {
            switch (command.kind) {
              case "stop": {
                if (command.expectedRunId !== undefined || command.keepGoal !== undefined)
                  return { kind: "unsupported" };
                // Ctrl+C includes children of this local session. A late reply
                // cannot authorize cancelling a replacement or a later child.
                const children =
                  reason === "user-cancel-all" && sessionId
                    ? asyncAgentRegistry
                        .list()
                        .filter((a) => a.sessionId === sessionId && a.status === "running")
                    : [];
                const stoppedPending = commands.stop(sessionId);
                try {
                  await client.cancel(sessionId, reason);
                } catch (error) {
                  // An input stopped before first handoff has no Core session to cancel.
                  if (
                    !(
                      stoppedPending &&
                      error instanceof Error &&
                      "code" in error &&
                      error.code === ErrorCodes.SessionClosed
                    )
                  )
                    throw error;
                }
                for (const child of children) {
                  if (
                    asyncAgentRegistry.get(child.agentId) === child &&
                    child.sessionId === sessionId
                  ) {
                    asyncAgentRegistry.cancel(child.agentId);
                  }
                }
                return { kind: "completed", value: true };
              }
              case "goalClear":
                return { kind: "completed", value: await client.goalClear(sessionId) };
              case "goalDelete":
                return {
                  kind: "completed",
                  value: await client.goalDelete(sessionId, {
                    goalId: command.expectedGoalId,
                    revision: command.expectedRevision,
                  }),
                };
              case "goalGet":
              case "goalUpdate": {
                // Local Core cannot check for an interrupted external Goal. Never turn
                // conditional recovery into an unconditional resume.
                if (command.kind === "goalUpdate" && command.interrupted)
                  return { kind: "unsupported" };
                const goal =
                  command.kind === "goalGet"
                    ? await client.goalGetState(sessionId)
                    : await client.goalUpdate(sessionId, {
                        expectedGoalId: command.expectedGoalId,
                        expectedRevision: command.expectedRevision,
                        objective: command.objective,
                        paused: command.paused,
                      });
                return { kind: "completed", value: goal && { ...goal } };
              }
              default:
                return { kind: "unsupported" };
            }
          },
        },
        action,
      );
    },
    approve: (
      first: string,
      second: string | Parameters<AgentClient["approve"]>[1],
      third?: Parameters<AgentClient["approve"]>[1],
    ) =>
      typeof second === "string"
        ? answer(first, second, () => client.approve(first, second, third!))
        : answer(undefined, first, () => client.approve(first, second)),
    keepWaiting: (id, requestId) =>
      answer(id, requestId, () => client.keepWaiting(id, requestId), true),
    query: client.query.bind(client),
    configure: client.configure.bind(client),
    inject: client.inject.bind(client),
    onStreamEvent: client.onStreamEvent.bind(client),
    offStreamEvent: client.offStreamEvent.bind(client),
    onApprovalRequest: client.onApprovalRequest.bind(client),
    offApprovalRequest: client.offApprovalRequest.bind(client),
    onApprovalResolved: client.onApprovalResolved.bind(client),
    offApprovalResolved: client.offApprovalResolved.bind(client),
    close() {
      closed = true;
      approvals.clear();
      client.close();
    },
  };
}
