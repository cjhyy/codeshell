import {
  continuesInterruptedGoal,
  createExternalGoalRpcHandler,
  goalLeftAlone,
  isExternalGoalRequest,
  type GoalRpcRequest,
} from "../../main/external-runtime-goal-rpc.js";
import { createExternalRendererCommands } from "../../main/external-runtime-renderer-commands.js";
import { randomUUID } from "node:crypto";
import {
  externalRuntimeRpcRoute,
  type CallExternalRuntime,
  type ExternalRuntimeReply,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type { HostedRuntimeBackground } from "../../main/external-runtime-control.js";
import { record } from "../../shared/external-runtime-port.js";
import type { HostedExternalRuntimeScopes } from "./external-runtime-scopes.js";
import type { ExternalRuntimeStartRequest } from "../../main/external-runtime-lifecycle.js";
import { PrivateHostPeer, type PrivatePort } from "../native-peer.js";
import { createExternalRuntimeCommands } from "./external-runtime-commands.js";
import type { ExternalRuntimeLifecycle } from "../../main/external-runtime-lifecycle.js";
import type { ExternalRuntimeMainCallbackPort } from "../../main/external-runtime-main-callbacks.js";

export interface HostedExternalRuntimeCallbacks extends ExternalRuntimeMainCallbackPort {
  stateChanged(sessionId: string, active: boolean, ownerId?: number): void;
  beforeInterrupt(sessionId: string, keepGoal: boolean): Promise<void>;
}

/** Global lifecycle control, bound only to Main's private connection. Provider and renderer
 * channels have their own narrower method tables. */
export function serveExternalRuntimeControl(
  port: PrivatePort,
  create: (callbacks: HostedExternalRuntimeCallbacks) => ExternalRuntimeLifecycle,
  scopes?: Pick<HostedExternalRuntimeScopes, "withStart">,
  background?: HostedRuntimeBackground & {
    observe: typeof import("@cjhyy/code-shell-core/internal").observeBackgroundWorkChange;
  },
  inputs?: import("../../main/desktop-host/session-v2-methods.js").SessionInputControl,
) {
  let commands: ReturnType<typeof createExternalRuntimeCommands> | undefined;
  let unobserve: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  let service: ExternalRuntimeLifecycle | undefined;
  const settled = Promise.withResolvers<void>();
  const connectionId = randomUUID();
  const lifetime = new AbortController();
  async function dispatch(
    method: string,
    input: unknown,
    signal: AbortSignal,
  ): Promise<ExternalRuntimeReply> {
    if (!commands || !Object.hasOwn(commands.methods, method))
      throw Error("Unknown external runtime command");
    signal.throwIfAborted();
    const fn = commands.methods[method as keyof typeof commands.methods];
    try {
      if (
        scopes &&
        (method === "ensure" ||
          method === "ensureContinuation" ||
          method === "lookupSubmission" ||
          method === "prepareSubmission")
      ) {
        if (
          !record(input) ||
          typeof input.scopeId !== "string" ||
          !Array.isArray(input.args) ||
          input.args.length !==
            (method === "prepareSubmission" ? 4 : method === "lookupSubmission" ? 3 : 1) ||
          !record(input.args[0])
        )
          throw Error("Missing external runtime start admission");
        const args = input.args;
        const request = args[0] as ExternalRuntimeStartRequest;
        return {
          ok: true,
          value: await scopes.withStart(input.scopeId, request, async () => {
            signal.throwIfAborted();
            return Reflect.apply(fn, undefined, args);
          }),
        };
      }
      if (!Array.isArray(input)) throw Error("Invalid external runtime arguments");
      return { ok: true, value: await Reflect.apply(fn, undefined, input) };
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code !== "string" || !/^[A-Z][A-Z_0-9]{0,95}$/.test(code)) throw error;
      return { ok: false, message: error instanceof Error ? error.message : String(error), code };
    }
  }
  const peer = new PrivateHostPeer(
    port,
    (method, input, signal) => {
      if (method === "connection/id" && input === null) return connectionId;
      if (externalRuntimeRpcRoute(method))
        throw Error("Session and Goal requests require the Host server");
      return dispatch(method, input, signal);
    },
    () => {
      lifetime.abort(Error("External runtime connection closed"));
      unsubscribe?.();
      unobserve?.();
      void (async () => {
        // The writer might have disconnected between workspace/begin and workspace/end.
        await commands?.close();
        await service?.stopAll();
      })().then(settled.resolve, settled.reject);
    },
  );
  // Disconnection is asynchronous. A caller can still await close() to inspect disposal errors.
  void settled.promise.catch(() => {});
  try {
    service = create({
      authorizeStart: (token) => peer.call("start/authorize", token),
      authorizeInput: (token) => peer.call("input/authorize", token),
      inputAccepted: (token, receipt) =>
        peer.notify("input/accepted", receipt ? { token, receipt } : token),
      stateChanged: (sessionId, active, ownerId) =>
        peer.notify("session/state", { sessionId, active, ownerId }),
      beforeInterrupt: (sessionId, keepGoal) => {
        // The lifecycle has checked the owner, runtime epoch and exact run.
        if (!keepGoal) inputs?.commands.stop(sessionId);
        return peer.call("run/interrupt", { sessionId, keepGoal });
      },
    });
    commands = createExternalRuntimeCommands(service, background, inputs);
    unobserve = background?.observe((change) => peer.notify("background/changed", change));
    unsubscribe = service.subscribeViews((sessionId, view) =>
      peer.notify("view", { sessionId, view }),
    );
  } catch (error) {
    peer.close();
    throw error;
  }
  const owner = service;
  const renderer = createExternalRendererCommands({
    answerReserved: (id, key, text, caller, inputId, reservation) =>
      owner.answerRunningGoal(id, key, text, caller, inputId, undefined, reservation),
    externalRuntimeControl: () => ({
      send: owner.sendWithHooks.bind(owner),
      interrupt: owner.interrupt.bind(owner),
      stop: owner.stop.bind(owner),
      yieldGoal: owner.yieldGoal.bind(owner),
      answerRunningGoal: (id, key, answer, caller, messageId) =>
        owner.answerRunningGoal(id, key, answer, caller, messageId),
    }),
    externalRuntimeMirror: {
      getCwd(id, caller) {
        const view = owner.view(id);
        return view?.live && view.ownerWebContentsId === caller ? view.cwd : undefined;
      },
      hasSession: (id) => owner.view(id)?.live === true,
      captureActiveRun(id, caller) {
        const view = owner.view(id);
        return view?.live &&
          view.ownerWebContentsId === caller &&
          view.runActive &&
          view.runId &&
          view.runtimeEpoch !== undefined
          ? { runtimeEpoch: view.runtimeEpoch, runId: view.runId }
          : undefined;
      },
    },
  });
  const goalHandler = createExternalGoalRpcHandler({
    isExternalSession: (id) => owner.view(id)?.live === true,
    authorize: (id, caller) => {
      if (owner.view(id)?.ownerWebContentsId !== caller) throw Error("External Goal owner changed");
    },
    prepareResume: async (id, caller) => {
      if (!owner.canResumeGoal(id, caller)) throw Error("External Goal runtime changed");
    },
    service: () => ({
      getGoal: owner.getGoal.bind(owner),
      updateGoal: async (...args) => owner.updateGoal(...args),
      deleteGoal: async (...args) => owner.deleteGoal(...args),
      extendGoal: async (...args) => owner.extendGoal(...args),
    }),
    onGoalRead: (id) => peer.notify("goal/readObserved", id),
  });
  const call: CallExternalRuntime = async (route, request, signal) => {
    if (request?.connectionId !== connectionId || externalRuntimeRpcRoute(request.method) !== route)
      throw Error("Invalid external runtime connection or method");
    const active = AbortSignal.any([signal, lifetime.signal]);
    active.throwIfAborted();
    const reply = await dispatch(
      request.method,
      request.scopeId === undefined
        ? request.args
        : { scopeId: request.scopeId, args: request.args },
      active,
    );
    // Native projections travel on a different channel. Flush earlier notices
    // before a caller can issue its next request using the mirror.
    await peer.call("view/synchronized", null, active);
    active.throwIfAborted();
    return reply;
  };
  return {
    view: (id: string) => owner.view(id),
    append: (...args: Parameters<ExternalRuntimeLifecycle["append"]>) => owner.append(...args),
    workGeneration: (...args: Parameters<ExternalRuntimeLifecycle["workGeneration"]>) =>
      owner.workGeneration(...args),
    controlDelegatedWork: (...args: Parameters<ExternalRuntimeLifecycle["controlDelegatedWork"]>) =>
      owner.controlDelegatedWork(...args),
    call,
    renderer,
    goal(request: GoalRpcRequest, caller: number, check: () => void) {
      if (!isExternalGoalRequest(request)) return;
      const id = request.params?.sessionId;
      if (typeof id !== "string" || !owner.view(id)?.live) return;
      if (continuesInterruptedGoal(request)) return Promise.resolve(goalLeftAlone(request));
      if (
        request.method === "agent/goalUpdate" &&
        request.params?.paused === false &&
        !owner.canResumeGoal(id, caller)
      )
        return; // A paused provider may need a new native admission for its exact workspace.
      return goalHandler(request, caller, check);
    },
    closed: settled.promise,
    close() {
      peer.close();
      return settled.promise;
    },
  };
}
