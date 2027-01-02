import { isWorkerDecision, type workerApprovalDispatch } from "./worker-approvals.js";
import { targetsQuickChat } from "../../shared/desktop-agent-methods.js";
import { interruptSessionTurn, isHostQuickChatId, nativeQuickChatStopResult, teamCreationModel } from "@cjhyy/code-shell-host/session-v2";
import { randomUUID } from "node:crypto";
import { creationMount } from "@cjhyy/code-shell-core/internal";
import type { NativeRetryScope } from "./native-creation-retry.js";
import {
  unassignedSessionProject,
  WORK_ORDER_NOTIFICATION,
  WORKER_EPOCH_ENV,
} from "@cjhyy/code-shell-core/session-v2";
import type { NativeCreation, RuntimeConfirmation } from "./session-creation.js";
import type {
  SessionV2Registration,
} from "@cjhyy/code-shell-host/session-v2";
import { basename } from "node:path";
import type { InputAttachmentMeta } from "@cjhyy/code-shell-server/storage";
import { isRootMigrationReply } from "../../shared/project-migration.js";
import { hostRuntimePath } from "../../host/runtime-path.js";
import type { PetProjectionSnapshotResult } from "@cjhyy/code-shell-pet";
import { applyNativeRunAdmission, prepareAgentRunMetadata } from "../agent-run-metadata.js";
import {
  admitWorkbenchRun,
  RunAdmissionError,
  type SessionRunAdmissions,
} from "./session-run-admission.js";
import { rendererRunFactReader } from "./renderer-run-facts.js";
import { WorkerCommandError, type DesktopHostServer } from "./server.js";
import { routeAudienceOutput } from "../../host/composition/output-audiences.js";
import type { OutputAudiences } from "../../shared/output-audiences.js";
import type { WorkbenchAdmission, HostWorkerRequest } from "./ingress-wire.js";
import { WorkerRunOperations } from "./worker-run-operations.js";
import type { HostRunOperations } from "../../host/composition/run-operations.js";
import type { OutputHistoryFence } from "../../shared/output-history-fence.js";
import { isDesktopAgentMethod } from "../../shared/desktop-agent-methods.js";
import type { HostOutput } from "./host-output.js";
import type { OutputPublication } from "./stored-output.js";
import { WorkerBridgeCore, type WorkerRpcOutcome } from "@cjhyy/code-shell-server/worker";
import { parseWorkerLine, type ParsedWorkerLine } from "../worker-line.js";
import type { WorkerCommand, WorkerNotice, WorkerPort } from "./worker-wire.js";

/** A person's own decision is marked `manual` by the window; the marker stops at the Host. */
function withoutManualMarker(request: HostWorkerRequest) {
  const params: unknown = request.params;
  if (request.method !== "agent/approve" || !params || typeof params !== "object")
    return { request, manual: false };
  const { manual, decidedOn: _untrusted, ...rest } = params as Record<string, unknown>;
  // History names the surface a person answered on; the Host states it, not the window.
  const decided = manual === true ? { ...rest, decidedOn: "desktop" } : rest;
  return { request: { ...request, params: decided }, manual: manual === true };
}

/** One stdio executor lives and dies with this particular utility generation. */
export function bindHostWorker(
  port: WorkerPort,
  launch: { execPath: string; entryPath: string },
  observers: {
    output?: HostOutput;
    onStarted?(): void;
    sessionRegistration?: {
      retry?(scope: NativeRetryScope, check: () => void): Promise<boolean>;
      confirmRuntime?(event: RuntimeConfirmation): Promise<unknown>;
      register(receipt: SessionV2Registration, creation: NativeCreation): Promise<boolean | null>;
      recover(
        scope: Omit<SessionV2Registration, "createdAt">,
        creation: NativeCreation,
      ): Promise<boolean | null>;
      failed(error: unknown): void;
    };
    historyFence?: OutputHistoryFence;
    /** Decides the permission and model of each workbench run. */
    runAdmission?: SessionRunAdmissions;
    observeMobileRun?: DesktopHostServer["observeMobileRun"];
    inputs?: import("./session-v2-methods.js").SessionInputControl;
    runOperations?: HostRunOperations;
    sessionLive?: Pick<
      import("@cjhyy/code-shell-host/session-v2").SessionLiveSource,
      "background" | "workerExited" | "updateSubagents"
    >;
    teamWorkOrders?: Pick<
      import("@cjhyy/code-shell-host/session-v2").TeamWorkOrders,
      "workerStarted" | "workerExited" | "observe"
    >;
    dispatchApproval: ReturnType<typeof workerApprovalDispatch>;
    observeWorkerLine?(line: ParsedWorkerLine): void | "stale";
    workerExited?(generation: number): void;
    /** Core accepted a decision a person made in the window (marked `manual`). */
    approvalAccepted(params: Record<string, unknown>): void;
    petProjection?: {
      observe(line: ParsedWorkerLine): boolean;
      workerState(generation: number, state: "active" | "disconnected" | "reclaimed"): void;
    };
  },
) {
  let active = true;
  let generation = 0;
  let nextAdmission = 0;
  const admissions = new Map<
    number,
    { finish(value: WorkbenchAdmission): void; fail(error: Error): void }
  >();
  const workbenchRuns = new Map<
    string | number,
    {
      sessionId: string;
      projectId: string;
      creation: NativeCreation;
      registration?: Promise<boolean | null>;
    }
  >();
  /** Runs waiting for Core's `agent/runAccepted`, by request id. */
  const acceptances = new Map<unknown, () => void>();
  // A view alone cannot authorize model requests. Keep each admitted child
  // bound only while that physical request is owned by this worker generation.
  const privateRuns = new Set<{ sessionId: string; generation: number }>();
  let audiences: OutputAudiences = { windows: [] };
  let allDeltas = false;
  let deltaSessions = new Set<string>();
  let env: NodeJS.ProcessEnv = {};
  const post = (message: WorkerNotice) => {
    if (!active) return;
    try {
      port.postMessage(message);
    } catch {
      void close();
    }
  };
  /** The reply waits until a Session its run created is in the directory. */
  async function confirmCreation(requestId: string | number) {
    const admitted = workbenchRuns.get(requestId);
    const handler = observers.sessionRegistration;
    if (!admitted || !handler || (await admitted.registration)) return;
    const { sessionId, projectId, creation } = admitted;
    try {
      await handler.recover({ sessionId, projectId }, creation);
    } catch (error) {
      handler.failed(error);
    }
  }
  function checkNativeWrite(method: unknown, params: unknown) {
    if (
      method === "agent/admittedGoalControl" &&
      params &&
      typeof params === "object" &&
      "goalControlMethod" in params
    )
      method = params.goalControlMethod;
    if (
      !observers.historyFence ||
      !isDesktopAgentMethod(method) ||
      !params ||
      typeof params !== "object"
    )
      return;
    const source =
      "sourceSessionId" in params && method === "agent/forkSession"
        ? params.sourceSessionId
        : "sessionId" in params
          ? params.sessionId
          : undefined;
    if (typeof source === "string") observers.historyFence.assertAvailable(source);
    if (
      method === "agent/forkSession" &&
      "targetSessionId" in params &&
      typeof params.targetSessionId === "string"
    )
      observers.historyFence.assertAvailable(params.targetSessionId);
  }
  const runs =
    observers.runOperations &&
    new WorkerRunOperations(observers.runOperations, () => active && core.hasLiveWorker());
  const core: WorkerBridgeCore = new WorkerBridgeCore({
    ...(runs && {
      onOperationDisconnect: () => runs.close(),
      operationLedger: (req, current) => runs.run(req, current),
    }),
    ...launch,
    // Every process gets its own name, so an older one can no longer be heard.
    buildEnv: () => ({
      ...env,
      [WORKER_EPOCH_ENV]: observers.teamWorkOrders?.workerStarted(generation),
    }),
    onWorkerStarted: ({ pid }) => {
      post({ type: "started", generation, pid });
      observers.onStarted?.();
      observers.petProjection?.workerState(generation, "active");
    },
    onSpawnFailed: () => {
      post({ type: "spawn-failed", generation });
      observers.petProjection?.workerState(generation, "disconnected");
    },
    onSpawnError: (error) => {
      post({ type: "spawn-failed", generation, message: String(error) });
      observers.petProjection?.workerState(generation, "disconnected");
    },
    onExit: (info) => {
      privateRuns.clear();
      runs?.close();
      try {
        void observers.teamWorkOrders?.workerExited(generation);
        observers.workerExited?.(generation);
        observers.sessionLive?.workerExited();
        observers.petProjection?.workerState(generation, info.clean ? "reclaimed" : "disconnected");
      } finally {
        const ended = generation;
        if (observers.output)
          void observers.output.mutate({ type: "worker-exit" }).then(
            () => post({ type: "exit", generation: ended, info }),
            () => {},
          );
        else post({ type: "exit", generation: ended, info });
      }
    },
    onStderr: (text) => post({ type: "stderr", generation, text }),
  });
  const later = (message: WorkerNotice) => {
    if (observers.output) void observers.output.drain().then(() => post(message));
    else post(message);
  };
  const forwardLine = (line: string) => {
    const parsed = parseWorkerLine(line);
    if (isRootMigrationReply(parsed.message)) return;
    const notification = parsed.message as {
      method?: string;
      id?: unknown;
      params?: unknown;
    } | null;
    if (notification?.method === "host/sessionSubagents" && notification.id === undefined) {
      observers.sessionLive?.updateSubagents(notification.params);
      return;
    }
    if (notification?.method === "host/sessionBackground" && notification.id === undefined) {
      observers.sessionLive?.background(notification.params);
      return;
    }
    if (notification?.method === WORK_ORDER_NOTIFICATION) {
      if (notification.id === undefined)
        void observers.teamWorkOrders?.observe(generation, notification.params);
      return;
    }
    if (notification?.method === "host/teamSessionCreated") {
      // The native worker is the only source of this private proof. Consume it
      // here, even when malformed. No projection or renderer receives it.
      const handler = observers.sessionRegistration;
      const creation = nativeTeamCreation(notification.params);
      if (notification.id === undefined && creation && handler) {
        const { sessionId, projectId, createdAt } = creation;
        void handler.register({ sessionId, projectId, createdAt }, creation)
          .then((ok) => {
            if (!ok) handler.failed(new Error("Team Session registration was not confirmed"));
          }, handler.failed);
      }
      return;
    }
    if (observers.petProjection?.observe(parsed)) return;
    runs?.observe(parsed.message);
    const method = (parsed.message as { method?: string } | null)?.method;
    if (method === "agent/runAccepted")
      acceptances.get((notification?.params as { requestId?: unknown } | null)?.requestId)?.();
    let stale = false;
    try {
      stale = observers.observeWorkerLine?.(parsed) === "stale";
    } finally {
      if (method === "agent/streamEvent" && observers.output) observers.output.push(line);
      else if (typeof method === "string" && method.startsWith("desktop/"))
        post({ type: "line", generation, line });
      else if (!stale) later({ type: "line", generation, line });
    }
  };
  core.subscribeLines(forwardLine);
  const requestWorker: WorkerBridgeCore["request"] = (method, params, options) => {
    if (!isWorkerDecision(method))
      return core.request(method, params, options);
    return observers.dispatchApproval(method, params, (answer) =>
      core.request(method, answer, {
        ...options, ensureWorker: false, settleOnExit: true, failFast: true, timeoutMs: 0,
      }), forwardLine, options.timeoutMs);
  };
  function nativeAdmission(
    request: HostWorkerRequest | import("./ingress-wire.js").ExternalWorkbenchRequest
      | { method: "quick-chat-dispose"; sessionId: string },
  ) {
    const call = ++nextAdmission;
    return new Promise<WorkbenchAdmission>((resolve, reject) => {
      const timer = request.method === "quick-chat-dispose" || request.method.startsWith("external/")
        ? undefined
        : setTimeout(() => {
            admissions.delete(call);
            reject(new Error("Agent admission timed out"));
          }, 30_000).unref();
      admissions.set(call, {
        finish(value) {
          clearTimeout(timer);
          admissions.delete(call);
          resolve(value);
        },
        fail(error) {
          clearTimeout(timer);
          admissions.delete(call);
          reject(error);
        },
      });
      if (request.method === "quick-chat-dispose")
        post({ type: "quick-chat-dispose", call, sessionId: request.sessionId });
      else post({ type: "renderer-prepare", call, request });
    });
  }
  const startup = Promise.withResolvers<boolean>();
  let closing: Promise<void> | undefined;
  function close() {
    if (closing) return closing;
    active = false;
    startup.resolve(false);
    for (const pending of admissions.values()) pending.fail(new Error("Desktop Host was closed"));
    admissions.clear();
    runs?.close();
    closing = core.stopAndWait();
    port.close();
    return closing;
  }
  port.on("close", () => {
    void close();
  });
  port.on("message", function receive(event) {
    const { data, ports } = event;
    for (const foreign of ports) foreign.close();
    if (ports.length || !active || !data || typeof data !== "object") return;
    const message = data as WorkerCommand;
    if (message.type === "quick-chat-ready") {
      startup.resolve(true);
      return;
    }
    if (message.type === "renderer-admitted") {
      admissions.get(message.call)?.finish(message.admission);
      return;
    }
    if (message.type === "output-audiences") {
      audiences = message.bindings;
      return;
    }
    if (message.type === "delta-interest") {
      allDeltas = message.all;
      deltaSessions = new Set(message.sessions);
      return;
    }
    if (message.type === "output" || message.type === "snapshot") {
      const output = observers.output;
      if (!output) {
        post({ type: "output-result", call: message.call, error: "Desktop output unavailable" });
        return;
      }
      const job =
        message.type === "snapshot"
          ? output.snapshot(message.sessionId, message.sinceSeq)
          : output.mutate(message.command);
      void job.then(
        (snapshot) =>
          post({ type: "output-result", call: message.call, ...(snapshot ? { snapshot } : {}) }),
        (error) => post({ type: "output-result", call: message.call, error: String(error) }),
      );
      return;
    }
    if (!Number.isSafeInteger(message.generation)) return;
    if (message.type === "start") {
      if (
        core.hasChild() ||
        message.generation <= generation ||
        typeof message.cwd !== "string" ||
        !message.env ||
        typeof message.env !== "object"
      )
        return;
      generation = message.generation;
      const path = hostRuntimePath.searchPath(message.env.PATH);
      env = {
        ...message.env,
        ...(path !== undefined && { PATH: path }),
        CODE_SHELL_BACKGROUND_ADMISSION: "1",
        CODE_SHELL_PRIVATE_LEDGER: runs ? "host" : undefined,
        ELECTRON_RUN_AS_NODE: "1",
        CODESHELL_AGENT_STDIO: "1",
      };
      core.ensureWorker(message.cwd);
      return;
    }
    if (message.type === "request") {
      if (message.generation !== generation) {
        post({ type: "result", call: message.call, outcome: { status: "sendFailed" } });
        return;
      }
      const recoveryClose =
        message.method === "agent/closeSession" &&
        message.options.meta?.origin === "host" &&
        message.options.meta.producer === "output-history-recovery" &&
        (message.params as { onlyIfIdle?: unknown } | null)?.onlyIfIdle === true;
      try {
        if (!recoveryClose) checkNativeWrite(message.method, message.params);
      } catch (error) {
        post({
          type: "result",
          call: message.call,
          outcome: {
            status: "error",
            error: { code: -32001, message: (error as Error).message },
          },
        });
        return;
      }
      // Main's own Stops (task page, Mimi, panels, automations) follow the clients' path.
      const settle =
        message.method === "agent/cancel"
          ? observers.inputs?.commands.beginStop({ ...(message.params as object | undefined) })
          : undefined;
      void requestWorker(message.method, message.params, { ...message.options, ensureWorker: false })
        .then((outcome) => {
          settle?.(outcome.status === "result" ? outcome.result : undefined);
          later({ type: "result", call: message.call, outcome });
        });
    } else if (message.generation === generation) {
      if (message.type === "stop") {
        runs?.close();
        core.kill();
      } else if (message.type === "write" && typeof message.line === "string") {
        const frame = parseWorkerLine(message.line).message as
          | { id?: unknown; method?: unknown; params?: unknown }
          | null
          | undefined;
        try {
          checkNativeWrite(frame?.method, frame?.params);
          // Main sends its private tool callbacks as raw writes. Only
          // user-originated frames enter the human approval service.
          if (message.userInput && isWorkerDecision(frame?.method)) {
            const id = frame.id;
            if (typeof id !== "number" && typeof id !== "string") return;
            void requestWorker(frame.method, frame.params, {
              id, timeoutMs: 30_000, failFast: true, settleOnExit: true, consume: true,
              meta: { origin: "mobile", producer: "mobile-approval" },
            }).then((reply) => {
              if (!active || message.generation !== generation) return;
              if (reply.status === "result" || reply.status === "error")
                forwardLine(JSON.stringify({
                  jsonrpc: "2.0", id,
                  ...(reply.status === "result" ? { result: reply.result } : { error: reply.error }),
                }));
            });
            return;
          }
          const token = (frame?.params as { sessionInputToken?: unknown } | undefined)
            ?.sessionInputToken;
          if (message.mobileChat && frame?.method === "agent/run" && typeof token === "string") {
            const pending = observers.inputs?.pendingMobileStop(token);
            // Re-enter through the generation and history checks after Core answers.
            if (pending) return void pending.then(() => receive(event));
            observers.inputs?.takeMobileInput(token);
          }
          if (frame?.method === "agent/cancel" && frame.params && typeof frame.params === "object") {
            const settle = observers.inputs?.commands.beginStop(frame.params);
            if (settle) {
              if (typeof frame.id !== "string" && typeof frame.id !== "number") {
                settle(undefined);
                throw new Error("A targeted Stop requires a request ID");
              }
              void core.request("agent/cancel", frame.params, {
                id: frame.id, timeoutMs: 30_000, failFast: true, settleOnExit: true, consume: false,
                meta: { origin: "host", producer: "scoped-stop" },
              }).then((reply) => settle(reply.status === "result" ? reply.result : undefined));
              return;
            }
          }
        } catch (error) {
          if (typeof frame?.id === "string" || typeof frame?.id === "number")
            post({
              type: "line",
              generation,
              line: JSON.stringify({
                jsonrpc: "2.0",
                id: frame.id,
                error: { code: -32001, message: (error as Error).message },
              }),
            });
          return;
        }
        const params = frame?.params as
          | {
              sessionId?: string;
              task?: string;
              displayText?: string;
              clientMessageId?: string;
              attachments?: InputAttachmentMeta[];
              cwd?: string;
              projectId?: string;
              rootId?: string;
              captureSessionV2Creation?: string;
            }
          | undefined;
        const sessionId = params?.sessionId;
        if (
          message.mobileChat &&
          frame?.method === "agent/run" &&
          typeof frame.id === "string" &&
          typeof sessionId === "string" &&
          typeof params?.task === "string" &&
          typeof params.clientMessageId === "string" &&
          observers.observeMobileRun
        ) {
          const requestId = frame.id;
          if (message.creates && observers.sessionRegistration && typeof params.cwd === "string") {
            // Main has resolved the project of this turn. A folder outside every
            // project keeps no directory row: its registration is refused.
            const projectId = params.projectId ?? unassignedSessionProject;
            const creation = {
              sessionId,
              projectId,
              rootId: params.rootId ?? unassignedSessionProject,
              settings: message.creates,
              proofId: randomUUID(),
              mount: creationMount(params.cwd),
              cwd: params.cwd,
            };
            params.captureSessionV2Creation = creation.proofId;
            workbenchRuns.set(requestId, { sessionId, projectId, creation });
          }
          const release = observers.observeMobileRun(requestId, sessionId, {
            type: "session_user_message",
            sessionId,
            // A Mimi delegation's task begins with a model-only brief.
            text: typeof params.displayText === "string" ? params.displayText : params.task,
            clientMessageId: params.clientMessageId,
            attachments: params.attachments?.map((attachment) => ({
              name: attachment.originalName ?? basename(attachment.path),
              path: attachment.relPath ?? attachment.path,
              absPath: attachment.absPath,
              mime: attachment.mime,
              size: attachment.size,
            })),
          });
          // Keep forwarding the ordinary RPC reply to Main. Stream output goes through
          // the asynchronous journal and must be published before the view expires.
          void core
            .request("agent/run", frame.params, {
              id: requestId,
              timeoutMs: 0,
              failFast: true,
              settleOnExit: true,
              consume: false,
              meta: { origin: "mobile", producer: "mobile-chat" },
            })
            .then(async () => {
              await observers.output?.drain();
              await confirmCreation(requestId);
            })
            .finally(() => {
              workbenchRuns.delete(requestId);
              release();
            });
        } else core.sendLine(message.line);
      }
    }
  });
  hostRuntimePath.whenReady(() => {
    if (active) port.start();
  });
  return {
    close,
    hasLiveWorker: () => active && core.hasLiveWorker(),
    requestStart: () => post({ type: "bound-input-ready" }),
    async sendBoundInput(
      params: Record<string, unknown>,
      context: Parameters<import("./session-v2-methods.js").NativeInputDispatch>[1],
    ) {
      const { progress } = context;
      const id = `session-bridge-run-${randomUUID()}`;
      if (!active || !core.canSend()) throw Error("Worker is unavailable");
      checkNativeWrite("agent/run", params);
      context.assertCurrent();
      progress.handedOff();
      acceptances.set(id, progress.accepted);
      try {
        const reply = await requestWorker("agent/run", params, {
          id, timeoutMs: 0, ensureWorker: false, failFast: true, settleOnExit: true, consume: true,
          meta: { origin: "host", producer: "session-bridge" },
        });
        if (reply.status === "result") return reply.result;
        if (reply.status === "error")
          throw new WorkerCommandError({
            ...reply.error,
            message: reply.error.message ?? "Worker rejected input",
            code: reply.error.code ?? -32603,
          });
        throw Error("Worker request ended: " + reply.status);
      } finally {
        acceptances.delete(id);
      }
    },
    hasQuickChatRun(sessionId: string) {
      if (!active || !isHostQuickChatId(sessionId) || !core.hasLiveWorker()) return false;
      for (const run of privateRuns)
        if (run.generation === generation && run.sessionId === sessionId) return true;
      return false;
    },
    async quickChatsReady() {
      if (!(await startup.promise) || !active) throw Error("Quick Chat Host closed");
    },
    async disposeQuickChat(sessionId: string) {
      if (!isHostQuickChatId(sessionId) || !active) throw Error("Quick Chat cleanup unavailable");
      const reply = await nativeAdmission({ method: "quick-chat-dispose", sessionId });
      if (reply.type !== "reply" || reply.error || reply.result !== true)
        throw Error("Quick Chat cleanup not confirmed");
    },
    async declineQuickChatApproval(route: {
      sessionId: string; requestId: string; connectionId?: string; generation?: number;
    }) {
      const { sessionId, requestId, connectionId, generation } = route;
      if (!isHostQuickChatId(sessionId) || !active || !core.canSend())
        throw Error("Quick Chat approval unavailable");
      const reply = await requestWorker("agent/approve", {
        sessionId, requestId, connectionId, generation,
        decision: { approved: false, reason: "手机快聊暂不支持交互审批，请在桌面打开快聊后重试。" },
      }, {
        id: "quick-decline:" + randomUUID(), timeoutMs: 5000, consume: true,
        ensureWorker: false, failFast: true, settleOnExit: true,
        meta: { origin: "host", producer: "quick-chat" },
      });
      if (reply.status !== "result") throw Error("Quick Chat refusal not confirmed");
      return reply.result;
    },
    /** Hands a waiting message to the turn that is running. Core checks the run. */
    async steerWork(params: Record<string, unknown>) {
      if (!active || !core.hasLiveWorker() || isHostQuickChatId(params.sessionId as string)) return;
      checkNativeWrite("agent/steer", params);
      const reply = await core.request("agent/steer", params, {
        id: "queue-insert:" + randomUUID(), timeoutMs: 30_000, consume: true,
        ensureWorker: false, failFast: true, settleOnExit: true,
        meta: { origin: "host", producer: "session-bridge" },
      });
      return reply.status === "result" ? reply.result : undefined;
    },
    async interruptWork(sessionId: string, expectedRunId: string) {
      if (!active || !core.hasLiveWorker() || isHostQuickChatId(sessionId)) return false;
      return interruptSessionTurn(sessionId, expectedRunId, observers.inputs?.commands, params => {
        checkNativeWrite("agent/cancel", params);
        return core.request("agent/cancel", params, {
          id: "guide:" + randomUUID(), timeoutMs: 30_000, consume: true,
          ensureWorker: false, failFast: true, settleOnExit: true,
          meta: { origin: "host", producer: "session-guide" },
        });
      });
    },
    async cancelQuickChat(sessionId: string, expectedRunId?: string) {
      if (!isHostQuickChatId(sessionId)) throw new Error("Invalid Quick Chat target");
      if (!active || !core.hasLiveWorker()) return { stopped: false };
      const params = { sessionId, expectedRunId };
      checkNativeWrite("agent/cancel", params);
      const reply = await core.request("agent/cancel", params, {
        id: "quick-stop:" + randomUUID(), timeoutMs: 30_000, consume: true,
        ensureWorker: false, failFast: true, settleOnExit: true,
        meta: { origin: "host", producer: "quick-chat" },
      });
      const result = nativeQuickChatStopResult(reply, expectedRunId);
      if (result) return { stopped: result.stopped };
      if (reply.status === "error") throw new WorkerCommandError({
        code: reply.error.code ?? -32603, message: reply.error.message ?? "Quick Chat stop failed",
      });
      throw Error("Quick Chat cancellation not confirmed");
    },
    releaseIdleSession: (sessionId: string) => core.releaseIdleSession(sessionId),
    async releaseWorkspace(sessionId: string) {
      if (!active || !core.hasLiveWorker()) return;
      const result = await core.request(
        "agent/releaseWorkspace",
        { sessionId },
        {
          id: "directory-release:" + ++nextAdmission,
          timeoutMs: 5_000,
          consume: true,
          failFast: true,
          settleOnExit: true,
          meta: { origin: "host", producer: "release-workspace" },
        },
      );
      if (result.status !== "result" || !(result.result as { ok?: boolean })?.ok)
        throw Error("Workspace release failed");
    },
    async petProjectionSnapshot() {
      if (!active || !core.hasLiveWorker()) return null;
      const result = await core.request("agent/getPetProjectionSnapshot", undefined, {
        id: "mimi-projection:" + ++nextAdmission,
        timeoutMs: 5_000,
        consume: true,
        failFast: true,
        settleOnExit: true,
        meta: { origin: "host", producer: "pet-projection-snapshot" },
      });
      return result.status === "result" ? (result.result as PetProjectionSnapshotResult) : null;
    },
    async externalCommand(
      request: import("./ingress-wire.js").ExternalWorkbenchRequest,
      current: () => void,
    ) {
      await hostRuntimePath.ready;
      current();
      if (!active || admissions.size >= 128) throw Error("External runtime admission unavailable");
      const admission = await nativeAdmission(request);
      current();
      if (admission.type !== "reply") throw Error("Invalid external runtime admission");
      if (admission.error) throw new WorkerCommandError(admission.error);
      return admission.result;
    },
    async rendererCommand(
      input: HostWorkerRequest,
      current: () => void,
      beforeDispatch = current,
      /** Marks the command as possibly in effect; called once, right before that. */
      sent: () => void = () => {},
      /** Told when the worker takes the command and when Core accepts its input. */
      progress?: import("./authority.js").HostRequestContext["progress"],
    ): Promise<unknown> {
      const quick = progress?.quickChat;
      if (quick) {
        if (input.method !== "agent/run" || !isHostQuickChatId(quick.sessionId) ||
            input.params.sessionId !== quick.sessionId || input.params.behaviorMode !== "quickChatRestricted")
          throw new Error("Invalid Quick Chat dispatch");
      } else if (input.quickChat) {
        if (
          !isHostQuickChatId(input.params.sessionId) ||
          (input.method !== "agent/approve" && input.method !== "agent/approvalKeepWaiting")
        )
          throw new Error("Invalid Quick Chat decision");
      } else if (targetsQuickChat(input.params)) {
        throw new Error("Quick Chat requires a Session view");
      }
      const { request, manual } = withoutManualMarker(quick ? { ...input, quickChat: true } : input);
      await hostRuntimePath.ready;
      beforeDispatch();
      if (!active || admissions.size >= 128) throw new Error("Agent admission is unavailable");
      // These controls operate solely on the actual worker. The port grant
      // already binds their session, including approvals during a busy Main.
      const local =
        core.canSend() &&
        [
          "agent/approve",
          "agent/approvalKeepWaiting",
          "agent/steer",
          "agent/unsteer",
          "agent/backgroundShells",
          "agent/configure",
          "agent/query",
        ].includes(request.method);
      // Main's admission already acts (stop signals, Goal control, run claims).
      if (!quick && input.quickChat && !local) throw new Error("Quick Chat worker unavailable");
      if (!local) sent();
      const admission: WorkbenchAdmission = local
        ? { type: "dispatch", id: request.id, generation }
        : await nativeAdmission(request);
      current();
      if (admission.type === "reply") {
        if (admission.error) throw new WorkerCommandError(admission.error);
        return admission.result ?? null;
      }
      const frame = {
        jsonrpc: "2.0",
        id: admission.id,
        method: request.method,
        params: request.params,
      };
      let normalized = prepareAgentRunMetadata(
        JSON.stringify(frame),
        { origin: "renderer", producer: "agent:msg" },
        rendererRunFactReader(admission.facts ?? {}),
      );
      // The Host fills permission and model; what the window sent is only a request.
      const admit = () => refusal(admitWorkbenchRun(observers.runAdmission, normalized, 3));
      let settings =
        request.method === "agent/run" && normalized.sessionId ? (quick ?? await admit()) : undefined;
      const check = () => {
        beforeDispatch();
        if (!active || generation !== admission.generation || !core.canSend())
          throw new Error("Worker generation changed");
      };
      check();
      const retry = observers.sessionRegistration?.retry;
      if (retry && !quick && normalized.sessionId && settings && !settings.admission.creating) {
        const restored = await retry(
          {
            sessionId: normalized.sessionId,
            projectId: normalized.resolvedProjectId ?? unassignedSessionProject,
            registered: !!settings.admission.registration,
            revalidate: settings.assertCurrent,
            trusted: admission.facts?.trust?.result === true,
          },
          check,
        );
        if (restored) {
          // The first decision had no directory row. Never dispatch with it.
          settings = await admit();
          if (!settings?.admission.registration) throw new Error("Session registration changed");
        }
      }
      if (settings) normalized = applyNativeRunAdmission(normalized, settings.admission);
      const { sessionId, resolvedProjectId, tentative } = normalized;
      const projectId =
        resolvedProjectId ??
        (admission.facts?.noRepo?.result ? unassignedSessionProject : undefined);
      const rootId =
        tentative?.mainRootId ??
        (projectId === unassignedSessionProject ? unassignedSessionProject : undefined);
      const registration =
        !quick && settings?.admission.creating && sessionId && tentative && projectId && rootId
          ? {
              sessionId,
              projectId,
              creation: {
                sessionId,
                projectId,
                rootId,
                settings: settings.admission.initial,
                proofId: randomUUID(),
                mount: creationMount(tentative.cwd),
                cwd: tentative.cwd,
              },
            }
          : undefined;
      if (progress?.stageCreation) {
        if (!registration) throw new RunAdmissionError("Session creation authority changed");
        await progress.stageCreation(registration.creation);
        check();
      }
      if (registration) workbenchRuns.set(admission.id, registration);
      const privateRun = quick && { sessionId: quick.sessionId, generation: admission.generation };
      let outcome: WorkerRpcOutcome;
      try {
        const params = JSON.parse(normalized.outLine).params;
        if (registration) params.captureSessionV2Creation = registration.creation.proofId;
        if (settings) await refusal(settings.assertCurrent());
        let pending: Promise<void> | undefined;
        while ((pending = progress?.pendingStop?.())) {
          await pending;
          if (settings) await refusal(settings.assertCurrent());
        }
        check();
        sent();
        if (privateRun) privateRuns.add(privateRun);
        progress?.handedOff();
        if (progress) acceptances.set(admission.id, () => progress.accepted());
        outcome = await requestWorker(request.method, params, {
          id: admission.id,
          timeoutMs: request.method === "agent/run" ? 0 : 30_000,
          failFast: true,
          settleOnExit: true,
          consume: true,
          meta: { origin: "renderer", producer: "agent:msg" },
        });
        await observers.output?.drain();
        await confirmCreation(admission.id);
      } finally {
        if (privateRun) privateRuns.delete(privateRun);
        acceptances.delete(admission.id);
        if (registration && workbenchRuns.get(admission.id) === registration)
          workbenchRuns.delete(admission.id);
      }
      const error =
        outcome.status === "error"
          ? outcome.error
          : outcome.status === "result"
            ? undefined
            : {
                code: -32002,
                message: "Worker request ended: " + outcome.status,
                // The worker had the command; whether it acted is unknown.
                data: { delivery: "unknown" },
              };
      const response = {
        jsonrpc: "2.0",
        id: admission.id,
        ...(error ? { error } : { result: outcome.status === "result" ? outcome.result : null }),
      };
      if (!local) post({ type: "renderer-settled", line: JSON.stringify(response) });
      // Only a person's marked decision is logged; anything automatic names nobody.
      if (!error && request.method === "agent/approve" && manual)
        try {
          observers.approvalAccepted(request.params);
        } catch {
          // The approval log is a side record; an accepted decision stays accepted.
        }
      current();
      if (error)
        throw new WorkerCommandError({
          code: error.code ?? -32603,
          message: error.message ?? "Worker request failed",
          ...("data" in error ? { data: error.data } : {}),
        });
      return outcome.status === "result" ? (outcome.result ?? null) : null;
    },
    observeSessionCreation(frame: OutputPublication) {
      const { requestId, envelope } = frame;
      const event = envelope.event as Record<string, unknown> | undefined;
      if (
        frame.origin === "worker" &&
        event?.type === "session_started" &&
        event.agentId === undefined &&
        event.sessionId === envelope.sessionId &&
        event.createdSessionAt === undefined &&
        typeof event.runId === "string" &&
        typeof event.outputCursor === "string"
      ) {
        const handler = observers.sessionRegistration;
        void handler
          ?.confirmRuntime?.({
            sessionId: envelope.sessionId,
            runtime: "native",
            runId: event.runId,
          })
          .catch(handler.failed);
        return;
      }
      const admitted = requestId === undefined ? undefined : workbenchRuns.get(requestId);
      if (
        !admitted ||
        admitted.registration ||
        admitted.sessionId !== envelope.sessionId ||
        !observers.sessionRegistration
      )
        return;
      const receipt = sessionV2Registration(frame, admitted.projectId);
      if (!receipt) return;
      const { register, failed } = observers.sessionRegistration;
      admitted.creation.createdAt = receipt.createdAt;
      admitted.registration = register(receipt, admitted.creation).catch((error) => {
        failed(error);
        return false;
      });
    },
    pauseOutput: (paused: boolean) => core.pauseOutput(paused),
    publish(frames: OutputPublication[]) {
      const deliveries = routeAudienceOutput(frames, audiences);
      if (deliveries.length) post({ type: "audience-output", outputs: deliveries });
      const observed = frames.filter(({ envelope }) => {
        if (allDeltas || deltaSessions.has(envelope.sessionId)) return true;
        const type = (envelope.event as { type?: string } | null)?.type;
        return type !== "text_delta" && type !== "thinking_delta" && type !== "tool_use_args_delta";
      });
      if (observed.length) post({ type: "frames", frames: observed });
    },
  };
}

/** A refused admission reaches the window with its own message. */
function refusal<T>(run: Promise<T>): Promise<T> {
  return run.catch((error) => {
    throw error instanceof RunAdmissionError
      ? new WorkerCommandError({ code: error.code, message: error.message })
      : error;
  });
}

function nativeTeamCreation(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { sessionId, projectId, teamId, rootId, cwd, proofId, createdAt } =
    value as Record<string, unknown>;
  if (
    typeof sessionId !== "string" || !sessionId ||
    typeof teamId !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(teamId) ||
    typeof projectId !== "string" || !projectId ||
    typeof rootId !== "string" || !rootId ||
    typeof cwd !== "string" || !cwd ||
    typeof proofId !== "string" || !proofId ||
    typeof createdAt !== "number" || !Number.isSafeInteger(createdAt)
  ) return;
  const binding = teamCreationModel(value as Record<string, unknown>);
  if (!binding) return;
  return { sessionId, projectId, teamId, rootId, cwd, proofId, createdAt, ...binding };
}

/** The existing trusted worker stream supplies the creation receipt. Session
 * registration is never a renderer request or a side effect of listing. */
export function sessionV2Registration(
  frame: OutputPublication,
  projectId: string | undefined,
): SessionV2Registration | undefined {
  const { origin, envelope } = frame;
  const event = envelope.event as Record<string, unknown> | undefined;
  if (
    origin !== "worker" ||
    !projectId ||
    event?.type !== "session_started" ||
    event.agentId !== undefined ||
    event.sessionId !== envelope.sessionId ||
    typeof event.outputCursor !== "string" ||
    typeof event.createdSessionAt !== "number" ||
    !Number.isSafeInteger(event.createdSessionAt)
  )
    return undefined;
  return { sessionId: envelope.sessionId, projectId, createdAt: event.createdSessionAt };
}
