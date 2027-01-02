import {
  unassignedSessionProject,
  sessionHostInitialize,
  sessionHistoryReadMethods,
  sessionV3,
  type SessionV3Method,
  type SessionV3Params,
  type SessionV3Result,
  type SessionDirectoryEntry,
} from "@cjhyy/code-shell-core/session-v2";
import type {
  DesktopSessionBridge,
  DesktopSessionEvent,
  SessionReply,
} from "../src/shared/session-transport";
import { project, user, done } from "./session-items-fixture";

type MaybePromise<T> = T | Promise<T>;
export type HistorySeed = {
  id: string;
  title?: string;
  updatedAt: number;
  model?: string;
  settings?: SessionDirectoryEntry["settings"];
  modelSource?: SessionDirectoryEntry["modelSource"];
  projectId?: string;
  archivedAt?: number;
  parentSessionId?: string;
  link?: SessionDirectoryEntry["link"];
};
type Meta = SessionV3Params<"session-v2/sessions/updateMeta">;
export function historyBridge(options: {
  rows(): HistorySeed[];
  projects?(): string[];
  list?(request: SessionV3Params<"session-v2/sessions/list">): Promise<void | HistorySeed[]>;
  rename?(request: Meta): Promise<void>;
  control?(request: SessionV3Params<"session-v2/sessions/control">): Promise<SessionV3Result<"session-v2/sessions/control">>;
  queue?(request: SessionV3Params<"session-v2/sessions/queue">): SessionV3Result<"session-v2/sessions/queue">;
  receipt?(request: SessionV3Params<"session-v2/sessions/getInputReceipt">): SessionV3Result<"session-v2/sessions/getInputReceipt">;
  read?(method: SessionV3Method, params: any): void | Promise<void>;
  /** The settings the Host stores for an `updateSettings` write (default: the patch). */
  updateSettings?(
    request: SessionV3Params<"session-v2/sessions/updateSettings">,
  ): SessionV3Result<"session-v2/sessions/updateSettings">["settings"] | void;
  /** What the engine behind a model supports, on top of the defaults below. */
  capabilities?(
    request: SessionV3Params<"session-v2/sessions/runtimeCapabilities">,
  ): MaybePromise<Partial<SessionV3Result<"session-v2/sessions/runtimeCapabilities">["capabilities"]>>;
  createDraftId?(): string;
  message?: string;
}) {
  let receive: ((event: DesktopSessionEvent) => void) | undefined;
  let directoryVersion = 1,
    serial = 0,
    hostId = "host";
  const seed = project([]).open.session;
  function row(s: HistorySeed): SessionDirectoryEntry {
    return {
      ...seed,
      hostId,
      projectId: s.projectId ?? "p",
      sessionId: s.id,
      title: s.title ?? s.id,
      ...(s.settings && { settings: s.settings }),
      ...(s.modelSource && { modelSource: s.modelSource }),
      ...(s.model && { effective: { model: s.model } }),
      lastActivityAt: s.updatedAt,
      archivedAt: s.archivedAt,
      parentSessionId: s.parentSessionId,
      ...(s.link && { link: s.link }),
    };
  }
  let shown: Parameters<typeof project>[0] | undefined;
  const turns = (sessionId: string) =>
    project(
      shown?.map((frame) => ({ ...frame, sessionId, runId: "run-shown" })) ?? [
        { ...user("Earlier question", "early"), sessionId, runId: "old" },
        { ...done("Earlier answer"), runId: "old" },
        { ...user(options.message ?? "Historical transcript from original storage"), sessionId },
        done("Current answer"),
      ],
      sessionId,
    ).open;
  const handlers: Partial<{
    [M in SessionV3Method]: (
      p: SessionV3Params<M>,
    ) => SessionV3Result<M> | Promise<SessionV3Result<M>>;
  }> = {
    initialize: (p) =>
      sessionV3.initialize.result.parse(
        sessionHostInitialize(3, hostId, p, sessionHistoryReadMethods, { push: true }, true),
      ),
    "session-v2/sessions/runtimeCapabilities": async (request) => {
      const { model, includeSessionMessages } = request;
      const own = await options.capabilities?.(request);
      return {
      hostId,
      capabilities: {
        goal: true, permissionModes: ["default", "plan"],
        append: !model?.startsWith("codex/"), handoff: !!model?.startsWith("codex/"),
        ...(includeSessionMessages && { sessionMessages: !model?.startsWith("codex/") }),
        answerRunningGoal: !!model?.startsWith("codex/"), compact: false,
        effort: false, quickChat: false,
        ...own,
      },
      };
    },
    "session-v2/sessions/control": (request) => options.control ? options.control(request)
      : request.action.kind === "append"
      ? { kind: "queued", turnId: request.action.expectedRunId }
      : { kind: "completed", value: { ok: true } },
    ...(options.receipt && {"session-v2/sessions/getInputReceipt":options.receipt}),
    ...(options.queue && { "session-v2/sessions/queue": options.queue }),
    "session-v2/projects/list": () => ({
      hostId,
      projects: (options.projects?.() ?? ["p"]).map((projectId) => ({
        projectId,
        name: projectId,
      })),
    }),
    "session-v2/sessions/subscribeDirectory": () => ({
      subscriptionId: "dir" + ++serial,
      epoch: "e",
      directoryVersion,
    }),
    "session-v2/sessions/unsubscribeDirectory": () => ({}),
    "session-v2/sessions/list": async (p) => {
      const snapshot = await options.list?.(p);
      const rows = (snapshot ?? options.rows())
        .map(row)
        .filter(
          (s) => s.projectId === p.projectId && (p.includeArchived || s.archivedAt === undefined),
        );
      const start = Number(p.cursor ?? 0),
        end = start + (p.limit ?? 64);
      return {
        hostId,
        projectId: p.projectId,
        directoryVersion,
        sessions: rows.slice(start, end),
        ...(end < rows.length && { nextCursor: String(end) }),
      };
    },
    "session-v2/sessions/updateMeta": async (p) => {
      await options.rename?.(p);
      return {
        session: row(options.rows().find((s) => s.id === p.sessionId)!),
        directoryVersion: ++directoryVersion,
      };
    },
    "session-v2/sessions/updateSettings": (p) => {
      const settings = options.updateSettings?.(p) ?? {
        ...(p.permission && { permission: p.permission }),
        ...(p.model && { model: p.model }),
        ...(p.effort && { effort: p.effort }),
      };
      return { settings, effective: settings, directoryVersion: ++directoryVersion };
    },
    "session-v2/sessions/open": ({ sessionId }) => {
      const open = turns(sessionId);
      return {
        ...open,
        session: row(options.rows().find((s) => s.id === sessionId)!),
        turns: open.turns.slice(0, 1),
        backwardsCursor: "older",
      };
    },
    "session-v2/turns/list": ({ sessionId }) => ({ data: turns(sessionId).turns.slice(-1) }),
    "session-v2/sessions/changes": (p) => ({
      turns: [],
      items: [],
      removed: [],
      next: Number(p.since),
      more: false,
      reset: false,
    }),
    "session-v2/sessions/subscribe": () => ({
      subscriptionId: "watch" + ++serial,
      epoch: "e",
      watermark: 4,
    }),
    "session-v2/sessions/unsubscribe": () => ({}),
  };
  async function request<M extends SessionV3Method>(
    method: M,
    input: SessionV3Params<M>,
  ): Promise<SessionReply<M>> {
    const params = sessionV3[method].params.parse(input) as SessionV3Params<M>;
    await options.read?.(method, params);
    const handler = handlers[method];
    if (!handler) throw Error("Unexpected request " + method);
    return {
      ok: true,
      result: sessionV3[method].result.parse(await handler(params)) as SessionV3Result<M>,
    };
  }
  function ready(host = "host", frameGeneration = 1) {
    hostId = host;
    receive?.({ type: "ready", frameGeneration, request, retireSession() {} });
  }
  const bridge: DesktopSessionBridge = {
    unassignedProject: unassignedSessionProject,
    async listProject() {
      throw Error("Unexpected direct directory read");
    },
    async discardDraft() {
      throw Error("Unexpected draft discard");
    },
    createDraftId() {
      if (options.createDraftId) return options.createDraftId();
      throw Error("Unexpected draft");
    },
    listen(listener) {
      if (receive) throw Error("Duplicate listener");
      receive = listener;
      queueMicrotask(() => {
        if (receive === listener) ready();
      });
      return () => {
        receive = undefined;
      };
    },
  };
  return {
    bridge,
    ready,
    row,
    /** Replace every Session's transcript with one turn, `run-shown`. */
    show(frames: Parameters<typeof project>[0]) {
      shown = frames;
    },
    send(event: DesktopSessionEvent) {
      receive?.(event);
    },
  };
}
