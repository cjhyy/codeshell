import { WithdrawalNotSaved } from "./scoped-input.js";
/** Stop and steer share the worker's current-turn identity boundary. */
import type { Engine } from "../engine/engine.js";
import { assertGoalContinuation, type GoalConfig } from "../goal/lifecycle.js";
import { continuedTurnOpts, type AdmitBackgroundRun } from "./background-result-wakeup.js";
import type { ChatSession } from "./chat-session.js";
import type { ChatSessionManager } from "./chat-session-manager.js";
import { hasPendingRunStarts } from "./run-start-claims.js";
import type { Transport } from "./transport.js";
import {
  ErrorCodes,
  createErrorResponse,
  createNotification,
  createResponse,
  type RpcRequest,
  type SteerParams,
  type RunParams,
} from "./types.js";

/** Share run controls and diagnostic labels across managed and legacy runs. */
export function runOptions(params: RunParams, readGoal: () => GoalConfig | undefined) {
  if (params.goalContinuation !== undefined)
    assertGoalContinuation(params.goalContinuation, readGoal(), params.goal, params.disableGoal);
  const base = params.mobileGoalBase;
  if (
    base !== undefined &&
    (!params.sessionId ||
      !params.clientMessageId ||
      // Replacing a Goal needs a reserved input. Requiring none only narrows.
      (base !== null && !params.sessionInputToken) ||
      typeof params.goal !== "string" ||
      !params.goal.trim() ||
      params.disableGoal ||
      (base !== null &&
        (!base ||
          typeof base.goalId !== "string" ||
          !base.goalId ||
          !Number.isSafeInteger(base.revision) ||
          base.revision < 1)))
  )
    throw Error("Invalid mobile Goal input");
  return {
    ...(base !== undefined && { mobileGoalBase: base && { ...base } }),
    goal:
      typeof params.goal === "string" || (params.goal != null && typeof params.goal === "object")
        ? params.goal
        : undefined,
    disableGoal: params.disableGoal === true,
    goalContinuation: params.goalContinuation,
    modelTraceSource: params.modelTraceSource,
    configuredModel: params.configuredModel,
    ...(params.turnModel && { turnModel: { ...params.turnModel } }),
  };
}

interface RunControlHost {
  scopedInputs?: import("./scoped-input.js").ScopedInputs;
  transport: Pick<Transport, "send">;
  chatManager: ChatSessionManager | null;
}

interface CancelHost extends RunControlHost {
  cancelRunStarts: (manager: ChatSessionManager, sessionId: string) => boolean;
  cancelBackgroundPark?: (sessionId: string, origin?: string) => boolean;
  cancelSessionApprovals: (session: ChatSession) => void;
  /** Record the user's stop on the goal, so a later process never continues it by itself. */
  releaseGoal: (sessionId: string, session?: ChatSession) => boolean | void;
  cancelLegacyRun: () => boolean;
}

interface SteerHost extends RunControlHost {
  legacyEngine: Engine | null;
}

/** Another run is current or being prepared, so a Stop for `runId` came too late. */
function replacedRun(manager: ChatSessionManager, sessionId: string, runId: string): boolean {
  const session = manager.get(sessionId);
  if (session?.isBusy()) return session.activeRunId !== runId;
  return hasPendingRunStarts(manager, sessionId);
}

function stopWarning(saved?: boolean | void) {
  return saved === false
    ? { stopSaved: false, message: "已停止，停止标记尚未保存。重启前请检查存储空间和写入权限。" }
    : {};
}

export function handleCancelRequest(req: RpcRequest, host: CancelHost): void {
  const params = (req.params ?? {}) as unknown as import("./types.js").CancelParams;

  const { expectedClientMessageId, expectedRunId } = params;
  if (
    expectedRunId !== undefined &&
    (typeof expectedRunId !== "string" || !expectedRunId.trim() || !host.chatManager)
  ) {
    host.transport.send(
      createErrorResponse(
        req.id,
        ErrorCodes.InvalidParams,
        "expectedRunId must be a non-empty string for a managed session",
      ),
    );
    return;
  }
  if (
    params.withdrawInput !== undefined &&
    (params.withdrawInput !== true || !expectedClientMessageId || !host.scopedInputs)
  ) {
    host.transport.send(
      createErrorResponse(req.id, ErrorCodes.InvalidParams, "Withdrawal needs a scoped input"),
    );
    return;
  }
  if (expectedClientMessageId !== undefined) {
    if (
      typeof params.expectedClientMessageId !== "string" ||
      !params.expectedClientMessageId.trim() ||
      typeof params.sessionId !== "string" ||
      !params.sessionId
    ) {
      host.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          "sessionId and a non-empty expectedClientMessageId are required",
        ),
      );
      return;
    }
    if (!host.chatManager) {
      host.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          "Scoped cancellation requires a managed session",
        ),
      );
      return;
    }
    const session = host.chatManager.get(params.sessionId);
    if (
      params.withdrawInput &&
      session?.matchesActiveTurn(expectedClientMessageId, undefined, true) &&
      !session.matchesActiveTurn(expectedClientMessageId, expectedRunId, true)
    ) {
      host.transport.send(createResponse(req.id, { ok: true, stopped: false, withdrawn: false }));
      return;
    }
    const withdrawn = params.withdrawInput
      ? host.scopedInputs!.withdraw(host.chatManager, params.sessionId, expectedClientMessageId)
      : undefined;
    const activeRunId = session?.activeRunId;
    const stoppedTurn =
      session?.cancelActiveTurn(
        params.expectedClientMessageId,
        params.expectedRunId,
        params.withdrawInput,
      ) ?? false;
    if (stoppedTurn && session) {
      host.releaseGoal(params.sessionId, session);
      host.cancelSessionApprovals(session);
      host.transport.send(
        createNotification("host/scopedRunStopped", {
          sessionId: params.sessionId,
          clientMessageId: params.expectedClientMessageId,
          runId: activeRunId ?? params.expectedRunId,
        }),
      );
    }
    if (withdrawn) {
      void withdrawn.then(
        (result) =>
          host.transport.send(
            createResponse(req.id, {
              ok: true,
              ...result,
              stopped: stoppedTurn || result.stopped,
              ...stopWarning(stoppedTurn ? session?.lastStopSaved : undefined),
            }),
          ),
        (error: unknown) =>
          host.transport.send(
            createErrorResponse(
              req.id,
              ErrorCodes.InternalError,
              error instanceof WithdrawalNotSaved ? error.message : "Input withdrawal failed",
            ),
          ),
      );
      return;
    }
    const stopped =
      stoppedTurn ||
      (host.cancelBackgroundPark?.(params.sessionId, params.expectedClientMessageId) ?? false);
    // A late Stop is scoped to its original turn. It must neither cancel a
    // newer start reservation nor drain queued closure/report turns.
    host.transport.send(
      createResponse(req.id, {
        ok: true,
        stopped,
        ...stopWarning(stoppedTurn ? session?.lastStopSaved : undefined),
      }),
    );
    return;
  }

  // ChatSessionManager path: cancel a specific session
  if (host.chatManager) {
    if (typeof params.sessionId !== "string" || params.sessionId.length === 0) {
      host.transport.send(
        createErrorResponse(req.id, ErrorCodes.InvalidParams, "sessionId is required"),
      );
      return;
    }
    const manager = host.chatManager;
    if (expectedRunId !== undefined && replacedRun(manager, params.sessionId, expectedRunId)) {
      host.transport.send(createResponse(req.id, { ok: true, stopped: false }));
      return;
    }
    const stopped = (saved?: boolean | void) => {
      if (expectedRunId === undefined) {
        host.transport.send(createResponse(req.id, { ok: true, ...stopWarning(saved) }));
        return;
      }
      host.transport.send(
        createNotification("host/scopedRunStopped", {
          sessionId: params.sessionId,
          runId: expectedRunId,
          sessionWide: true,
        }),
      );
      host.transport.send(
        createResponse(req.id, { ok: true, stopped: true, ...stopWarning(saved) }),
      );
    };
    const stoppedStart = host.cancelRunStarts(manager, params.sessionId);
    const s = manager.get(params.sessionId);
    const saved = host.releaseGoal(params.sessionId, s);
    if (!s && (stoppedStart || host.cancelBackgroundPark?.(params.sessionId))) {
      stopped(saved);
      return;
    }
    if (!s) {
      host.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.SessionClosed,
          `No such session: ${params.sessionId}`,
        ),
      );
      return;
    }
    s.cancel();
    // s.cancel() only aborts the engine controller + drains queued turns. The
    // session's pendingApprovals (askUser / browser_action / tool approvals)
    // are NOT driven directly by the abort signal. Left alone, an awaiting
    // AskUserQuestion would now wait forever, while bounded request types
    // would wait until APPROVAL_TIMEOUT_MS. Resolve them as cancelled now and
    // clear any matching timers, mirroring the legacy path below.
    host.cancelSessionApprovals(s);
    stopped(s.lastStopSaved);
    return;
  }

  if (!host.cancelLegacyRun()) {
    host.transport.send(
      createErrorResponse(req.id, ErrorCodes.SessionClosed, "Agent is not running"),
    );
    return;
  }
  host.transport.send(createResponse(req.id, { ok: true }));
}

export function handleSteerRequest(req: RpcRequest, host: SteerHost): void {
  const params = (req.params ?? {}) as unknown as SteerParams;
  if (!params.text || !params.sessionId) {
    host.transport.send(
      createErrorResponse(req.id, ErrorCodes.InvalidParams, "text and sessionId required"),
    );
    return;
  }
  if (params.expectedClientMessageId !== undefined || params.expectedRunId !== undefined) {
    if (
      (params.expectedRunId !== undefined &&
        (typeof params.expectedRunId !== "string" || !params.expectedRunId.trim())) ||
      (params.expectedClientMessageId !== undefined &&
        (typeof params.expectedClientMessageId !== "string" ||
          !params.expectedClientMessageId.trim()))
    ) {
      host.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          "Expected turn identifiers must be non-empty strings",
        ),
      );
      return;
    }
    const session = host.chatManager?.get(params.sessionId);
    // Workbench views know the physical run even when a different device
    // started it. Preserve the stronger two-key check for delegated work.
    const matches =
      params.expectedClientMessageId === undefined
        ? session?.activeRunId === params.expectedRunId
        : session?.matchesActiveTurn(params.expectedClientMessageId, params.expectedRunId);
    if (!matches) {
      host.transport.send(
        createResponse(req.id, {
          ok: true,
          accepted: false,
          ...(params.id ? { id: params.id } : {}),
        }),
      );
      return;
    }
  }
  if (host.chatManager?.isUnavailable(params.sessionId)) {
    host.transport.send(
      createErrorResponse(
        req.id,
        ErrorCodes.SessionClosed,
        `Session is closing or closed: ${params.sessionId}`,
      ),
    );
    return;
  }
  const engine = host.chatManager
    ? host.chatManager.get(params.sessionId)?.engine
    : host.legacyEngine;
  if (!engine) {
    host.transport.send(
      createErrorResponse(req.id, ErrorCodes.SessionClosed, `No such session: ${params.sessionId}`),
    );
    return;
  }
  try {
    const result = engine.enqueueSteer(
      params.sessionId,
      params.text,
      params.id,
      params.clientMessageId,
      params.attachments,
    );
    host.transport.send(createResponse(req.id, { ok: true, ...result }));
  } catch (err) {
    host.transport.send(
      createErrorResponse(req.id, ErrorCodes.InternalError, (err as Error).message),
    );
  }
}

/** Compare the worker-issued entry revision and mutate before the FIFO can advance. */
export function handleQueuedInputRequest(req: RpcRequest, host: RunControlHost): void {
  const { sessionId, expectedClientMessageId, action, revision, text } = req.params ?? {};
  if (
    typeof sessionId !== "string" ||
    !sessionId ||
    typeof expectedClientMessageId !== "string" ||
    !expectedClientMessageId.trim() ||
    (action !== "inspect" && action !== "correct" && action !== "cancel") ||
    (action !== "inspect" && (typeof revision !== "string" || !revision.trim())) ||
    (action === "correct" && (typeof text !== "string" || !text.trim() || text.length > 8000))
  ) {
    host.transport.send(
      createErrorResponse(req.id, ErrorCodes.InvalidParams, "Invalid queued input control"),
    );
    return;
  }
  const session = host.chatManager?.get(sessionId);
  if (
    action === "inspect" &&
    req.params?.includeBackground === true &&
    host.chatManager &&
    host.scopedInputs
  ) {
    const revision = session?.queuedInputRevision(expectedClientMessageId);
    const background = host.scopedInputs.inspect(
      host.chatManager,
      sessionId,
      expectedClientMessageId,
    );
    host.transport.send(createResponse(req.id, { accepted: !!revision, revision, background }));
    return;
  }
  if (!session || host.chatManager?.isUnavailable(sessionId)) {
    host.transport.send(createResponse(req.id, { accepted: false }));
    return;
  }
  if (action === "inspect") {
    const current = session.queuedInputRevision(expectedClientMessageId);
    host.transport.send(
      createResponse(req.id, current ? { accepted: true, revision: current } : { accepted: false }),
    );
    return;
  }
  const version = session.changeQueuedInput(
    expectedClientMessageId,
    revision as string,
    action === "correct" ? (text as string) : undefined,
  );
  host.transport.send(
    createResponse(req.id, version ? { accepted: true, version } : { accepted: false }),
  );
}

/** Check and enqueue synchronously so a successor cannot take the source turn's place. */
export function handleQueueFollowUpRequest(
  req: RpcRequest,
  host: RunControlHost & {
    stream(id: string, event: import("../types.js").StreamEvent): void;
    boundary(id: string, state: "start" | "end" | "error"): void;
    admitBackground?: AdmitBackgroundRun;
  },
) {
  const params = (req.params ?? {}) as unknown as import("./types.js").QueueFollowUpParams;
  const {
    sessionId,
    expectedClientMessageId,
    expectedRunId,
    expectedQueueRevision,
    clientMessageId,
    text,
  } = params;
  if (
    ![sessionId, expectedClientMessageId, clientMessageId].every(
      (value) => typeof value === "string" && value.trim() && value.length <= 256,
    ) ||
    (expectedRunId !== undefined && (typeof expectedRunId !== "string" || !expectedRunId.trim())) ||
    (expectedQueueRevision !== undefined &&
      (typeof expectedQueueRevision !== "string" ||
        !expectedQueueRevision ||
        expectedRunId !== undefined)) ||
    typeof text !== "string" ||
    !text.trim() ||
    text.length > 8000 ||
    clientMessageId === expectedClientMessageId
  ) {
    host.transport.send(
      createErrorResponse(req.id, ErrorCodes.InvalidParams, "Invalid scoped follow-up input"),
    );
    return;
  }
  const manager = host.chatManager;
  const session = manager?.get(sessionId);
  if (
    !session ||
    manager?.isUnavailable(sessionId) ||
    (expectedQueueRevision
      ? session.queuedInputRevision(expectedClientMessageId) !== expectedQueueRevision
      : !session.matchesActiveTurn(expectedClientMessageId, expectedRunId))
  ) {
    host.transport.send(createResponse(req.id, { accepted: false }));
    return;
  }
  const continuation = continuedTurnOpts(
    session,
    session.captureFollowUpOptions(expectedQueueRevision ? expectedClientMessageId : undefined),
    host.admitBackground,
  );
  const run = session.enqueueTurn(text, {
    ...continuation,
    clientMessageId,
    displayText: text,
    echoDisplayTextOnStart: true,
    trigger: "user",
    assertCanStart: () => {
      if (manager?.get(sessionId) !== session || manager.isUnavailable(sessionId))
        throw Error("The original follow-up Session is unavailable");
      continuation.assertCanStart?.();
    },
    onStream: (event) => host.stream(sessionId, event),
  });
  host.boundary(sessionId, "start");
  void run.then(
    () => host.boundary(sessionId, "end"),
    (error) => {
      host.boundary(sessionId, "error");
      host.stream(sessionId, { type: "error", error: String(error), clientMessageId });
    },
  );
  host.transport.send(createResponse(req.id, { accepted: true, clientMessageId }));
}

/** Configured connections and v2 inputs acknowledge the durable claim after queue admission. */
export function runAcceptance(
  params: RunParams,
  requestId: RpcRequest["id"],
  notify: (payload: { requestId: RpcRequest["id"]; sessionId: string }) => void,
) {
  const { sessionId, clientMessageId } = params;
  const durable = params.configuredModel !== undefined || params.sessionInputToken !== undefined;
  let open = true,
    sent = false;
  const publish = () => {
    if (open && !sent) {
      sent = true;
      notify({ requestId, sessionId: sessionId ?? "" });
    }
  };
  return {
    queued: () => {
      if (!durable) publish();
    },
    observe: (event: import("../types.js").StreamEvent) => {
      if (
        durable &&
        event.type === "session_started" &&
        event.sessionId === sessionId &&
        (!("agentId" in event) || event.agentId === undefined) &&
        typeof event.runId === "string" &&
        event.runId.length > 0 &&
        event.clientMessageId === clientMessageId
      )
        publish();
    },
    close: () => {
      open = false;
    },
  };
}
