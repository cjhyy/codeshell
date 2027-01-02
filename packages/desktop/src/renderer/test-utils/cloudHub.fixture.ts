// Test-only cloud connection: Main's cloudEnvironment surface over a v3 Hub
// stand-in that uses the real core fold and the public v3 schemas.
// eslint-disable-next-line @typescript-eslint/no-restricted-imports
import {
  sessionHostInitialize,
  sessionHistoryReadMethods,
  sessionV3,
  sessionV3Notifications,
  type SessionInputReceipt,
  type SessionV3Method,
  type SessionV3NotificationName,
} from "@cjhyy/code-shell-core/session-v2";
import type {
  CloudConfiguration,
  CloudConnectionStatus,
  CloudEnvironmentApi,
  CloudEnvironmentEvent,
} from "../../shared/cloud-environment";
import type { CloudProjectBinding } from "../../shared/project-runtime";
import { project, user, type Frame } from "../../../scripts/session-items-fixture";

export {
  delta,
  done,
  tool,
  result,
  user,
  type Frame,
} from "../../../scripts/session-items-fixture";

export const binding: CloudProjectBinding = {
  id: "binding-one",
  localProjectId: "local-one",
  origin: "https://cloud.example.com",
  environmentId: "environment-one",
  environmentName: "Cloud",
  remoteProjectId: "project-one",
  remoteProjectName: "Existing",
  createdAt: 1,
  updatedAt: 1,
};
export const configuration: CloudConfiguration = {
  workspace: { path: "/remote/repo", settingsScope: "local", skillDirectories: [] },
  defaults: {},
  connections: [],
  catalog: [],
  skills: [],
  mcpServers: [],
  restartRequired: false,
};
export const pause = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
export async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i++) await pause();
}
export function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
type RunState = "idle" | "running" | "waiting" | "failed" | "unknown";
type Call = { connectionId: string; method: string; params: Record<string, any>; link?: number };

/**
 * One cloud project. `sessions` are the Hub's registered v3 Sessions; a
 * Session absent there is refused with -32010 like the Hub does for an
 * unregistered one. `append` and `status` publish numbered notices on the
 * current socket; `reconnect` closes it and opens the next link.
 */
export function cloudHub(sessions: Record<string, Frame[]> = {}) {
  let onEvent: ((event: CloudEnvironmentEvent) => void) | undefined;
  let onStatus: ((status: CloudConnectionStatus) => void) | undefined;
  let connections = 0;
  let connectionId = "";
  let link = 0;
  let rows: unknown[] = [];
  const frames: Record<string, Frame[]> = { ...sessions };
  const runStates = new Map<string, RunState>();
  const subscriptions = new Map<string, { id: string; n: number; link: number }>();
  const calls: Call[] = [];
  /** Every submitted input, answered by the test through `accept` or the promise. */
  const runs: Array<ReturnType<typeof deferred> & { params: Record<string, any> }> = [];
  const receipts = new Map<string, SessionInputReceipt>();
  const settings = new Map<string, Record<string, unknown>>();
  const failures = new Map<string, unknown>();
  const holds = new Map<string, Promise<unknown>>();
  let serial = 0;
  const denied = () =>
    Object.assign(new Error("会话访问已失效"), { kind: "response", code: -32010 });
  const opened = (sessionId: string) => {
    const { open } = project(frames[sessionId]!, sessionId);
    const runState = runStates.get(sessionId) ?? "idle";
    return {
      ...open,
      session: {
        ...open.session,
        runState,
        settings: { ...open.session.settings, ...settings.get(sessionId) },
      },
    };
  };
  const handlers: Partial<Record<SessionV3Method, (p: any) => unknown>> = {
    initialize: (p) =>
      sessionHostInitialize(3, "host", p, sessionHistoryReadMethods, { push: true }, true),
    "session-v2/sessions/open": ({ sessionId }) => {
      if (!frames[sessionId]) throw denied();
      return opened(sessionId);
    },
    "session-v2/turns/list": () => ({ data: [] }),
    "session-v2/sessions/subscribe": ({ sessionId }) => {
      if (!frames[sessionId]) throw denied();
      const sub = { id: "sub" + ++serial, n: 0, link };
      subscriptions.set(sessionId, sub);
      return { subscriptionId: sub.id, epoch: "epoch", watermark: opened(sessionId).watermark };
    },
    "session-v2/sessions/unsubscribe": () => ({}),
    "session-v2/sessions/changes": ({ sessionId, since }) => {
      const open = opened(sessionId);
      if (since === open.watermark)
        return { turns: [], items: [], removed: [], next: since, more: false, reset: false };
      return {
        turns: open.turns
          .map(({ items: _items, itemsView: _view, ...turn }) => turn)
          .filter((t) => t.updatedOrdinal > since),
        items: open.turns
          .flatMap((turn) => turn.items ?? [])
          .filter((i) => i.updatedOrdinal > since),
        removed: [],
        next: open.watermark,
        more: false,
        reset: false,
      };
    },
    "session-v2/projects/list": ({ hostId }) => ({
      hostId,
      projects: [{ projectId: "p", name: "Existing" }],
    }),
    "session-v2/sessions/submitInput": (params) => {
      const run = Object.assign(deferred(), { params });
      runs.push(run);
      return run.promise;
    },
    "session-v2/sessions/getInputReceipt": (key) =>
      receipts.get(key.inputId) ?? { ...key, status: "missing" },
    "session-v2/sessions/control": () => ({
      kind: "completed",
      value: { ok: true, stopped: true },
    }),
    "session-v2/sessions/updateSettings": ({ sessionId, model }) => {
      settings.set(sessionId, { model });
      const { session } = opened(sessionId);
      return {
        settings: session.settings,
        effective: session.effective,
        directoryVersion: 1,
      };
    },
    "session-v2/items/list": ({ sessionId, turnId, parentItemId }) => ({
      data: project(frames[sessionId]!, sessionId).children(turnId, parentItemId),
    }),
  };
  const emit = (method: string, params: Record<string, unknown>, over: object = {}) =>
    onEvent?.({
      connectionId,
      bindingId: binding.id,
      environmentId: binding.environmentId,
      projectId: binding.remoteProjectId,
      method,
      params,
      link,
      ...over,
    });
  const notice = (sessionId: string, method: SessionV3NotificationName, params: object) => {
    const sub = subscriptions.get(sessionId);
    if (!sub || sub.link !== link) return;
    emit(
      method,
      sessionV3Notifications[method].parse({ subscriptionId: sub.id, n: ++sub.n, ...params }),
    );
  };
  const api = {
    onEvent: (callback) => {
      onEvent = callback;
      return () => {
        onEvent = undefined;
      };
    },
    onStatus: (callback) => {
      onStatus = callback;
      return () => {
        onStatus = undefined;
      };
    },
    connect: async () => {
      connectionId = `connection-${++connections}`;
      link++;
      return { connectionId, binding, configuration, generation: connections, link };
    },
    disconnect: async () => undefined,
    listSessions: async () => rows,
    readConfiguration: async () => configuration,
    start: async () => ({ id: binding.remoteProjectId }),
    upload: async (input) => ({
      id: "upload-0001",
      name: input.name,
      mimeType: input.mimeType,
      size: input.bytes.length,
    }),
    request: async (input) => {
      const call = input as Call;
      calls.push(call);
      const method = call.method as SessionV3Method;
      if (Object.hasOwn(sessionV3, method)) {
        if (call.link !== link)
          throw Object.assign(new Error("云端连接已更换"), { kind: "not-sent" });
        const params = sessionV3[method].params.parse(call.params);
        const hold = holds.get(method + ":" + (params as any).sessionId);
        if (hold) await hold;
        const failure = failures.get(method + ":" + (params as any).sessionId);
        if (failure) throw failure;
        const handle = handlers[method];
        if (!handle) throw new Error("Unexpected request " + method);
        return sessionV3[method].result.parse(await handle(params));
      }
      return {};
    },
  } as unknown as CloudEnvironmentApi;
  return {
    api,
    calls,
    runs,
    receipts,
    /** What the Hub durably knows about a submitted input. */
    receipt(index: number, answer: Record<string, unknown> = { status: "accepted" }) {
      const { channel: _channel, input: _input, ...key } = runs[index]!.params;
      const receipt = {
        ...key,
        ...(answer.status === "accepted" && { turnId: "turn-" + key.inputId }),
        ...answer,
      } as unknown as SessionInputReceipt;
      receipts.set(key.inputId, receipt);
      return receipt;
    },
    /** The Hub accepts an input: it registers the Session and journals the message. */
    accept(index: number) {
      const { sessionId, inputId, input } = runs[index]!.params;
      const receipt = this.receipt(index);
      frames[sessionId] ??= [];
      if (!JSON.stringify(frames[sessionId]).includes(inputId))
        this.append(sessionId, [user(input.task, inputId)]);
      if (!rows.some((row: any) => row.sessionId === sessionId))
        rows = [...rows, { sessionId, title: sessionId, startedAt: 1, lastActiveAt: 2 }];
      runs[index]!.resolve({ receipt });
    },
    frames,
    handlers,
    get link() {
      return link;
    },
    rows(next: Array<Record<string, unknown>>) {
      rows = next;
    },
    /** The Hub registers a Session (for example after its first input). */
    register(sessionId: string, initial: Frame[] = []) {
      frames[sessionId] = initial;
    },
    /** Make one method for one Session fail, or wait. */
    fail(method: SessionV3Method, sessionId: string, error?: unknown) {
      if (error === undefined) failures.delete(method + ":" + sessionId);
      else failures.set(method + ":" + sessionId, error);
    },
    hold(method: SessionV3Method, sessionId: string, until?: Promise<unknown>) {
      if (until) holds.set(method + ":" + sessionId, until);
      else holds.delete(method + ":" + sessionId);
    },
    count: (method: string, sessionId?: string) =>
      calls.filter(
        (c) => c.method === method && (sessionId === undefined || c.params.sessionId === sessionId),
      ).length,
    /** Append journal frames; push every changed row and a barrier. */
    append(sessionId: string, next: Frame[]) {
      const before = new Map(
        opened(sessionId).turns.flatMap((t) =>
          (t.items ?? []).map((i) => [i.turnId + "/" + i.itemId, JSON.stringify(i)]),
        ),
      );
      frames[sessionId] = [...frames[sessionId]!, ...next];
      const open = opened(sessionId);
      for (const { items, ...turn } of [...open.turns].reverse()) {
        const changed = (items ?? []).filter(
          (i) => before.get(i.turnId + "/" + i.itemId) !== JSON.stringify(i),
        );
        if (!changed.length) continue;
        notice(
          sessionId,
          turn.status === "inProgress" ? "session-v2/turn/started" : "session-v2/turn/completed",
          { turn },
        );
        for (const item of changed)
          notice(
            sessionId,
            item.status === "inProgress" ? "session-v2/item/updated" : "session-v2/item/completed",
            { item },
          );
      }
      notice(sessionId, "session-v2/synchronized", { watermark: open.watermark });
    },
    status(sessionId: string, runState: RunState) {
      runStates.set(sessionId, runState);
      notice(sessionId, "session-v2/session/status", {
        status: { sessionId, runState, pending: { questions: [], approvals: [] } },
      });
    },
    /** A legacy (non-session) notification such as agent/approvalRequest. */
    event: emit,
    connection: () => connectionId,
    /** Main lost the socket and reconnected: a new link. */
    reconnect() {
      onStatus?.({ connectionId, bindingId: binding.id, status: "disconnected" });
      link++;
      onStatus?.({ connectionId, bindingId: binding.id, status: "connected", link });
    },
    drop(error?: string) {
      onStatus?.({
        connectionId,
        bindingId: binding.id,
        status: "disconnected",
        ...(error ? { error } : {}),
      });
    },
  };
}
