import type { OwnerRunFields } from "./host-contracts.js";
import {
  CONTINUE_TURN,
  createNoticeActionExecutor,
  type NoticeActionControls,
  type NoticeActionExecutor,
  type NoticeActionRouter,
  type NoticeLiveGoal,
} from "./pet-notice-actions.js";
import {
  interpretReply,
  type RecentLine,
  type ReplyInterpretation,
  type ReplyItem,
  type ReplyModel,
} from "./pet-notice-reply-interpreter.js";
import {
  createReplyModels,
  type ExternalReplyModel,
  type ReplyModelOptions,
} from "./pet-notice-reply-models.js";
import type { NoticeActionRecord } from "./pet-notice-types.js";
import type { BoundSessionInput } from "./session-conversation-bridge.js";

type WorkerRequest = (
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  options: { meta: { origin: "host"; producer: string } },
) => Promise<{ ok: true; result: unknown } | { ok: false; message: string; code?: number }>;

/** The slice of the desktop external runtime control the actions use (trusted Main calls). */
export interface NoticeExternalRuntime {
  getGoal(sessionId: string): unknown;
  updateGoal(
    sessionId: string,
    patch: { paused: false; expectedGoalId: string; expectedRevision: number },
  ): Promise<{ updated?: boolean }>;
  deleteGoal(
    sessionId: string,
    expected: { expectedGoalId: string; expectedRevision: number },
  ): { cleared: boolean } | Promise<{ cleared: boolean }>;
}

/** Live external runtimes (Main's mirror). Says nothing about a Session that is not connected. */
export interface NoticeExternalState {
  hasSession(sessionId: string): boolean;
  isSessionRunning(sessionId: string): boolean;
}

export interface NoticeSessionInput extends BoundSessionInput {
  source: "notice";
  displayText: string;
  attachments?: import("./host-contracts.js").InputAttachmentMeta[];
}

export interface NoticeActionControlsDeps {
  worker: { requestWorker: WorkerRequest };
  /** The Host's queue of a native Session. Resolves once the message is kept. */
  queueNative(input: NoticeSessionInput): Promise<string | void>;
  external: () => NoticeExternalRuntime | undefined;
  externalState: NoticeExternalState;
  /**
   * The stored external Session: undefined only when its record is confirmed
   * absent (deleted); throws when the record cannot be read.
   */
  externalSession: (sessionId: string) => { archivedAt?: number } | undefined;
  /** The host submission: restores a runtime that is not connected, then sends. */
  externalSubmit(input: {
    sessionId: string;
    text: string;
    displayText?: string;
    clientMessageId: string;
    attachments?: import("./host-contracts.js").InputAttachmentMeta[];
    fromOwner?: true;
  }): Promise<{ started: boolean; reason?: string; uncertain?: true }>;
  ownerRunFields: OwnerRunFields;
  /** The projection's Sessions (run state). */
  sessions: () => ReadonlyArray<{ agentSessionId: string; runState?: string }>;
  longTasks: {
    get(taskId: string): { status: string } | undefined | Promise<{ status: string } | undefined>;
    control(request: {
      taskId: string;
      action: "retry" | "cancel";
    }): Promise<{ ok: true } | { ok: false; message: string }>;
  };
  retryInput: NoticeActionControls["retryInput"];
  workspace: (sessionId: string) => Promise<string | undefined>;
  openPath: NoticeActionControls["openPath"];
  openExternal: (url: string) => Promise<void>;
  locateSession: (sessionId: string) => void;
}

const META = { meta: { origin: "host" as const, producer: "pet-notice-action" } };
/** The reply model budget in a chat bound to a Session (its route call times out at 20 s). */
export const BOUND_TIMEOUT_MS = 8_000;

function liveGoal(value: unknown): NoticeLiveGoal | null {
  if (!value || typeof value !== "object") return null;
  const goal = value as { goal?: unknown; goalId?: unknown; revision?: unknown; paused?: unknown };
  if (typeof goal.goal !== "string" || !goal.goal) return null;
  return {
    ...(typeof goal.goalId === "string" ? { goalId: goal.goalId } : {}),
    ...(typeof goal.revision === "number" ? { revision: goal.revision } : {}),
    paused: goal.paused === true,
  };
}

/**
 * Main's controls behind notice items: native Sessions through the worker's
 * RPC (`agent/goalGet`, `agent/goalDelete`, `agent/run`), desktop external
 * runtimes through their service, long tasks through the coordinator, and
 * the desktop shell for opening results.
 */
export function createNoticeActionControls(deps: NoticeActionControlsDeps): NoticeActionControls {
  const request = async (method: string, params: Record<string, unknown>) => {
    const outcome = await deps.worker.requestWorker(method, params, 10_000, META);
    if (!outcome.ok) throw new Error(outcome.message);
    return outcome.result;
  };
  const submitExternal = async (input: Parameters<typeof deps.externalSubmit>[0]) => {
    const result = await deps.externalSubmit(input);
    if (!result.started)
      throw Object.assign(new Error(result.reason ?? "external submission failed"), {
        uncertain: result.uncertain === true,
      });
  };
  return {
    async goal(sessionId, runtime) {
      if (runtime === "external") {
        const external = deps.external();
        // Still starting: the Goal cannot be read, which is not the same as having none.
        if (!external) throw new Error("external runtime service is unavailable");
        return liveGoal(await external.getGoal(sessionId));
      }
      return liveGoal(await request("agent/goalGet", { sessionId }));
    },
    sessionState(sessionId, runtime) {
      if (runtime === "external") {
        if (deps.externalState.hasSession(sessionId))
          return deps.externalState.isSessionRunning(sessionId) ? "running" : "idle";
        // Not connected (a restart, an idle release) is not deleted: ask the stored Session.
        try {
          const stored = deps.externalSession(sessionId);
          if (!stored) return "missing";
          return stored.archivedAt === undefined ? "idle" : "archived";
        } catch {
          return "unknown";
        }
      }
      const session = deps.sessions().find((entry) => entry.agentSessionId === sessionId);
      // A Session the catalog no longer lists was deleted (or archived away).
      if (!session) return "missing";
      return session.runState === "running" || session.runState === "queued" ? "running" : "idle";
    },
    async send(sessionId, runtime, input) {
      if (runtime === "external") {
        await submitExternal({ sessionId, ...input });
        return;
      }
      // A refusal is known before anything is kept: the Host reads the settings
      // again when the message's turn comes.
      await deps.ownerRunFields(sessionId, input.fromOwner).catch((error: unknown) => {
        throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), {
          uncertain: false,
        });
      });
      const { clientMessageId, text, displayText, attachments, fromOwner } = input;
      return deps.queueNative({
        sessionId,
        source: "notice",
        text,
        displayText,
        clientMessageId,
        ...(attachments && { attachments }),
        ...(fromOwner && { fromOwner }),
      });
    },
    async resumeGoal(sessionId, runtime, expected, fromOwner) {
      const cas = { expectedGoalId: expected.goalId, expectedRevision: expected.revision };
      if (runtime === "external") {
        const external = deps.external();
        if (!external) throw new Error("external runtime service is unavailable");
        if (fromOwner || !deps.externalState.hasSession(sessionId)) {
          // Only a connected runtime takes the control, and it keeps the settings it runs with.
          // An ordinary message starts the runtime with the Session's settings and resumes its
          // paused Goal (`ExternalRuntimeGoals.start`).
          const live = liveGoal(await external.getGoal(sessionId));
          if (live?.goalId !== expected.goalId || live.revision !== expected.revision) return false;
          await submitExternal({
            sessionId,
            ...CONTINUE_TURN,
            clientMessageId: `pet-notice-goal-${expected.goalId}-${expected.revision}`,
            ...(fromOwner && { fromOwner }),
          });
          return true;
        }
        // It sends its own resume message: a new run, with fresh counters.
        return (await external.updateGoal(sessionId, { paused: false, ...cas })).updated === true;
      }
      // Core schedules the resume turn itself, after it has answered. A Host that
      // refuses that turn is asked first, so whoever resumes the Goal hears why.
      const refused = (error: unknown) =>
        Object.assign(error instanceof Error ? error : new Error(String(error)), {
          uncertain: false,
        });
      const settings = await deps.ownerRunFields(sessionId, fromOwner).catch((error) => {
        throw refused(error);
      });
      if (settings.planMode === true) throw refused("计划模式下不能继续目标，请先切换权限模式。");
      const result = (await request("agent/goalUpdate", {
        sessionId,
        paused: false,
        ...cas,
        ...(!fromOwner && { continues: true }),
      })) as { updated?: unknown };
      return result?.updated === true;
    },
    async deleteGoal(sessionId, runtime, expected) {
      const cas = { expectedGoalId: expected.goalId, expectedRevision: expected.revision };
      if (runtime === "external")
        return (await deps.external()?.deleteGoal(sessionId, cas))?.cleared === true;
      const result = (await request("agent/goalDelete", { sessionId, ...cas })) as {
        deleted?: unknown;
      };
      return result?.deleted === true;
    },
    task: (taskId) => deps.longTasks.get(taskId),
    controlTask: (taskId, action) => deps.longTasks.control({ taskId, action }),
    retryInput: deps.retryInput,
    workspace: deps.workspace,
    openPath: deps.openPath,
    openExternal: deps.openExternal,
    locateSession: deps.locateSession,
  };
}

/**
 * What PetImDecisions needs to read owner replies and act on notice items:
 * the reply model chain (auxiliary, then Mimi's model) and the item executor
 * over Main's controls.
 */
export function createOwnerReplyHandling(
  deps: NoticeActionControlsDeps & {
    router: NoticeActionRouter & {
      openActionItems(channel: string): NoticeActionRecord[] | Promise<NoticeActionRecord[]>;
    };
    /** Settings cwd for the reply models. */
    cwd: string;
    models?: ReplyModel[];
    openHosts?: () => readonly string[];
    /** External selection is interpreted by a separate restricted Host runtime. */
    externalReplyModel?: ExternalReplyModel;
    accounting?: ReplyModelOptions["accounting"];
    now?: () => number;
    onError: (error: unknown) => void;
  },
): {
  interpret: (
    message: string,
    items: ReplyItem[],
    options: { bound: boolean; recent?: readonly RecentLine[] },
  ) => Promise<ReplyInterpretation | undefined>;
  actions: {
    items(channel: string): NoticeActionRecord[] | Promise<NoticeActionRecord[]>;
    execute: NoticeActionExecutor["execute"];
  };
} {
  const executor = createNoticeActionExecutor({
    router: deps.router,
    controls: createNoticeActionControls(deps),
    openHosts: deps.openHosts,
    onError: deps.onError,
    ...(deps.now ? { now: deps.now } : {}),
  });
  return {
    interpret: (message, items, { bound, recent }) => {
      const models =
        deps.models ??
        createReplyModels(deps.cwd, {
          external: deps.externalReplyModel,
          ...(deps.accounting ? { accounting: deps.accounting } : {}),
        });
      return interpretReply({
        message,
        items,
        ...(recent ? { recent } : {}),
        // A bound chat answers inside the gateway's 20 s route call: one model, 8 s.
        ...(bound ? { models: models.slice(0, 1), timeoutMs: BOUND_TIMEOUT_MS } : { models }),
        onError: (error) => deps.onError(error),
      });
    },
    actions: {
      items: (channel) => deps.router.openActionItems(channel),
      execute: (request) => executor.execute(request),
    },
  };
}
