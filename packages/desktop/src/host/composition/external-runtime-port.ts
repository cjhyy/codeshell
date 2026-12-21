import type { ExternalRuntimeReceipt } from "../../main/external-runtime-receipt.js";
import type {
  NativeRuntimeApprovalCard,
  NativeRuntimeOffer,
} from "../../shared/external-runtime-native-policy.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ToolContext } from "@cjhyy/code-shell-core/extension";
import { isAbsolute } from "node:path";
import type { OutputHistoryFence } from "../../shared/output-history-fence.js";
import type { ExternalProjectTrust } from "./external-project-trust.js";
import { PrivateHostPeer, type PrivatePort } from "../native-peer.js";
import type { ExternalRuntimeMainAuthority } from "../../main/external-runtime-authority.js";
import type { ExternalMainToolDispatch } from "../../main/external-runtime-interactive-tools.js";
import type { ExternalRuntimeMainCallbackPort } from "../../main/external-runtime-main-callbacks.js";
import type { PetReportToMimiEvent } from "@cjhyy/code-shell-pet";
import { notificationQueue } from "@cjhyy/code-shell-core/internal";
import {
  forwardedResults,
  record,
  type ExternalApprovalRequest,
  type ExternalApprovalResult,
  type ExternalToolNotice,
  type ForwardedBrowserResult,
} from "../../shared/external-runtime-port.js";

/** Takes results Main forwarded for this port's own Session; returns how many were new. */
type AcceptResults = (sessionId: string, results: ForwardedBrowserResult[]) => number;

type Call = Parameters<ExternalMainToolDispatch>[1];
type Wait = ReturnType<NonNullable<Call["beginUserDecisionWait"]>>;

/** One private Main authority. Its channel, not its caller's data, identifies the session. */
export class HostedExternalRuntimePort implements ExternalRuntimeMainCallbackPort {
  private readonly workerApproval = new AsyncLocalStorage<string>();
  private readonly peer: PrivateHostPeer;
  private readonly tools = new Map<
    number,
    { turn: string; call: Call; waits: Map<number, Wait> }
  >();
  private next = 0;
  private currentTurnId?: string;
  private snapshot?: ExternalRuntimeMainAuthority;
  private registered = false;
  private authorityTrust?: ReturnType<ReturnType<ExternalProjectTrust["watch"]>["capture"]>;
  constructor(
    port: PrivatePort,
    private readonly drain: () => Promise<void>,
    private readonly captureWrite: () => () => void,
    private readonly trust: ReturnType<ExternalProjectTrust["watch"]>,
    onClose: () => void,
    private readonly sessionId = "",
    private readonly acceptResults?: AcceptResults,
  ) {
    this.peer = new PrivateHostPeer(
      port,
      (method, _input, signal) => {
        if (method === "authority/bound" && _input === null) {
          signal.throwIfAborted();
          return;
        }
        if (method === "output/drain") {
          signal.throwIfAborted();
          return this.drain();
        }
        if (
          method === "tool/question" &&
          record(_input) &&
          typeof _input.id === "number" &&
          typeof _input.question === "string"
        ) {
          const owner = this.tools.get(_input.id);
          if (!owner?.call.askUser || !this.currentTurnId || owner.turn !== this.currentTurnId)
            throw Error("External tool question expired");
          const active = owner.call.signal ? AbortSignal.any([signal, owner.call.signal]) : signal;
          active.throwIfAborted();
          const { header, options, multiSelect, optionsOnly } = _input;
          return owner.call.askUser(_input.question, {
            signal: active,
            ...(typeof header === "string" && { header }),
            ...(Array.isArray(options) && { options }),
            ...(typeof multiSelect === "boolean" && { multiSelect }),
            ...(typeof optionsOnly === "boolean" && { optionsOnly }),
          });
        }
        if (method === "background/result" && forwardedResults(_input) && this.acceptResults) {
          signal.throwIfAborted();
          // Only a registered, still-trusted Session takes results; Main keeps them otherwise.
          if (!this.registered) throw Error("External runtime session is not registered");
          this.authority();
          return this.acceptResults(this.sessionId, _input);
        }
        throw Error("Unknown Host external runtime callback");
      },
      () => {
        this.registered = false;
        this.snapshot = undefined;
        this.currentTurnId = undefined;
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
    this.snapshot = { ...authority, projectTrusted };
    return this.snapshot;
  }
  authority() {
    if (!this.snapshot || !this.authorityTrust)
      throw Error("External runtime authority unavailable");
    this.authorityTrust.assertCurrent();
    return this.snapshot;
  }
  localRuntimeOwner() {
    const trust = this.authorityTrust ?? this.trust.capture();
    return this.peer.call<{ runtimeId: string; owner: number } | undefined>(
      "session/localRuntimeOwner",
      null,
      trust.signal,
    );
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
  inputAccepted(token: string, receipt?: ExternalRuntimeReceipt) {
    this.peer.notify("input/accepted", receipt ? { token, receipt } : token);
  }
  capabilities() {
    return this.peer.call<{
      notify: boolean;
      report: boolean;
      readNotice?: boolean;
      browser: boolean;
    }>("session/capabilities", null);
  }
  userStarted() {
    return this.peer.call<void>("user/started", null);
  }
  /** Main rejects a new run while the native worker still owns this Session. */
  admitRun() {
    return this.peer.call<void>("run/admit", null);
  }
  async register() {
    await this.peer.call<void>("session/register", null);
    this.registered = true;
  }
  release() {
    this.registered = false;
    return this.peer.call<void>("session/release", null);
  }
  /** A single physical provider round, including nested Goal continuations. */
  async openTurn(signal: AbortSignal): Promise<() => Promise<void>> {
    const checkWrite = this.captureWrite();
    const trust = this.authorityTrust ?? this.trust.capture();
    const active = AbortSignal.any([signal, trust.signal]);
    const id = await this.peer.call<string>("turn/begin", null, active);
    let ending: Promise<void> | undefined;
    const finish = () => {
      active.removeEventListener("abort", abort);
      if (this.currentTurnId === id) this.currentTurnId = undefined;
      return (ending ??= this.peer.call<void>("turn/end", id).catch(() => {
        // A lost acknowledgement retires the whole authority and all outstanding prompts.
        this.peer.close();
      }));
    };
    const abort = () => {
      void finish().catch(() => {});
    };
    try {
      active.throwIfAborted();
      checkWrite();
      this.currentTurnId = id;
      active.addEventListener("abort", abort, { once: true });
      return finish;
    } catch (error) {
      await finish();
      throw error;
    }
  }
  async openDelegatedApprovalScope(
    request: NonNullable<ToolContext["requestDelegatedToolApproval"]>,
  ) {
    const turn = this.currentTurnId;
    if (!turn) throw Error("No admitted provider turn for this worker");
    const trust = this.authorityTrust ?? this.trust.capture();
    const id = await this.peer.call<string>("worker/begin", { turn, data: null }, trust.signal);
    let open = true;
    const close = () => {
      if (!open) return;
      open = false;
      void this.peer.call("worker/end", id).catch(() => this.peer.close());
    };
    if (turn !== this.currentTurnId || trust.signal.aborted) {
      close();
      throw Error("Provider turn ended while admitting its worker");
    }
    return {
      close,
      request: (input: Parameters<typeof request>[0]) => {
        if (!open) throw Error("External runtime worker approval expired");
        return this.workerApproval.run(id, () => request(input));
      },
    };
  }
  approval() {
    const worker = this.workerApproval.getStore();
    if (!worker) return this.currentTurn();
    const trust = this.authorityTrust ?? this.trust.capture();
    return {
      presentCodex: (card: NativeRuntimeApprovalCard) =>
        this.peer.call<NativeRuntimeApprovalCard>(
          "native/codexCard",
          { worker, data: card },
          trust.signal,
        ),
      requestApproval: async (
        request: ExternalApprovalRequest,
        signal?: AbortSignal,
        origin?: import("../../main/external-runtime-approval-turn.js").ExternalPromptOrigin,
      ) => {
        await this.drain();
        return this.peer.call<ExternalApprovalResult>(
          "approval/request",
          { worker, data: request, origin },
          signal ? AbortSignal.any([trust.signal, signal]) : trust.signal,
        );
      },
    };
  }
  currentTurn() {
    if (!this.currentTurnId) throw Error("External runtime has no admitted provider turn");
    return this.forTurn(this.currentTurnId);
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
      requestApproval: async (
        request: ExternalApprovalRequest,
        signal?: AbortSignal,
        origin?: import("../../main/external-runtime-approval-turn.js").ExternalPromptOrigin,
      ) => {
        await this.drain();
        const active = signalForTurn(signal);
        active.throwIfAborted();
        return this.peer.call<ExternalApprovalResult>(
          "approval/request",
          { turn, data: request, origin },
          active,
        );
      },
      cancelApprovals: () => this.peer.call<void>("approval/cancel", { turn }),
      readNotice: (action: string, args: Record<string, unknown>) =>
        this.peer.call<unknown>("mimi/readNotice", { turn, data: { action, args } }, trust.signal),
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
    this.tools.set(id, { turn, call, waits });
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

const MAX_ACCEPTED_RESULT_IDS = 256;

export class HostedExternalRuntimePorts {
  private readonly ports = new Map<
    string,
    { sessionId: string; mainRoot: string; admitted: boolean; port: HostedExternalRuntimePort }
  >();
  /** Main ids already enqueued here: a reply lost with its port must not deliver twice. */
  private readonly accepted = new Set<string>();
  constructor(
    private readonly drain: () => Promise<void>,
    private readonly fence: OutputHistoryFence,
    private readonly trust: ExternalProjectTrust,
    private readonly mailbox: Pick<typeof notificationQueue, "enqueue"> = notificationQueue,
  ) {}
  private acceptResults(sessionId: string, results: ForwardedBrowserResult[]) {
    let count = 0;
    for (const { id, agentId, status, finalText, enqueuedAt } of results) {
      if (this.accepted.has(id)) continue;
      const item = { agentId, name: "browser handoff", description: finalText, status, finalText };
      if (!this.mailbox.enqueue({ ...item, enqueuedAt }, sessionId))
        throw Error("External runtime result was refused");
      this.accepted.add(id);
      if (this.accepted.size > MAX_ACCEPTED_RESULT_IDS)
        this.accepted.delete(this.accepted.values().next().value as string);
      count++;
    }
    return count;
  }
  bind(id: string, sessionId: string, mainRoot: string, port: PrivatePort) {
    if (!isAbsolute(mainRoot) || this.ports.has(id) || this.ports.size >= 128) {
      port.close();
      return;
    }
    const authority = new HostedExternalRuntimePort(
      port,
      this.drain,
      () => this.fence.capture(sessionId),
      this.trust.watch(mainRoot),
      () => this.ports.delete(id),
      sessionId,
      (session, results) => this.acceptResults(session, results),
    );
    this.ports.set(id, { sessionId, mainRoot, admitted: false, port: authority });
  }
  get(id: string) {
    const port = this.ports.get(id);
    if (!port) throw Error("External runtime authority disconnected");
    return port.port;
  }
  takeForStart(id: string, sessionId: string, mainRoot: string) {
    const scope = this.ports.get(id);
    if (!scope || scope.sessionId !== sessionId || scope.mainRoot !== mainRoot)
      throw Error("External runtime authority does not match the start");
    if (scope.admitted) throw Error("External runtime start admission already consumed");
    scope.admitted = true;
    return scope.port;
  }
  close() {
    for (const { port } of this.ports.values()) port.close();
  }
}
