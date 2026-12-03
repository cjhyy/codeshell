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
  constructor(
    port: PrivatePort,
    private readonly drain: () => Promise<void>,
    onClose?: () => void,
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
      onClose,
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
  readAuthority() {
    return this.peer.call<ExternalRuntimeMainAuthority>("authority/read", null);
  }
  authorizeStart(token: string) {
    return this.peer.call<void>("start/authorize", token);
  }
  authorizeInput(token: string) {
    return this.peer.call<void>("input/authorize", token);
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
    return {
      requestApproval: async (request: ExternalApprovalRequest, signal?: AbortSignal) => {
        await this.drain();
        signal?.throwIfAborted();
        return this.peer.call<ExternalApprovalResult>(
          "approval/request",
          { turn, data: request },
          signal,
        );
      },
      cancelApprovals: () => this.peer.call<void>("approval/cancel", { turn }),
      upsertRule: (args: Record<string, unknown>) =>
        this.peer.call<unknown>("mimi/rule", { turn, data: args }),
      report: (event: Omit<PetReportToMimiEvent, "sessionId">) =>
        this.peer.call<void>("mimi/report", { turn, data: event }),
      executeTool: (request: Parameters<ExternalMainToolDispatch>[0], call: Call) =>
        this.executeTool(turn, request, call),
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
  constructor(private readonly drain: () => Promise<void>) {}
  bind(id: string, port: PrivatePort) {
    if (this.ports.has(id) || this.ports.size >= 128) {
      port.close();
      return;
    }
    this.ports.set(
      id,
      new HostedExternalRuntimePort(port, this.drain, () => this.ports.delete(id)),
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
