import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { CC_COST_GUARD_PROMPT } from "@cjhyy/code-shell-capability-coding/orchestration";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import {
  startExternalRuntimeSession,
  UnknownExternalRuntimeDelivery,
  type ClaudePermissionPromptRequest,
  type ExternalRuntimeSession,
  type ExternalRuntimeSessionOptions,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import {
  RoomWriterOccupiedError,
  type RoomAgent,
  type RoomAgentEvent,
  type RoomMeta,
  type RoomTurnContext,
  type RoomTurnDelivery,
  type RoomTurnInput,
} from "@cjhyy/code-shell-host/external-rooms";
import type { ApprovalBridge } from "../../main/cc-room/approval-bridge.js";
import {
  startOwnedClaudeSession,
  type ClaudeProcessOwner,
} from "../composition/claude-session-writer.js";
import { parseExternalRuntimeModelKey } from "../../shared/external-runtime-models.js";
import { claudeRoomToolResult } from "./codex-room-items.js";
import type { RoomSessionJournal } from "./room-journal.js";
import {
  roomInputAttachments,
  sessionRoomOutput,
  type ExternalRoomLaunch,
  type StartRoomSession,
} from "./session-room-shared.js";

type ClaudeLaunchOptions = Pick<
  ExternalRuntimeSessionOptions,
  | "registry"
  | "visibility"
  | "presetRules"
  | "projectTrusted"
  | "getRuntimeToolAuthorization"
  | "providerLaunch"
  | "modelSupportsVision"
>;

/** Supplied only by a Host that resolved the built-in Claude Code executable. */
export type ClaudeRoomLaunch = ExternalRoomLaunch<ClaudeLaunchOptions>;

type OwnedSession = Awaited<ReturnType<typeof startOwnedClaudeSession>>;
type ControlDecision =
  | { behavior: "allow"; updatedInput?: unknown }
  | { behavior: "deny"; message: string };
type PromptDecision = {
  approved: boolean;
  reason?: string;
  updatedInput?: Record<string, unknown>;
};
/** One native ask raised as a room approval card, owned by one turn attempt. */
interface PendingPrompt {
  resolve(decision: ControlDecision): void;
  toolName: string;
  context: RoomTurnContext;
  /** Set when this agent (not the user) ended the ask; its card must be cleared. */
  withdrawn?: true;
}
type BackgroundTasks = Extract<StreamEvent, { type: "runtime_background_tasks" }>;

/**
 * The room's process ownership, supplied by the Host composition. A session id
 * first confirmed by this room's provider is recorded through the turn context
 * (`RoomTurnContext.confirmThread`), together with the input it accepted.
 */
export type ClaudeRoomProcess = ClaudeProcessOwner;

const MAX_PENDING_PROMPTS = 16;
const SUMMARY_KEYS = ["command", "file_path", "path", "url", "pattern", "query"];
const PROMPT_CLOSED = "房间已停止或本轮已结束。";
const PROMPT_CANCELLED = "已取消。";

/**
 * The CLI has replied but keeps its process for background work it started; it
 * may continue the same turn when that work ends. The room stays busy (its
 * single writer is still alive) and says so once, with what the user can do.
 */
function backgroundNotice(event: BackgroundTasks, hasReply: boolean): string {
  const count = (kind: BackgroundTasks["tasks"][number]["kind"]) =>
    event.tasks.filter((task) => task.kind === kind).length;
  const parts = [
    count("shell") && `${count("shell")} 个后台 shell`,
    count("subagent") && `${count("subagent")} 个后台子代理`,
    count("other") && `${count("other")} 个其他后台任务`,
  ].filter(Boolean);
  const what = parts.length ? ` ${parts.join("、")}${event.hasMore ? "等" : ""} ` : "后台任务";
  return (
    (hasReply ? "本轮回复已显示。" : "") +
    `Claude Code 仍在等待${what}结束，之后可能继续本轮。` +
    "网页和手机端的新消息会排队，本轮结束后再发送。桌面端请稍后再发。" +
    "停止房间会结束当前 Claude Code 进程并暂停队列。"
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function promptSummary(input: Record<string, unknown>): string | undefined {
  for (const key of SUMMARY_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value) return value.slice(0, 400);
  }
  return undefined;
}

/**
 * A room's Claude Code conversation on the same external-runtime session the
 * Desktop uses for Claude Code: one `claude -p` process per turn, resumed by the
 * room's recorded session id. The room keeps its history format, receipts and
 * approval cards; only the process driver changed.
 *
 * Delivery is reported precisely: a failure before a process exists is
 * `rejected`; after the input was written to a process, only the provider's own
 * start of a model request (or its completed result) is `accepted`; anything
 * else — exit, interruption, a different session — is `unknown`. Unknown input
 * is never sent again by this agent.
 */
export class ClaudeSessionRoomAgent implements RoomAgent {
  private running = false;
  private active?: RoomTurnContext;
  private writer?: OwnedSession;
  private opening?: Promise<OwnedSession>;
  private closing?: Promise<void>;
  private lease?: Awaited<ReturnType<ClaudeRoomLaunch>>;
  /** The attempt whose input the provider accepted; only it may raise approval cards. */
  private acceptedTurn?: RoomTurnContext;
  private readonly prompts = new Map<string, PendingPrompt>();

  constructor(
    private readonly room: RoomMeta,
    private readonly acquire: ClaudeRoomLaunch,
    private readonly ownership: ClaudeRoomProcess,
    private readonly approvalBridge: Pick<ApprovalBridge, "cancelRoom" | "respond">,
    private readonly onEvent: (event: RoomAgentEvent) => void,
    private readonly startSession: StartRoomSession = startExternalRuntimeSession,
    private readonly journal?: RoomSessionJournal,
  ) {}

  start(): void {
    this.running = true;
  }

  send(): boolean {
    return false;
  }

  isRunning(): boolean {
    return this.running;
  }

  /**
   * True until the turn's process has exited, including while it lingers for
   * background work after its reply: that process is still the session's only
   * writer and may continue the turn, so it is never reported idle early.
   */
  isBusy(): boolean {
    return !!this.active;
  }

  async submitTurn(input: RoomTurnInput, context: RoomTurnContext): Promise<RoomTurnDelivery> {
    if (!this.running || this.active) return "rejected";
    this.active = context;
    let readyForHandoff = false;
    let handedOff = false;
    let child: ChildProcess | undefined;
    let launchError: unknown;
    const journal = this.journal?.turn(input);
    try {
      const attachments = await roomInputAttachments(this.room, input);
      await context.authorize();
      if (!this.writer) this.ownership.assertAvailable(this.room.claudeSessionId);
      const writer = this.writer ?? (await this.connect(context));
      const { session } = writer;
      readyForHandoff = true;
      await context.authorize();
      this.lease?.assertCurrent();
      writer.assertAvailable();
      const resumed = session.runtimeSessionId;
      context.handoff(resumed);
      handedOff = true;
      const output = sessionRoomOutput(context, claudeRoomToolResult, journal);
      let decide!: (delivery: RoomTurnDelivery) => void;
      const decided = new Promise<RoomTurnDelivery>((resolve) => (decide = resolve));
      let decision: RoomTurnDelivery | undefined;
      let confirmedThread = resumed !== undefined;
      /**
       * A new room's native id, once its writer claimed it and the provider
       * accepted this input. The Host saves it with the accepted receipt, so a
       * room closed while the process still runs (for example waiting on
       * background work) resumes the same native conversation.
       */
      const confirmThread = (): boolean => {
        const confirmed = session.runtimeSessionId;
        if (confirmedThread || !confirmed || this.active !== context) return true;
        try {
          context.confirmThread(confirmed);
          confirmedThread = true;
          return true;
        } catch {
          return false;
        }
      };
      const settle = (delivery: RoomTurnDelivery) => {
        if (decision) return;
        // An identity the room refuses makes this input's session unknown.
        if (delivery === "accepted" && !confirmThread()) delivery = "unknown";
        decision = delivery;
        if (delivery === "accepted" && this.active === context) this.acceptedTurn = context;
        decide(delivery);
      };
      let waitingNoticed = false;
      let hasReply = false;
      this.spawned = (process) => {
        child = process;
      };
      let turn: Awaited<ReturnType<ExternalRuntimeSession["send"]>>;
      try {
        turn = await session.send(
          { text: input.text, clientMessageId: input.clientMessageId, attachments },
          (event) => {
            if (
              event.type === "stream_request_start" ||
              (event.type === "turn_complete" && event.reason === "completed")
            )
              settle("accepted");
            // The provider may confirm its id after the request started.
            else if (decision === "accepted" && !confirmThread()) this.stop();
            if (event.type === "text_delta" && !event.agentId && event.text) hasReply = true;
            if (
              event.type === "runtime_background_tasks" &&
              this.running &&
              this.acceptedTurn === context &&
              !context.signal.aborted &&
              !("agentId" in event && event.agentId)
            ) {
              // Only the CLI's own snapshot after its result; reset when it works again.
              const entering = event.waiting && !waitingNoticed;
              waitingNoticed = event.waiting;
              if (entering) output.notice(backgroundNotice(event, hasReply));
            }
            output.observe(event);
          },
        );
      } catch (error) {
        launchError = error;
        throw error;
      }
      const finish = (failure?: unknown) => {
        // A process that never started could not have read the input.
        settle(child?.pid === undefined ? "rejected" : "unknown");
        if (this.active !== context) return;
        this.active = undefined;
        if (this.acceptedTurn === context) this.acceptedTurn = undefined;
        this.denyPrompts(context);
        if (failure instanceof UnknownExternalRuntimeDelivery)
          output.observe({ type: "error", error: failure.message });
        const incomplete = output.finish();
        if (incomplete || (resumed !== undefined && session.runtimeSessionId !== resumed))
          this.stop();
      };
      void turn.done.then(finish, finish).catch(() => this.stop());
      const delivery = await decided;
      if (delivery !== "accepted") this.stop();
      return delivery;
    } catch (error) {
      if (this.active === context) {
        this.active = undefined;
        if (this.acceptedTurn === context) this.acceptedTurn = undefined;
        this.denyPrompts(context);
      }
      if (!handedOff) {
        // A known writer declined this input. Closing the idle room would record a false exit.
        if (readyForHandoff && !(error instanceof RoomWriterOccupiedError)) this.stop();
        if (context.signal.aborted) return "rejected";
        throw error;
      }
      // The input never reached a process: the launch itself failed.
      if (launchError !== undefined && child?.pid === undefined) {
        if (launchError instanceof RoomWriterOccupiedError)
          this.onEvent({ type: "error", error: launchError.message });
        return "rejected";
      }
      journal?.finish("replay_incomplete");
      this.stop();
      return "unknown";
    } finally {
      this.spawned = undefined;
    }
  }

  /**
   * The settled answer to one card raised by this agent, delivered after the
   * approval bridge resolved it. Unknown, repeated or withdrawn ids are ignored.
   */
  respondControl(requestId: string, decision: ControlDecision): void {
    const pending = this.prompts.get(requestId);
    if (!pending) return;
    this.prompts.delete(requestId);
    pending.resolve(decision);
  }

  stop(): void {
    if (this.closing) return;
    this.running = false;
    this.denyPrompts();
    this.approvalBridge.cancelRoom(this.room.id);
    const opening = this.opening;
    this.closing = Promise.resolve().then(async () => {
      if (opening) await opening.catch(() => {});
      const session = this.writer?.session;
      if (session) {
        await session.interrupt().catch(() => {});
        await session.close();
        this.writer = undefined;
      }
      await this.releaseLease();
      this.onEvent({ type: "exit", code: null, signal: null });
    });
    void this.closing.catch(() => {});
  }

  async stopAndWait(timeoutMs: number): Promise<boolean> {
    this.stop();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.closing!.then(
          () => true,
          () => false,
        ),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Set only while one input is being launched; observes that turn's process. */
  private spawned?: (child: ChildProcess) => void;

  private async connect(context: RoomTurnContext): Promise<OwnedSession> {
    this.opening = this.open(context);
    try {
      return await this.opening;
    } finally {
      this.opening = undefined;
    }
  }

  private async open(context: RoomTurnContext): Promise<OwnedSession> {
    const room = this.room;
    const model = room.modelKey ? parseExternalRuntimeModelKey(room.modelKey) : undefined;
    // Rooms use only the built-in runtime: its keys carry a kind and no local runtime id.
    if (room.modelKey && (!model || model.kind !== "claude-code" || model.runtimeId !== undefined))
      throw new Error("该房间所选模型不属于 Claude Code。");
    this.lease = await this.acquire(room, context.signal);
    try {
      await context.authorize();
      this.lease.assertCurrent();
      const writer = await startOwnedClaudeSession(
        {
          ...this.lease.options,
          kind: "claude-code",
          cwd: room.cwd,
          businessSessionId: room.id,
          model: model?.model,
          resumeRuntimeSessionId: room.claudeSessionId,
          // No CodeShell Host tools are offered; Claude's own tools follow the
          // room's mode exactly as the previous `--permission-mode` did.
          permissionMode: "default",
          claudePermissionMode: room.permissionMode,
          claudePermissionPromptAlways: true,
          planMode: false,
          developerInstructions: CC_COST_GUARD_PROMPT,
          hooks: {
            onClaudePermissionPrompt: (request, signal) => this.prompt(request, signal),
          },
          onProviderDisconnect: () => this.stop(),
        },
        this.startSession,
        {
          assertAvailable: (id) => this.ownership.assertAvailable(id),
          spawn: (...args) => {
            if (!this.running || !this.active || this.active.signal.aborted || !this.spawned)
              throw new Error("Claude Code 房间本轮已失效。");
            const child = this.ownership.spawn(...args);
            this.spawned(child);
            return child;
          },
          confirm: (child, id) => {
            if (!this.running || !this.active || this.active.signal.aborted)
              throw new Error("Claude Code 房间本轮已失效。");
            this.ownership.confirm(child, id);
          },
        },
      );
      this.writer = writer;
      return writer;
    } catch (error) {
      if (!this.writer) await this.releaseLease();
      throw error;
    }
  }

  private async releaseLease(): Promise<void> {
    const lease = this.lease;
    this.lease = undefined;
    await lease?.release();
  }

  /** Withdraw the asks of one attempt, or of every attempt when the room stops. */
  private denyPrompts(context?: RoomTurnContext, message = PROMPT_CLOSED): void {
    for (const [id, pending] of [...this.prompts])
      if (!context || pending.context === context) this.withdraw(id, message);
  }

  /**
   * End one still-unanswered ask as denied and clear its card. The bridge
   * resolves only a request it still holds, exactly once: it tells every
   * viewer, drops it from replay, and lets the room drop its stashed input.
   * An answer the user already gave is never rewritten.
   */
  private withdraw(requestId: string, message: string): void {
    const pending = this.prompts.get(requestId);
    if (!pending) return;
    this.prompts.delete(requestId);
    pending.withdrawn = true;
    pending.resolve({ behavior: "deny", message });
    this.clearCard(requestId, message);
  }

  private clearCard(requestId: string, message: string): void {
    try {
      this.approvalBridge.respond(this.room.id, requestId, { behavior: "deny", message });
    } catch {
      // A failing transport must not keep the ask pending.
    }
  }

  /** Claude's native ask becomes the room's existing approval card, scoped to the running turn. */
  private async prompt(
    request: ClaudePermissionPromptRequest,
    signal?: AbortSignal,
  ): Promise<PromptDecision> {
    const revoked = { approved: false, reason: "房间输入权限已变更，已拒绝。" };
    const context = this.active;
    // Before the room accepted the input there is no live room stream to carry
    // a card (it would only be buffered and could surface after withdrawal).
    const current = () =>
      this.active === context &&
      this.acceptedTurn === context &&
      this.running &&
      !signal?.aborted &&
      !context?.signal.aborted;
    if (!context || !current() || this.prompts.size >= MAX_PENDING_PROMPTS) return revoked;
    try {
      await context.authorize();
      this.lease?.assertCurrent();
    } catch {
      return revoked;
    }
    // A cancel or stop while authorizing has no listener yet: check again.
    if (!current()) return revoked;
    const requestId = randomUUID();
    let pending!: PendingPrompt;
    const decision = new Promise<ControlDecision>((resolve) => {
      pending = { resolve, toolName: request.toolName, context };
      this.prompts.set(requestId, pending);
    });
    const abort = () => this.withdraw(requestId, PROMPT_CANCELLED);
    signal?.addEventListener("abort", abort, { once: true });
    context.signal.addEventListener("abort", abort, { once: true });
    try {
      const description = promptSummary(request.input);
      context.emit({
        type: "approval_request",
        requestId,
        toolName: request.toolName,
        input: request.input,
        ...(description ? { description } : {}),
      });
      // Withdrawn while the room was still registering it (a synchronous
      // cancel): the card may have reached the bridge after the first clear.
      if (pending.withdrawn) this.clearCard(requestId, PROMPT_CANCELLED);
      const answer = await decision;
      if (answer.behavior !== "allow") return { approved: false, reason: answer.message };
      await context.authorize();
      this.lease?.assertCurrent();
      if (!current()) return revoked;
      const updatedInput = record(answer.updatedInput);
      return {
        approved: true,
        ...(request.toolName === "AskUserQuestion" && updatedInput ? { updatedInput } : {}),
      };
    } catch {
      return revoked;
    } finally {
      signal?.removeEventListener("abort", abort);
      context.signal.removeEventListener("abort", abort);
      // Never leave an ask (or its card) behind when this call ends abnormally.
      this.withdraw(requestId, PROMPT_CLOSED);
    }
  }
}
