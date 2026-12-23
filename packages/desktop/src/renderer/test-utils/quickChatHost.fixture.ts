import { SessionClient, type SessionTransport } from "@cjhyy/code-shell-session-client";

const hostId = "host";

export async function panelHost(
  parent: { projectId: string; sessionId: string },
  options: {
    enabled?: boolean;
    beforeOpen?: () => Promise<void>;
    beforeHistory?: () => void;
    completedBeforeReceipt?: boolean;
    reject?: string;
    failSend?: boolean;
    sameChild?: boolean;
  } = {},
) {
  let sequence = 0;
  const views = new Set<string>();
  const sent: { name: string; input: Record<string, unknown> }[] = [];
  const client = new SessionClient({ profile: "desktop", clock: { schedule: () => () => {} } });
  const call = async (method: string, input: Record<string, unknown>) => {
    const name = method.split("/").at(-1)!;
    sent.push({ name, input });
    const { sessionId, inputId, operationId } = input;
    switch (name) {
      case "initialize":
        return {
          hostId,
          sessionVersion: 3,
          capabilities: {
            methods: ["session-v2/sessions/open", "session-v2/sessions/changes"],
            inputReceipts: true,
            ordinaryInput: true,
            push: false,
            maxTurnsPage: 100,
            maxItemsPage: 200,
          },
        };
      case "inputCapabilities":
        return { hostId, drafts: true, goals: true, quickChat: options.enabled ?? true };
      case "openQuickChat": {
        const viewId = String(sent.length);
        await options.beforeOpen?.();
        if (!options.sameChild || !views.size) sequence++;
        const child = "qchat-host-" + sequence;
        views.add(viewId);
        return {
          sessionId,
          projectId: input.projectId,
          hostId,
          kind: "open",
          childSessionId: child,
          ref: "ref-" + child,
          viewId,
        };
      }
      case "closeQuickChat":
        views.delete(String(input.viewId));
        return { closed: true };
      case "open":
        if (sessionId !== parent.sessionId) options.beforeHistory?.();
        return {
          session: {
            hostId,
            sessionId,
            projectId: parent.projectId,
            title: "Chat",
            kind: "work",
            source: { runtime: "native", origin: "desktop" },
            titleSource: "custom",
            createdAt: 0,
            lastActivityAt: 0,
            runState: "idle",
            settings: {},
            effective: {},
            pendingQuestions: 0,
            pendingApprovals: 0,
          },
          incarnation: "inc",
          watermark: options.completedBeforeReceipt && sessionId !== parent.sessionId ? 1 : 0,
          pending: { questions: [], approvals: [] },
          turns:
            options.completedBeforeReceipt && sessionId !== parent.sessionId
              ? [
                  {
                    turnId: "physical",
                    ordinal: 1,
                    updatedOrdinal: 1,
                    status: "completed",
                    stats: { operations: 0, subAgents: 0, byType: {}, backgroundRunning: 0 },
                    itemsView: "full",
                    items: [],
                  },
                ]
              : [],
        };
      case "changes":
        return { reset: false, turns: [], items: [], removed: [], next: input.since, more: false };
      case "submitInput":
        if (options.failSend) throw Error("lost response");
        if (options.reject)
          return {
            receipt: {
              hostId,
              sessionId,
              projectId: parent.projectId,
              inputId,
              operationId,
              status: "rejected",
              message: options.reject,
            },
          };
        return {
          receipt: {
            hostId,
            sessionId,
            projectId: parent.projectId,
            inputId,
            operationId,
            status: "accepted",
            turnId: "physical",
          },
        };
      case "stop":
        return { stopped: true };
      default:
        throw Error(method);
    }
  };
  await client.connect(
    { request: call as SessionTransport["request"], listen: () => () => {} },
    "window",
  );
  await client.open(parent.sessionId);
  return {
    client,
    sent,
    calls: (name: string) => sent.filter((s) => s.name === name).map((s) => s.input),
  };
}
