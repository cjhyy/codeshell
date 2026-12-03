import type {
  ExternalNativeRuntimePolicy,
  NativeRuntimeOffer,
} from "../../shared/external-runtime-native-policy.js";
import { PrivateHostPeer, type PrivatePort } from "../../host/native-peer.js";
import {
  record,
  toolRequest,
  type ExternalToolNotice,
} from "../../shared/external-runtime-port.js";
import type { ExternalRuntimeServiceDeps } from "../external-runtime-service-deps.js";
import type { ExternalMainToolDispatch } from "../external-runtime-interactive-tools.js";
import { ExternalRuntimeMainCallbacks } from "../external-runtime-main-callbacks.js";
import type { PetReportToMimiEvent } from "@cjhyy/code-shell-pet";

/** Created by Main after admitting a session. The port can never change this owner or project. */
export interface ExternalRuntimePortBinding {
  sessionId: string;
  cwd: string;
  mainRoot: string;
  ownerWebContentsId?: number;
  assertCurrent(): void;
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
  >;
}

export function serveExternalRuntimeAuthority(
  port: PrivatePort,
  binding: ExternalRuntimePortBinding,
  onClose?: () => void,
) {
  const { services, sessionId } = binding;
  const callbacks = new ExternalRuntimeMainCallbacks();
  const lifetime = new AbortController();
  let claimed = false;
  let retired = false;
  const activeTools = new Set<number>();
  let turn: { id: string; controller: AbortController } | undefined;
  function release() {
    retired = true;
    lifetime.abort();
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
    binding.assertCurrent();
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
      assertLive(signal);
      if (method === "authority/read") return services.readMainAuthority(binding.mainRoot);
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
        }
        return;
      }
      if (!claimed) throw Error("External runtime session is not registered");
      if (method === "input/authorize" && typeof input === "string") {
        await callbacks.authorizeInput(input);
        assertLive(signal);
        return;
      }
      if (!record(envelope) || !turn || envelope.turn !== turn.id) {
        throw Error("External runtime turn expired");
      }
      signal = AbortSignal.any([signal, turn.controller.signal]);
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
      if (method === "approval/cancel") return services.cancelApprovals?.(sessionId);
      if (method === "approval/request" && record(input) && typeof input.toolName === "string") {
        if (!services.requestApproval) return { approved: false, reason: "Approval unavailable" };
        const { toolName, args, description, riskLevel } = input;
        const result = await services.requestApproval(
          sessionId,
          {
            toolName,
            args,
            description,
            riskLevel,
            ...(input.onceOnly === true ? { onceOnly: true } : {}),
            ...(record(input.computerUse) ? { computerUse: input.computerUse } : {}),
            ...(typeof input.method === "string"
              ? { method: input.method, params: input.params }
              : {}),
          },
          { signal },
        );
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
      if (method === "input/accepted" && claimed && !retired && typeof input === "string") {
        binding.assertCurrent();
        callbacks.inputAccepted(input);
      }
    },
  );
  return {
    callbacks,
    beginTurn() {
      assertLive(lifetime.signal);
      if (!claimed) throw Error("External runtime session is not registered");
      turn?.controller.abort();
      const current = { id: crypto.randomUUID(), controller: new AbortController() };
      turn = current;
      return {
        id: current.id,
        finish() {
          current.controller.abort();
          if (turn === current) turn = undefined;
        },
      };
    },
    close: () => peer.close(),
  };
}

/** Tracks Main's existing reservations through a Host restart. Close the old authority before replacement. */
export class NativeExternalRuntimePorts {
  private readonly sessions = new Map<string, ReturnType<typeof serveExternalRuntimeAuthority>>();
  open(binding: ExternalRuntimePortBinding, port: PrivatePort) {
    if (this.sessions.has(binding.sessionId) || this.sessions.size >= 128) {
      port.close();
      throw Error("External runtime Main authority port unavailable");
    }
    const server = serveExternalRuntimeAuthority(port, binding, () =>
      this.sessions.delete(binding.sessionId),
    );
    this.sessions.set(binding.sessionId, server);
    return server;
  }
  disconnect() {
    for (const server of this.sessions.values()) server.close();
  }
}
