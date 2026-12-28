import {
  type ExternalNativeRuntimePolicy,
  type NativeRuntimeOffer,
  type ExternalRuntimeServiceDeps,
  type ExternalMainToolDispatch,
  ExternalRuntimeMainCallbacks,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { PrivateHostPeer, type PrivatePort } from "../../host/native-peer.js";
import {
  record,
  toolRequest,
  type ExternalToolNotice,
} from "../../shared/external-runtime-port.js";
import type { PetReportToMimiEvent } from "@cjhyy/code-shell-pet";
import { dlog } from "../desktop-logger.js";
import {
  mainBrowserHandoffResults,
  type ExternalRuntimeResultSource,
} from "./external-runtime-browser-results.js";

/** Created by Main after admitting a session. The port can never change this owner or project. */
export interface ExternalRuntimePortBinding {
  sessionId: string;
  cwd: string;
  mainRoot: string;
  ownerWebContentsId?: number;
  /** Main's proof for one locally described runtime and window on this private port. */
  localRuntimeId?: string;
  /** The launching window must survive admission. After registration the
   * Session owns the port and project authority still applies to every call. */
  assertStartingWindow?(): void;
  assertCurrent(): void;
  browserAvailable?(): boolean;
  executeTool: ExternalMainToolDispatch;
  /** Captures Main's admitted start options. No permission or session selector arrives from the Host. */
  nativePolicy?: {
    offer(): NativeRuntimeOffer | undefined | Promise<NativeRuntimeOffer | undefined>;
    presentCodex: ExternalNativeRuntimePolicy["presentCodex"];
    presentClaude: ExternalNativeRuntimePolicy["presentClaude"];
  };
  services: Pick<
    ExternalRuntimeServiceDeps,
    | "readMainAuthority"
    | "registerSession"
    | "releaseSession"
    | "requestApproval"
    | "cancelApprovals"
    | "mimiTools"
    | "userTurnStarted"
    | "assertRunAdmissible"
  >;
}

export function serveExternalRuntimeAuthority(
  port: PrivatePort,
  binding: ExternalRuntimePortBinding,
  onClose?: () => void,
  results: ExternalRuntimeResultSource = mainBrowserHandoffResults,
) {
  const { services, sessionId } = binding;
  const callbacks = new ExternalRuntimeMainCallbacks();
  const lifetime = new AbortController();
  let claimed = false;
  let retired = false;
  const workers = new Map<string, AbortController>();
  const activeTools = new Set<number>();
  let turn: { id: string; controller: AbortController } | undefined;
  let stopResults: (() => void) | undefined;
  let forwarding = false;
  /** Serially hand this session's Main-held results to the Host while the claim lasts. */
  async function forwardResults() {
    // The running pass takes whatever arrives meanwhile: it stops only when nothing is left.
    if (forwarding) return;
    forwarding = true;
    try {
      for (;;) {
        if (!claimed || retired) return;
        try {
          binding.assertCurrent();
        } catch {
          dlog("external-runtime", "background_result.held", { sessionId, reason: "authority" });
          return;
        }
        const taken = results.take(sessionId);
        if (!taken) return;
        try {
          await peer.call<number>("background/result", taken.results, lifetime.signal);
          taken.acknowledge();
          dlog("external-runtime", "background_result.forwarded", {
            sessionId,
            count: taken.results.length,
          });
        } catch {
          // Returned to Main's mailbox; the next registration or arrival retries.
          taken.restore();
          dlog("external-runtime", "background_result.held", {
            sessionId,
            reason: retired ? "retired" : "host_refused",
          });
          return;
        }
      }
    } finally {
      forwarding = false;
    }
  }
  function release() {
    retired = true;
    stopResults?.();
    stopResults = undefined;
    lifetime.abort();
    for (const worker of workers.values()) worker.abort();
    workers.clear();
    turn?.controller.abort();
    turn = undefined;
    if (!claimed) return;
    claimed = false;
    try {
      services.cancelApprovals?.(sessionId);
    } finally {
      services.releaseSession(sessionId);
    }
  }
  function assertLive(signal: AbortSignal) {
    if (retired) throw Error("External runtime port retired");
    signal.throwIfAborted();
    if (!claimed) binding.assertStartingWindow?.();
    binding.assertCurrent();
  }
  function finishTurn(id: string) {
    if (turn?.id !== id) return;
    turn.controller.abort();
    turn = undefined;
  }
  function beginTurn() {
    assertLive(lifetime.signal);
    if (!claimed) throw Error("External runtime session is not registered");
    if (turn) finishTurn(turn.id);
    const id = crypto.randomUUID();
    turn = { id, controller: new AbortController() };
    return { id, finish: () => finishTurn(id) };
  }
  const peer: PrivateHostPeer = new PrivateHostPeer(
    port,
    async (method, envelope, requestSignal) => {
      let input = envelope;
      let signal = AbortSignal.any([requestSignal, lifetime.signal]);
      if (method === "session/release") {
        release();
        return;
      }
      if (method === "worker/end" && typeof input === "string") {
        workers.get(input)?.abort();
        workers.delete(input);
        return;
      }
      if (method === "turn/end" && typeof input === "string") {
        finishTurn(input);
        return;
      }
      assertLive(signal);
      if (method === "authority/read") return services.readMainAuthority(binding.mainRoot);
      if (method === "session/localRuntimeOwner" && input === null) {
        if (!binding.localRuntimeId || binding.ownerWebContentsId === undefined) return;
        return { runtimeId: binding.localRuntimeId, owner: binding.ownerWebContentsId };
      }
      if (method === "session/capabilities" && input === null) {
        const mimi = services.mimiTools?.();
        return {
          notify: !!mimi?.upsertRule,
          report: !!mimi?.report,
          readNotice: !!mimi?.readNotice,
          browser: binding.browserAvailable?.() === true,
        };
      }
      if (method === "native/offer" && input === null) {
        const result = await binding.nativePolicy?.offer();
        assertLive(signal);
        return result;
      }
      if (method === "start/authorize" && typeof input === "string") {
        await callbacks.authorizeStart(input);
        assertLive(signal);
        return;
      }
      if (method === "session/register") {
        if (!claimed) {
          services.registerSession(sessionId, binding.cwd, binding.ownerWebContentsId);
          claimed = true;
          stopResults = results.watch(sessionId, () => void forwardResults());
          // After this reply: results that ended while no port was registered.
          setTimeout(() => void forwardResults(), 0);
        }
        return;
      }
      if (!claimed) throw Error("External runtime session is not registered");
      if (method === "user/started" && input === null) return services.userTurnStarted?.(sessionId);
      if (method === "run/admit" && input === null)
        return services.assertRunAdmissible?.(sessionId);
      if (method === "turn/begin" && input === null) {
        if (turn) throw Error("External runtime turn is already active");
        return beginTurn().id;
      }
      if (method === "input/authorize" && typeof input === "string") {
        await callbacks.authorizeInput(input);
        assertLive(signal);
        return;
      }
      if (!record(envelope)) throw Error("External runtime turn expired");
      if (typeof envelope.worker === "string") {
        const worker = workers.get(envelope.worker);
        if (!worker || (method !== "native/codexCard" && method !== "approval/request"))
          throw Error("External runtime worker approval expired");
        signal = AbortSignal.any([signal, worker.signal]);
      } else {
        if (!turn || envelope.turn !== turn.id) throw Error("External runtime turn expired");
        signal = AbortSignal.any([signal, turn.controller.signal]);
        if (method === "worker/begin" && envelope.data === null) {
          if (workers.size >= 128) throw Error("Too many external runtime worker approvals");
          const id = crypto.randomUUID();
          workers.set(id, new AbortController());
          return id;
        }
      }
      input = envelope.data;
      if (
        (method === "native/codexCard" || method === "native/claudeCard") &&
        binding.nativePolicy &&
        record(input) &&
        typeof input.toolName === "string" &&
        input.toolName.length <= 512
      ) {
        const name = input.toolName;
        const card =
          method === "native/codexCard"
            ? await binding.nativePolicy.presentCodex(sessionId, {
                ...input,
                toolName: name,
                sessionId,
              })
            : record(input.input)
              ? await binding.nativePolicy.presentClaude(sessionId, {
                  toolName: name,
                  input: input.input,
                })
              : undefined;
        assertLive(signal);
        if (!card) throw Error("Invalid native approval presentation");
        return card;
      }
      // Stopping a turn. A background worker's prompts end with the worker or the
      // Session: `release` aborts each worker, which withdraws them.
      if (method === "approval/cancel")
        return services.cancelApprovals?.(sessionId, { keepDetached: true });
      if (method === "approval/request" && record(input) && typeof input.toolName === "string") {
        if (!services.requestApproval) {
          return {
            approved: false,
            reason: "Approval unavailable",
            ...(input.reportFailure === true && { failure: "unavailable" }),
          };
        }
        const { toolName, args, description, riskLevel } = input;
        const result = await services.requestApproval(
          sessionId,
          {
            toolName,
            ...(record(input.mcp) ? { mcp: input.mcp } : {}),
            args,
            description,
            riskLevel,
            ...(input.onceOnly === true ? { onceOnly: true } : {}),
            ...(input.reportFailure === true ? { reportFailure: true } : {}),
            ...(record(input.computerUse) ? { computerUse: input.computerUse } : {}),
            ...(typeof input.method === "string"
              ? { method: input.method, params: input.params }
              : {}),
          },
          {
            signal,
            ...(typeof envelope.worker === "string" ? { detached: true } : {}),
            ...(record(envelope.origin) &&
              typeof envelope.origin.runId === "string" &&
              typeof envelope.origin.generation === "number" &&
              typeof envelope.origin.token === "string" && {
                promptOrigin: {
                  runId: envelope.origin.runId,
                  generation: envelope.origin.generation,
                  token: envelope.origin.token,
                },
              }),
          },
        );
        assertLive(signal);
        return result;
      }
      if (
        method === "mimi/readNotice" &&
        record(input) &&
        typeof input.action === "string" &&
        record(input.args)
      ) {
        const read = services.mimiTools?.()?.readNotice;
        if (!read) throw Error("Mimi notice reader unavailable");
        const result = await read(sessionId, input.action, input.args);
        assertLive(signal);
        return result;
      }
      if (method === "mimi/rule" && record(input)) {
        const upsert = services.mimiTools?.()?.upsertRule;
        if (!upsert) throw Error("Mimi notice rules unavailable");
        const result = await upsert(sessionId, input);
        assertLive(signal);
        return result;
      }
      if (
        method === "mimi/report" &&
        record(input) &&
        typeof input.reportId === "string" &&
        typeof input.message === "string" &&
        typeof input.createdAt === "number"
      ) {
        const report = services.mimiTools?.()?.report;
        if (!report) throw Error("Mimi reports unavailable");
        const event: PetReportToMimiEvent = {
          reportId: input.reportId,
          message: input.message,
          createdAt: input.createdAt,
          sessionId,
        };
        if (
          Array.isArray(input.attachmentPaths) &&
          input.attachmentPaths.every((v): v is string => typeof v === "string")
        )
          event.attachmentPaths = input.attachmentPaths;
        if (record(input.deliveryRequest) && typeof input.deliveryRequest.channel === "string")
          event.deliveryRequest = { channel: input.deliveryRequest.channel };
        report(event);
        return;
      }
      if (method !== "tool/execute" || !toolRequest(input))
        throw Error("Invalid external runtime authority request");
      const { id, request } = input;
      if (activeTools.has(id)) throw Error("External tool call already running");
      activeTools.add(id);
      let open = true;
      let nextQuestion = 0;
      function notice(data: ExternalToolNotice) {
        if (open && !signal.aborted && !retired) peer.notify("tool/notice", data);
      }
      try {
        const result = await binding.executeTool(request, {
          signal,
          // The owning Host call binds the prompt to the provider turn. Main
          // supplies only presentation fields and can cancel this request.
          askUser: (question, options) =>
            peer.call<string>(
              "tool/question",
              {
                id,
                question,
                header: options?.header,
                options: options?.options,
                multiSelect: options?.multiSelect,
                optionsOnly: options?.optionsOnly,
              },
              options?.signal ?? signal,
            ),
          beforeUserDecision: (questionSignal) =>
            peer.call<void>("output/drain", null, questionSignal ?? signal),
          streamCallback: (event) => notice({ id, kind: "progress", event }),
          beginUserDecisionWait() {
            const question = ++nextQuestion;
            notice({ id, kind: "question", question, waiting: true });
            return {
              signal,
              finish: () => notice({ id, kind: "question", question, waiting: false }),
            };
          },
        });
        assertLive(signal);
        return result;
      } finally {
        open = false;
        activeTools.delete(id);
      }
    },
    () => {
      try {
        release();
      } finally {
        onClose?.();
      }
    },
    (method, input) => {
      if (method === "input/accepted" && claimed && !retired) {
        binding.assertCurrent();
        callbacks.observeInputAccepted(input);
      }
    },
  );
  return {
    callbacks,
    retired: lifetime.signal,
    waitUntilBound: (signal?: AbortSignal) => peer.call<void>("authority/bound", null, signal),
    beginTurn,
    close: () => peer.close(),
  };
}

/** Tracks Main's existing reservations through a Host restart. Close the old authority before replacement. */
export class NativeExternalRuntimePorts {
  private readonly sessions = new Map<
    string,
    Set<ReturnType<typeof serveExternalRuntimeAuthority>>
  >();
  private readonly claims = new Map<string, symbol>();
  private readonly ports = new Set<ReturnType<typeof serveExternalRuntimeAuthority>>();
  constructor(private readonly results?: ExternalRuntimeResultSource) {}

  open(binding: ExternalRuntimePortBinding, port: PrivatePort, candidate = false) {
    const { sessionId, services } = binding;
    const session =
      this.sessions.get(sessionId) ?? new Set<ReturnType<typeof serveExternalRuntimeAuthority>>();
    if ((!candidate && session.size) || this.ports.size >= 128) {
      port.close();
      throw Error("External runtime Main authority port unavailable");
    }
    // A replacement may preflight while the current provider still owns this Session.
    // Only one port can hold its actual browser/window registration.
    const identity = Symbol();
    const server = serveExternalRuntimeAuthority(
      port,
      {
        ...binding,
        services: {
          ...services,
          registerSession: (...args) => {
            if (this.claims.has(sessionId))
              throw Error("External runtime Session is already registered");
            services.registerSession(...args);
            this.claims.set(sessionId, identity);
          },
          releaseSession: (id) => {
            if (this.claims.get(sessionId) !== identity) return;
            this.claims.delete(sessionId);
            services.releaseSession(id);
          },
        },
      },
      () => {
        this.ports.delete(server);
        session.delete(server);
        if (!session.size) this.sessions.delete(sessionId);
      },
      this.results,
    );
    session.add(server);
    this.sessions.set(sessionId, session);
    this.ports.add(server);
    return server;
  }
  disconnect() {
    for (const server of this.ports) server.close();
  }
}
