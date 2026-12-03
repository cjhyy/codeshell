import type {
  NativeRuntimeApprovalCard,
  NativeRuntimeOffer,
} from "../../shared/external-runtime-native-policy.js";
import { isAbsolute } from "node:path";
import type { OutputHistoryFence } from "../../shared/output-history-fence.js";
import type { ExternalProjectTrust } from "./external-project-trust.js";
import { PrivateHostPeer, type PrivatePort } from "../native-peer.js";
import type { ExternalRuntimeMainAuthority } from "../../main/external-runtime-authority.js";
import type { ExternalMainToolDispatch } from "../../main/external-runtime-interactive-tools.js";
import type { ExternalRuntimeMainCallbackPort } from "../../main/external-runtime-main-callbacks.js";
import type { PetReportToMimiEvent } from "@cjhyy/code-shell-pet";
import {
  record,
  type ExternalApprovalRequest,
  type ExternalApprovalResult,
  type ExternalToolNotice,
} from "../../shared/external-runtime-port.js";

type Call = Parameters<ExternalMainToolDispatch>[1];
type Wait = ReturnType<NonNullable<Call["beginUserDecisionWait"]>>;

/** One private Main authority. Its channel, not its caller's data, identifies the session. */
export class HostedExternalRuntimePort implements ExternalRuntimeMainCallbackPort {
  private readonly peer: PrivateHostPeer;
  private readonly tools = new Map<number, { call: Call; waits: Map<number, Wait> }>();
  private next = 0;
  private authorityTrust?: ReturnType<ReturnType<ExternalProjectTrust["watch"]>["capture"]>;
  constructor(
    port: PrivatePort,
    private readonly drain: () => Promise<void>,
    private readonly captureWrite: () => () => void,
    private readonly trust: ReturnType<ExternalProjectTrust["watch"]>,
    onClose: () => void,
  ) {
    this.peer = new PrivateHostPeer(
      port,
      (method, _input, signal) => {
        if (method === "output/drain") {
          signal.throwIfAborted();
          return this.drain();
        }
        throw Error("Unknown Host external runtime callback");
      },
      () => {
        trust.release();
        onClose();
      },
      (method, input) => {
        if (method !== "tool/notice" || !record(input) || !Number.isSafeInteger(input.id)) return;
        const notice = input as unknown as ExternalToolNotice;
        const owner = this.tools.get(notice.id);
        if (!owner || owner.call.signal?.aborted) return;
        if (notice.kind === "progress") owner.call.streamCallback?.(notice.event);
        else if (notice.kind === "question") {
          if (notice.waiting && !owner.waits.has(notice.question)) {
            const wait = owner.call.beginUserDecisionWait?.();
            if (wait) owner.waits.set(notice.question, wait);
          } else if (!notice.waiting) {
            owner.waits.get(notice.question)?.finish();
            owner.waits.delete(notice.question);
          }
        }
      },
    );
  }
  async nativeOffer() {
    const checkWrite = this.captureWrite();
    const trust = this.authorityTrust ?? this.trust.capture();
    const result = await this.peer.call<NativeRuntimeOffer | undefined>(
      "native/offer",
      null,
      trust.signal,
    );
    checkWrite();
    trust.assertCurrent();
    return result;
  }
  async readAuthority() {
    const checkWrite = this.captureWrite();
    const trust = this.trust.capture();
    const authority = await this.peer.call<ExternalRuntimeMainAuthority>("authority/read", null);
    const projectTrusted = authority.projectTrusted && (await trust.trusted());
    checkWrite();
    trust.assertCurrent();
    this.authorityTrust = trust;
    return { ...authority, projectTrusted };
  }
  private async authorize(method: "start/authorize" | "input/authorize", token: string) {
    const checkWrite = this.captureWrite();
    const trust = this.authorityTrust ?? this.trust.capture();
    trust.assertCurrent();
    await this.peer.call<void>(method, token, trust.signal);
    trust.assertCurrent();
    checkWrite();
  }
  authorizeStart(token: string) {
    return this.authorize("start/authorize", token);
  }
  authorizeInput(token: string) {
    return this.authorize("input/authorize", token);
  }
  inputAccepted(token: string) {
    this.peer.notify("input/accepted", token);
  }
  register() {
    return this.peer.call<void>("session/register", null);
  }
  release() {
    return this.peer.call<void>("session/release", null);
  }
  forTurn(turn: string) {
    const trust = this.authorityTrust ?? this.trust.capture();
    const signalForTurn = (signal?: AbortSignal) =>
      signal ? AbortSignal.any([trust.signal, signal]) : trust.signal;
    return {
      presentCodex: (card: NativeRuntimeApprovalCard) =>
        this.peer.call<NativeRuntimeApprovalCard>(
          "native/codexCard",
          { turn, data: card },
          trust.signal,
        ),
      presentClaude: (prompt: { toolName: string; input: Record<string, unknown> }) =>
        this.peer.call<NativeRuntimeApprovalCard>(
          "native/claudeCard",
          { turn, data: prompt },
          trust.signal,
        ),
      requestApproval: async (request: ExternalApprovalRequest, signal?: AbortSignal) => {
        await this.drain();
        const active = signalForTurn(signal);
        active.throwIfAborted();
        return this.peer.call<ExternalApprovalResult>(
          "approval/request",
          { turn, data: request },
          active,
        );
      },
      cancelApprovals: () => this.peer.call<void>("approval/cancel", { turn }),
      upsertRule: (args: Record<string, unknown>) =>
        this.peer.call<unknown>("mimi/rule", { turn, data: args }, trust.signal),
      report: (event: Omit<PetReportToMimiEvent, "sessionId">) =>
        this.peer.call<void>("mimi/report", { turn, data: event }, trust.signal),
      executeTool: (request: Parameters<ExternalMainToolDispatch>[0], call: Call) =>
        this.executeTool(turn, request, { ...call, signal: signalForTurn(call.signal) }),
    };
  }
  private async executeTool(
    turn: string,
    request: Parameters<ExternalMainToolDispatch>[0],
    call: Call,
  ) {
    const id = ++this.next;
    const waits = new Map<number, Wait>();
    this.tools.set(id, { call, waits });
    try {
      const result = await this.peer.call<Awaited<ReturnType<ExternalMainToolDispatch>>>(
        "tool/execute",
        { turn, data: { id, request } },
        call.signal,
      );
      call.signal?.throwIfAborted();
      return result;
    } finally {
      this.tools.delete(id);
      for (const wait of waits.values()) wait.finish();
    }
  }
  close() {
    this.peer.close();
  }
}

export class HostedExternalRuntimePorts {
  private readonly ports = new Map<string, HostedExternalRuntimePort>();
  constructor(
    private readonly drain: () => Promise<void>,
    private readonly fence: OutputHistoryFence,
    private readonly trust: ExternalProjectTrust,
  ) {}
  bind(id: string, sessionId: string, mainRoot: string, port: PrivatePort) {
    if (!isAbsolute(mainRoot) || this.ports.has(id) || this.ports.size >= 128) {
      port.close();
      return;
    }
    this.ports.set(
      id,
      new HostedExternalRuntimePort(
        port,
        this.drain,
        () => this.fence.capture(sessionId),
        this.trust.watch(mainRoot),
        () => this.ports.delete(id),
      ),
    );
  }
  get(id: string) {
    const port = this.ports.get(id);
    if (!port) throw Error("External runtime authority disconnected");
    return port;
  }
  close() {
    for (const port of this.ports.values()) port.close();
  }
}
