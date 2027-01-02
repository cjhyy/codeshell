import { randomUUID } from "node:crypto";
import {
  codexNativeApprovalPresentation,
  startExternalRuntimeSession,
  UnknownExternalRuntimeDelivery,
  type ExternalRuntimeSession,
  type ExternalRuntimeSessionOptions,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import type {
  CodexThreadWriter,
  RoomAgent,
  RoomAgentEvent,
  RoomMeta,
  RoomTurnContext,
  RoomTurnDelivery,
  RoomTurnInput,
} from "@cjhyy/code-shell-host/external-rooms";
import {
  roomInputAttachments,
  observeRoomTurn,
  type ExternalRoomLaunch,
  type StartRoomSession,
} from "./session-room-shared.js";
import type { ApprovalBridge } from "../../main/cc-room/approval-bridge.js";
import { parseExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import type { RoomSessionJournal } from "./room-journal.js";

type CodexLaunchOptions = Pick<
  ExternalRuntimeSessionOptions,
  | "registry"
  | "visibility"
  | "presetRules"
  | "projectTrusted"
  | "admission"
  | "codexClient"
  | "getRuntimeAuthorization"
  | "getRuntimeToolAuthorization"
  | "approvalBackend"
  | "providerLaunch"
  | "modelSupportsVision"
>;

type NativeApproval = Parameters<
  NonNullable<NonNullable<ExternalRuntimeSessionOptions["hooks"]>["onNativeApproval"]>
>[0];

/** Supplied only by a Host that can fence the shared thread and authorize its launch. */
export type CodexRoomLaunch = ExternalRoomLaunch<
  CodexLaunchOptions,
  {
    /** An executable grant alone cannot authorize a native sandbox exception. */
    canApproveNative?: (request: NativeApproval) => boolean;
  }
>;

/** A resident room owns one official Codex connection, at most one physical turn at a time. */
export class CodexSessionRoomAgent implements RoomAgent {
  private running = false;
  private active?: RoomTurnContext;
  private session?: ExternalRuntimeSession;
  private opening?: Promise<ExternalRuntimeSession>;
  private closing?: Promise<void>;
  private lease?: Awaited<ReturnType<CodexRoomLaunch>>;
  private approvals = 0;
  private runtimeTurnId?: string;
  private confirmedThread?: string;

  constructor(
    private readonly room: RoomMeta,
    private readonly acquire: CodexRoomLaunch,
    private readonly approvalBridge: Pick<ApprovalBridge, "request" | "cancelRoom">,
    private readonly onEvent: (event: RoomAgentEvent) => void,
    private readonly threadWriter?: () => CodexThreadWriter,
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

  hasConnectedThread(thread: string): boolean {
    return this.session?.runtimeSessionId === thread && !this.closing;
  }

  isBusy(): boolean {
    return !!this.active;
  }

  async submitTurn(input: RoomTurnInput, context: RoomTurnContext): Promise<RoomTurnDelivery> {
    if (!this.running || this.active) return "rejected";
    const journal = this.journal?.turn(input);
    this.active = context;
    this.runtimeTurnId = undefined;
    let readyForHandoff = false;
    let handedOff = false;
    let providerStarted = false;
    try {
      const attachments = await roomInputAttachments(this.room, input);
      await context.authorize();
      const session = this.session && !this.session.launchOutdated
        ? this.session
        : await this.connect(context);
      readyForHandoff = true;
      await context.authorize();
      this.lease?.assertCurrent();
      context.handoff(session.runtimeSessionId);
      handedOff = true;
      const output = observeRoomTurn(context, journal);
      const turn = await session.send(
        {
          text: input.text,
          clientMessageId: input.clientMessageId,
          attachments,
        },
        (event) => {
          if (event.type === "stream_request_start") providerStarted = true;
          output.observe(event);
        },
      );
      if (turn.accepted !== true) {
        void turn.done.catch(() => {});
        journal?.finish("replay_incomplete");
        this.stop();
        return "unknown";
      }
      const finish = () => {
        if (this.active !== context) return;
        this.active = undefined;
        if (output.finish()) this.stop();
      };
      // Even an early completion must be published via the same scoped sink,
      // and a resolved handle by itself supplies no successful terminal.
      void turn.done.then(finish, finish).catch(() => this.stop());
      return "accepted";
    } catch (error) {
      if (this.active === context) this.active = undefined;
      if (!handedOff) {
        if (readyForHandoff) this.stop();
        if (context.signal.aborted) return "rejected";
        throw error;
      }
      if (providerStarted || error instanceof UnknownExternalRuntimeDelivery) {
        journal?.finish("replay_incomplete");
        this.stop();
        return "unknown";
      }
      // For the built-in Codex adapter, transport loss and timeouts after
      // turn/start are typed as unknown. The other send rejections are
      // pre-dispatch failures or an error reply to that exact turn/start.
      return "rejected";
    }
  }

  /** The connection stays; only its running turn is told to end. */
  async interrupt(): Promise<void> {
    if (this.active) await this.session?.interrupt();
  }

  stop(): void {
    if (this.closing) return;
    this.running = false;
    this.approvalBridge.cancelRoom(this.room.id);
    const opening = this.opening;
    this.closing = Promise.resolve().then(async () => {
      if (opening) await opening.catch(() => {});
      const session = this.session;
      if (session) {
        await session.interrupt().catch(() => {});
        await session.close();
        this.session = undefined;
      }
      await this.releaseLease();
      this.onEvent({ type: "exit", code: null, signal: null });
    });
    // A teardown failure leaves the writer fenced by stopAndWait.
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

  private async connect(context: RoomTurnContext): Promise<ExternalRuntimeSession> {
    this.opening = this.open(context);
    try {
      return await this.opening;
    } finally {
      this.opening = undefined;
    }
  }

  private async open(context: RoomTurnContext): Promise<ExternalRuntimeSession> {
    // A resident process keeps its launch-time configuration. Retire its
    // writer before acquiring another, even if the new launch later fails.
    if (this.session) {
      await this.session.close();
      this.session = undefined;
      await this.releaseLease();
      if (!this.running || context.signal.aborted) throw new Error("Codex room closed");
      await context.authorize();
    }
    const room = this.room;
    const resume = this.confirmedThread ?? room.claudeSessionId;
    const model = room.modelKey ? parseExternalRuntimeModelKey(room.modelKey) : undefined;
    // Rooms use only the built-in runtime: its keys carry a kind and no local runtime id.
    if (room.modelKey && (!model || model.kind !== "codex" || model.runtimeId !== undefined))
      throw new Error("该房间所选模型不属于 Codex。");
    this.lease = await this.acquire(room, context.signal);
    try {
      await context.authorize();
      this.lease.assertCurrent();
      const bypass = room.permissionMode === "bypassPermissions";
      const session = await this.startSession({
        ...this.lease.options,
        codexThreadWriter: this.threadWriter,
        kind: "codex",
        cwd: room.cwd,
        businessSessionId: room.id,
        model: model?.model,
        resumeRuntimeSessionId: resume,
        permissionMode: room.permissionMode === "default" ? "default" : "acceptEdits",
        planMode: false,
        sandbox: bypass
          ? "danger-full-access"
          : room.permissionMode === "acceptEdits"
            ? "workspace-write"
            : "read-only",
        approvalPolicy: !bypass && this.lease.canApproveNative ? "on-request" : "never",
        hooks: {
          onTurnStarted: (threadId, turnId) => {
            if (this.active && !this.runtimeTurnId && threadId === this.session?.runtimeSessionId)
              this.runtimeTurnId = turnId;
          },
          onNativeApproval: (request) => this.approve(request),
        },
        onProviderDisconnect: () => this.stop(),
      });
      this.session = session;
      if (
        !session.runtimeSessionId ||
        (resume &&
          (session.runtimeSessionId !== resume ||
            session.continuation !== "confirmed"))
      ) {
        this.stop();
        throw new Error("Codex 未确认原房间线程。");
      }
      this.confirmedThread = session.runtimeSessionId;
      return session;
    } catch (error) {
      if (!this.session) await this.releaseLease();
      throw error;
    }
  }

  private async releaseLease(): Promise<void> {
    const lease = this.lease;
    this.lease = undefined;
    await lease?.release();
  }

  private async approve(request: NativeApproval): Promise<"accept" | "decline"> {
    const context = this.active;
    const turnId = this.runtimeTurnId;
    if (
      !context ||
      this.approvals >= 16 ||
      !this.running ||
      !["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(
        request.method,
      ) ||
      typeof request.params !== "object" ||
      !request.params ||
      !("threadId" in request.params) ||
      request.params.threadId !== this.session?.runtimeSessionId ||
      !turnId ||
      !("turnId" in request.params) ||
      request.params.turnId !== turnId
    )
      return "decline";
    this.approvals++;
    try {
      await context.authorize();
      this.lease?.assertCurrent();
      if (!this.lease?.canApproveNative?.(request)) return "decline";
      const { description, args } = codexNativeApprovalPresentation(
        request.method,
        request.params,
        request.fileChanges,
        request.fileChangeCount,
      );
      const decision = await this.approvalBridge.request(this.room.id, randomUUID(), {
        toolName: "Codex",
        input: args,
        description,
      });
      await context.authorize();
      this.lease?.assertCurrent();
      return this.active === context &&
        this.runtimeTurnId === turnId &&
        this.running &&
        this.lease?.canApproveNative?.(request) &&
        decision.behavior === "allow"
        ? "accept"
        : "decline";
    } catch {
      return "decline";
    } finally {
      this.approvals--;
    }
  }
}
