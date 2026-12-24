// Synthetic journal input. Use exactly the fold and validation used for public v3 reads.
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listChildren,
  listTurns,
  redactEventForJournal,
  sessionHostInitialize,
  sessionHistoryReadMethods,
  sessionV3,
  sessionV3Notifications,
  type FoldEvent,
  type SessionV3Method,
  type SessionV3Result,
  type SessionV3NotificationName,
} from "@cjhyy/code-shell-core/session-v2";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import {
  SessionClient,
  type Receiver,
  type SessionTransport,
  type Notice,
} from "@cjhyy/code-shell-session-client";

export type Frame = { type: FoldEvent["type"]; [key: string]: unknown };
export const user = (text: string, clientMessageId = "request"): Frame => ({
  type: "session_user_message",
  sessionId: "s",
  clientMessageId,
  text,
});
export const delta = (text: string): Frame => ({ type: "text_delta", text });
export const tool = (id: string, presentation = "toolCall", args: object = {}): Frame => ({
  type: "tool_use_start",
  toolCall: { id, toolName: "sample", presentation, args },
});
export const result = (id: string, text: string, extra: object = {}): Frame => ({
  type: "tool_result",
  result: { id, toolName: "sample", result: text, ...extra },
});
export const done = (text: string, extra: object = {}): Frame => ({
  type: "turn_complete",
  reason: "completed",
  text,
  ...extra,
});
export type Opened = SessionV3Result<"session-v2/sessions/open">;
export const pending = { questions: [], approvals: [] };
export function project(frames: Frame[], sessionId = "s") {
  const state = createFoldState(sessionId),
    snapshot = createFoldSnapshot();
  frames.forEach((frame, index) => {
    const event = redactEventForJournal({ runId: "run", ...frame } as StreamEvent);
    applyFoldOps(snapshot, foldEvent(state, { event, ordinal: index + 1 }));
  });
  const open: Opened = {
    session: {
      hostId: "host",
      projectId: "p",
      sessionId,
      kind: "work",
      source: { runtime: "native", origin: "desktop" },
      title: "Sample",
      titleSource: "custom",
      createdAt: 1,
      lastActivityAt: 1,
      runState: "idle",
      settings: {},
      effective: {},
      pendingQuestions: 0,
      pendingApprovals: 0,
    },
    incarnation: "stream",
    watermark: frames.length,
    pending,
    turns: listTurns(snapshot)
      .reverse()
      .map((t) => ({ ...t, itemsView: "full" as const })),
  };
  return {
    open,
    children: (turnId: string, parent: string) => listChildren(snapshot, turnId, parent),
  };
}

type Handle = (p: any) => unknown;
export async function fixture(
  frames: Frame[],
  overrides: Partial<Record<SessionV3Method, Handle>> = {},
  historyTurns = 80,
) {
  const { open, children } = project(frames);
  const calls: { method: SessionV3Method; params: any }[] = [];
  let receiver!: Receiver;
  let index = 0,
    n = 0,
    subscriptionId = "";
  const handlers: Partial<Record<SessionV3Method, Handle>> = {
    initialize: (p) =>
      sessionHostInitialize(3, "host", p, sessionHistoryReadMethods, { push: true }, true),
    "session-v2/sessions/open": ({ sessionId }) => ({
      ...open,
      session: { ...open.session, sessionId },
    }),
    "session-v2/sessions/subscribe": () => {
      n = 0;
      subscriptionId = "sub" + ++index;
      return { subscriptionId, epoch: "epoch", watermark: open.watermark };
    },
    "session-v2/sessions/unsubscribe": () => ({}),
    "session-v2/sessions/changes": ({ since }) => ({
      turns: [],
      items: [],
      removed: [],
      next: since,
      more: false,
      reset: false,
    }),
    "session-v2/items/list": ({ turnId, parentItemId }) => ({
      data: children(turnId, parentItemId),
    }),
    ...overrides,
  };
  const wire: SessionTransport = {
    listen(r) {
      receiver = r;
      return () => {};
    },
    async request<M extends SessionV3Method>(
      method: M,
      raw: Parameters<SessionTransport["request"]>[1],
    ) {
      const params = sessionV3[method].params.parse(raw);
      calls.push({ method, params });
      const handle = handlers[method];
      if (!handle) throw new Error("Unexpected request " + method);
      return sessionV3[method].result.parse(await handle(params)) as SessionV3Result<M>;
    },
  };
  const client = new SessionClient({
    profile: "desktop",
    historyTurns,
    clock: {
      schedule(ms: number) {
        // A failed view plans one spaced read of its own; anything sooner is polling.
        if (ms > 1500) return () => {};
        throw Error("Unexpected polling");
      },
    },
  });
  await client.connect(wire, "test");
  const send = (method: SessionV3NotificationName, params: object, id = subscriptionId) => {
    const data = sessionV3Notifications[method].parse({
      subscriptionId: id,
      n: id === subscriptionId ? ++n : 1,
      ...params,
    });
    receiver.notice({ method, params: data, epoch: "epoch" } as Notice);
  };
  return { client, receiver, send, calls, handlers, open, subscription: () => subscriptionId };
}
