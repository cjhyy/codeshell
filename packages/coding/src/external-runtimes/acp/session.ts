import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type { StreamEvent } from "@cjhyy/code-shell-core/extension";
import type { RuntimeConnection } from "../adapters/types.js";
import type { McpBridgeHandle } from "../shared/mcp-bridge.js";
import {
  isImageAttachment,
  textWithAttachmentReferences,
  type ExternalRuntimeTurnInput,
} from "../turn-input.js";
import {
  cancelledPermission,
  cleanDisplayText,
  requestAcpPermission,
  type AcpApprovalBackend,
} from "./permissions.js";
import {
  AcpJsonRpcClient,
  AcpRpcError,
  acpRecord,
  type AcpStdioTransport,
  type PeerRequest,
} from "./stdio.js";
import { requireAcpRuntimeSessionId } from "./session-id.js";
import {
  askStructuredQuestion,
  cancelElicitation,
  parseAcpQuestion,
  type StructuredQuestionHandler,
} from "./structured-questions.js";

export interface AcpSessionOptions {
  cwd: string;
  businessSessionId: string;
  /** Trusted display label from the launch configuration. */
  agentName: string;
  resumeRuntimeSessionId?: string;
  /** Host decision for the Agent's advisory native permission request. */
  approvalBackend?: AcpApprovalBackend;
  /** Supplied only by a Host that has explicitly granted interactive forms. */
  questionBackend?: {
    isAuthorized(): boolean;
    ask: StructuredQuestionHandler;
    requireRecordedOutput?: true;
  };
  /** The session factory retains ownership of this scoped, reviewed bridge. */
  hostBridge?: {
    bridge: Pick<McpBridgeHandle, "url" | "token">;
    exposedToolNames: readonly string[];
    isAuthorized?: () => boolean;
  };
  own?: (connection: RuntimeConnection) => void;
  disconnected?: () => void;
  signal?: AbortSignal;
  startupTimeoutMs?: number;
  promptTimeoutMs?: number;
  cancelTimeoutMs?: number;
  closeTimeoutMs?: number;
}

export interface AcpSessionCapabilities {
  readonly protocolVersion: 1;
  readonly continuation: "resume" | "load" | "unsupported";
  readonly sessionClose: boolean;
  readonly reviewedTools: "offered" | "unsupported";
  /** Current Host offer. The Agent still has to send a supported request. */
  readonly structuredQuestions: "host-tool" | "elicitation" | "unsupported";
}

export interface AcpConnection extends RuntimeConnection {
  readonly acpCapabilities: AcpSessionCapabilities | undefined;
}

type Terminal = Extract<StreamEvent, { type: "turn_complete" }>;
type TerminalResult = Omit<Terminal, "type">;
interface ActiveTurn {
  done: Promise<void>;
  resolve: () => void;
  sink?: (event: StreamEvent) => unknown;
  approvals: AbortController;
  pendingPermissions: number;
  questionPending?: boolean;
  toolTitles: Map<string, string>;
  cancelTimer?: ReturnType<typeof setTimeout>;
}

const NO_RUNTIME_CAPABILITIES = Object.freeze({
  steer: false,
  releaseIdle: false,
  toolResultImages: false,
});
const NO_HOST_TOOLS: readonly string[] = Object.freeze([]);

function terminalFor(stopReason: unknown): TerminalResult | undefined {
  switch (stopReason) {
    case "end_turn":
      return { reason: "completed" };
    case "refusal":
      return {
        reason: "model_error",
        outcome: { modelStop: "refused", didWork: false, backgroundPending: false },
      };
    case "max_tokens":
    case "max_turn_requests":
      return {
        reason: "max_turns",
        completionKind: "limit_stop",
        outcome: { blockedOn: "limit", didWork: false, backgroundPending: false },
      };
    case "cancelled":
      return { reason: "aborted_streaming" };
    default:
      return undefined;
  }
}

function offeredBridge(hostBridge: NonNullable<AcpSessionOptions["hostBridge"]>) {
  const { url, token } = hostBridge.bridge;
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/mcp$/.test(url) || !token || /[\r\n]/.test(token)) {
    throw new Error("ACP requires the Host's authenticated loopback MCP bridge");
  }
  return {
    type: "http",
    name: "codeshell_tools",
    url,
    headers: [{ name: "Authorization", value: `Bearer ${token}` }],
  };
}

/** Connect a dedicated stdio peer after the Host has admitted the launch. */
export async function connectAcpSession(
  transport: AcpStdioTransport,
  options: AcpSessionOptions,
): Promise<AcpConnection> {
  const session = new AcpSession(transport, options);
  try {
    options.own?.(session);
    await session.start();
    return session;
  } catch (error) {
    await session.close();
    throw error;
  }
}

class AcpSession implements AcpConnection {
  readonly negotiatedCapabilities = NO_RUNTIME_CAPABILITIES;
  private sessionId?: string;
  private resumed = false;
  private capabilities?: Omit<AcpSessionCapabilities, "reviewedTools" | "structuredQuestions">;
  private offeredTools = NO_HOST_TOOLS;
  private offeredElicitation = false;
  private loadingSessionId?: string;
  private resumeMismatch = false;
  private turn?: ActiveTurn;
  private closing?: Promise<void>;
  private readonly rpc: AcpJsonRpcClient;

  constructor(
    transport: AcpStdioTransport,
    private readonly options: AcpSessionOptions,
  ) {
    this.rpc = new AcpJsonRpcClient(transport, {
      onNotification: (method, params) => this.onNotification(method, params),
      onRequest: (method, params, request) => this.onRequest(method, params, request),
      onClosed: (error) => this.onClosed(error),
    });
  }

  get runtimeSessionId() {
    return this.sessionId;
  }

  get continuation() {
    return this.resumed ? ("confirmed" as const) : undefined;
  }

  get offeredHostToolNames(): readonly string[] {
    return this.rpc.isClosed || this.closing || this.options.signal?.aborted
      ? NO_HOST_TOOLS
      : this.offeredTools;
  }

  get acpCapabilities(): AcpSessionCapabilities | undefined {
    if (!this.capabilities || this.rpc.isClosed || this.closing) return undefined;
    const tools = this.offeredHostToolNames;
    return {
      ...this.capabilities,
      reviewedTools: tools.length ? "offered" : "unsupported",
      structuredQuestions:
        this.offeredElicitation && this.options.questionBackend?.isAuthorized()
          ? "elicitation"
          : tools.includes("AskUserQuestion")
            ? "host-tool"
            : "unsupported",
    };
  }

  async start(): Promise<void> {
    const { cwd, resumeRuntimeSessionId, signal, startupTimeoutMs, hostBridge } = this.options;
    if (!isAbsolute(cwd)) throw new Error("ACP requires an absolute working directory");
    if (resumeRuntimeSessionId !== undefined) requireAcpRuntimeSessionId(resumeRuntimeSessionId);
    signal?.throwIfAborted();
    signal?.addEventListener("abort", this.onRevoked, { once: true });
    this.offeredElicitation = this.options.questionBackend?.isAuthorized() === true;
    const initialized = acpRecord(
      await this.rpc.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            ...(this.offeredElicitation ? { elicitation: { form: {} } } : {}),
          },
        },
        startupTimeoutMs,
      ),
    );
    if (initialized?.protocolVersion !== 1) throw new Error("Unsupported ACP protocol version");

    const agent = acpRecord(initialized.agentCapabilities);
    const sessions = acpRecord(agent?.sessionCapabilities);
    const canResume = !!acpRecord(sessions?.resume);
    const canLoad = agent?.loadSession === true;
    const sessionClose = !!acpRecord(sessions?.close);
    const http = acpRecord(agent?.mcpCapabilities)?.http === true;
    const bridge =
      http && hostBridge?.exposedToolNames.length && hostBridge.isAuthorized?.() !== false
        ? offeredBridge(hostBridge)
        : undefined;
    const continuation = canResume ? "resume" : canLoad ? "load" : "unsupported";
    const mcpServers = bridge ? [bridge] : [];

    if (resumeRuntimeSessionId && continuation === "unsupported") {
      throw new Error("ACP agent does not support resume or load");
    }
    // ACP agents may inspect the MCP catalog before replying to session setup.
    if (bridge) this.offeredTools = Object.freeze([...hostBridge!.exposedToolNames]);
    this.loadingSessionId = resumeRuntimeSessionId;
    const result = acpRecord(
      await this.rpc.request(
        resumeRuntimeSessionId ? `session/${continuation}` : "session/new",
        {
          cwd,
          mcpServers,
          ...(resumeRuntimeSessionId ? { sessionId: resumeRuntimeSessionId } : {}),
        },
        startupTimeoutMs,
        () => (this.loadingSessionId = undefined),
      ),
    );
    signal?.throwIfAborted();
    if (this.rpc.isClosed || this.closing) throw new Error("ACP disconnected during session setup");
    if (!result) throw new Error("Invalid ACP session setup response");
    if (resumeRuntimeSessionId) {
      if ("sessionId" in result) requireAcpRuntimeSessionId(result.sessionId);
      if (
        this.resumeMismatch ||
        ("sessionId" in result && result.sessionId !== resumeRuntimeSessionId)
      ) {
        throw new Error("ACP continuation returned a different session ID");
      }
      this.sessionId = resumeRuntimeSessionId;
      this.resumed = true;
    } else {
      this.sessionId = requireAcpRuntimeSessionId(result.sessionId);
    }
    this.capabilities = Object.freeze({
      protocolVersion: 1,
      continuation,
      sessionClose,
    });
  }

  async send(input: ExternalRuntimeTurnInput, sink?: ActiveTurn["sink"]) {
    if (!this.sessionId || this.closing || this.rpc.isClosed)
      throw new Error("ACP session is not open");
    if (this.turn) throw new Error("An ACP prompt is already running");
    if (
      input.attachments?.some(
        (attachment) => attachment.imageContentOnly || isImageAttachment(attachment),
      )
    ) {
      throw new Error("ACP image attachments are unsupported");
    }
    let resolve!: () => void;
    const done = new Promise<void>((finish) => (resolve = finish));
    const turn: ActiveTurn = {
      done,
      resolve,
      sink,
      approvals: new AbortController(),
      pendingPermissions: 0,
      toolTitles: new Map(),
    };
    this.turn = turn;
    try {
      const response = this.rpc.request(
        "session/prompt",
        {
          sessionId: this.sessionId,
          prompt: [{ type: "text", text: textWithAttachmentReferences(input) }],
        },
        this.options.promptTimeoutMs ?? 30 * 60_000,
        (reply) => {
          const terminal =
            "error" in reply
              ? reply.error.code === -32800
                ? undefined
                : { reason: "model_error" as const }
              : terminalFor(acpRecord(reply.result)?.stopReason);
          if (!terminal || (turn.pendingPermissions && terminal.reason !== "aborted_streaming")) {
            void this.rpc
              .close(new Error("ACP prompt ended without a usable terminal response"))
              .catch(() => {});
            return;
          }
          if ("error" in reply) this.emit(turn, { type: "error", error: reply.error.message });
          this.finish(turn, terminal);
        },
      );
      // Wire replies and transport closure settle the turn at their source.
      void response.catch(() => {});
    } catch (error) {
      this.turn = undefined;
      throw error;
    }
    return { done };
  }

  async interrupt(): Promise<void> {
    const turn = this.turn;
    if (!turn || turn.cancelTimer || !this.sessionId || this.rpc.isClosed) return;
    turn.cancelTimer = setTimeout(() => {
      void this.rpc
        .close(new Error("ACP agent did not confirm prompt cancellation"))
        .catch(() => {});
    }, this.options.cancelTimeoutMs ?? 5000);
    this.rpc.notify("session/cancel", { sessionId: this.sessionId });
    turn.approvals.abort();
  }

  close(): Promise<void> {
    return (this.closing ??= Promise.resolve().then(async () => {
      try {
        const turn = this.turn;
        if (turn) {
          await this.interrupt();
          await turn.done;
        }
        if (!this.rpc.isClosed && this.sessionId && this.capabilities?.sessionClose) {
          await this.rpc
            .request(
              "session/close",
              { sessionId: this.sessionId },
              this.options.closeTimeoutMs ?? 1000,
            )
            .catch(() => {});
        }
      } finally {
        await this.rpc.close();
      }
    }));
  }

  private readonly onRevoked = () => {
    // Revocation takes precedence over any further protocol activity.
    void this.rpc.close().catch(() => {});
  };

  private onClosed(error: Error): void {
    this.options.signal?.removeEventListener("abort", this.onRevoked);
    if (this.turn) {
      this.emit(this.turn, { type: "error", error: error.message });
      this.finish(this.turn, { reason: "replay_incomplete" });
    }
    if (!this.closing && !this.options.signal?.aborted) {
      try {
        this.options.disconnected?.();
      } catch {
        // Observer failure must not prevent transport cleanup.
      }
    }
  }

  private finish(turn: ActiveTurn, terminal: TerminalResult): void {
    if (this.turn !== turn) return;
    clearTimeout(turn.cancelTimer);
    turn.approvals.abort();
    this.emit(turn, { type: "turn_complete", ...terminal });
    this.turn = undefined;
    turn.resolve();
  }

  private emit(turn: ActiveTurn, event: StreamEvent): unknown {
    try {
      return turn.sink?.(event);
    } catch {
      // A consumer cannot strand an RPC or its terminal promise by throwing.
    }
  }

  private onNotification(method: string, value: unknown): void {
    if (method !== "session/update") return;
    const params = acpRecord(value);
    const update = acpRecord(params?.update);
    if (!update || typeof params?.sessionId !== "string") return;
    if (this.loadingSessionId && params.sessionId !== this.loadingSessionId) {
      this.resumeMismatch = true;
      return;
    }
    const turn = this.turn;
    if (!turn || params.sessionId !== this.sessionId) return;
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const title = cleanDisplayText(update.title);
      if (
        title &&
        typeof update.toolCallId === "string" &&
        update.toolCallId.length <= 1024 &&
        turn.toolTitles.size < 256
      ) {
        turn.toolTitles.set(update.toolCallId, title);
      }
      return;
    }
    const content = acpRecord(update.content);
    if (content?.type !== "text" || typeof content.text !== "string" || !content.text) return;
    if (update.sessionUpdate === "agent_message_chunk") {
      this.emit(turn, { type: "text_delta", text: content.text });
    } else if (update.sessionUpdate === "agent_thought_chunk") {
      this.emit(turn, { type: "thinking_delta", text: content.text });
    }
  }

  private async onRequest(method: string, value: unknown, request: PeerRequest): Promise<void> {
    if (method === "elicitation/create") {
      const backend = this.options.questionBackend;
      const params = acpRecord(value);
      if (!this.offeredElicitation || !backend?.isAuthorized() || params?.mode === "url")
        throw new AcpRpcError(-32601, "Method not supported");
      if (!params) throw new AcpRpcError(-32602, "Invalid ACP question request");
      return this.onQuestion(params, request, backend);
    }
    if (method !== "session/request_permission")
      throw new AcpRpcError(-32601, "Method not supported");
    const params = acpRecord(value);
    const turn = this.turn;
    if (!turn || !params || params.sessionId !== this.sessionId || this.closing) {
      request.reply(cancelledPermission);
      return;
    }
    const callId = acpRecord(params.toolCall)?.toolCallId;
    const signal = AbortSignal.any([request.signal, turn.approvals.signal]);
    turn.pendingPermissions++;
    try {
      const outcome = await requestAcpPermission(params, {
        agentName: this.options.agentName,
        businessSessionId: this.options.businessSessionId,
        backend: this.options.approvalBackend,
        toolTitle: typeof callId === "string" ? turn.toolTitles.get(callId) : undefined,
        signal,
      });
      // Recheck at the write boundary after the Host decision crosses the promise chain.
      request.reply(signal.aborted || this.closing ? cancelledPermission : outcome);
    } finally {
      turn.pendingPermissions--;
    }
  }

  private async onQuestion(
    params: Record<string, unknown>,
    request: PeerRequest,
    backend: NonNullable<AcpSessionOptions["questionBackend"]>,
  ): Promise<void> {
    const turn = this.turn;
    if (!turn || this.closing || turn.questionPending || params.sessionId !== this.sessionId) {
      request.reply(cancelElicitation);
      return;
    }
    let outputSignal: AbortSignal | undefined;
    const current = () =>
      this.turn === turn &&
      !this.rpc.isClosed &&
      !this.closing &&
      !turn.approvals.signal.aborted &&
      !outputSignal?.aborted &&
      backend.isAuthorized();
    if (!current() || request.signal.aborted) {
      request.reply(cancelElicitation);
      return;
    }
    const form = parseAcpQuestion(params);
    const { id: requestId } = request;
    // Host cards use a scoped string key and preserve the original wire ID in their args.
    const toolCallId = `acp-question-${randomUUID()}-${JSON.stringify(requestId)}`;
    const toolName = "AskUserQuestion";
    turn.questionPending = true;
    try {
      const started = this.emit(turn, {
        type: "tool_use_start",
        toolCall: {
          id: toolCallId,
          presentation: "question",
          toolName,
          args: { ...form.presentation, requestId, structuredQuestion: "acp" },
        },
      });
      outputSignal = started instanceof AbortSignal ? started : undefined;
      if (!current() || (backend.requireRecordedOutput && !outputSignal)) {
        request.reply(cancelElicitation);
        return;
      }
      const signals = [request.signal, turn.approvals.signal];
      if (outputSignal) signals.push(outputSignal);
      const signal = AbortSignal.any(signals);
      const decision = await askStructuredQuestion(backend.ask, {
        ...form.presentation,
        businessSessionId: this.options.businessSessionId,
        requestId,
        toolCallId,
        signal,
      });
      if (!current()) {
        request.reply(cancelElicitation);
        return;
      }
      const content =
        !signal.aborted && decision.status === "answered"
          ? form.content(decision.answer)
          : undefined;
      const question =
        decision.status === "answered" && content
          ? decision
          : {
              status: signal.aborted
                ? ("cancelled" as const)
                : decision.status === "answered"
                  ? ("skipped" as const)
                  : decision.status,
            };
      const recorded = this.emit(turn, {
        type: "tool_result",
        result: {
          id: toolCallId,
          presentation: "question",
          toolName,
          ...(question.status === "answered" ? { result: question.answer } : {}),
          question,
        },
      });
      request.reply(
        !current() || signal.aborted || (backend.requireRecordedOutput && recorded !== true)
          ? cancelElicitation
          : content
            ? { action: "accept", content }
            : question.status === "skipped"
              ? { action: "decline" }
              : cancelElicitation,
      );
    } finally {
      turn.questionPending = false;
    }
  }
}
