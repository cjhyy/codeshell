import { randomUUID } from "node:crypto";
import { isToolCacheCompaction } from "@cjhyy/code-shell-core/extension/host";
import type { InputAttachmentMeta } from "./host-contracts.js";
import { parseExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import { isPetChatModelKey, PET_MODEL_RESELECT } from "../browser/pet-settings.js";
import { parseMimiSessionSelection } from "./pet-session-reference-context.js";
import type {
  PetDispatchCommand,
  PetDispatchOptions,
  PetDispatchResult,
} from "./pet-dispatch-contracts.js";
import {
  AdmissionGate,
  imConversationRouteKey,
  resolveSteerOutcome,
} from "./session-turn-scheduler.js";

interface PetQueuedSteer {
  id: string;
  submitted?: true;
  injected: boolean;
  /** The owner's message, a row of Mimi's chat. */
  clientMessageId?: string;
  /** Her chat already shows it merged into the running reply. */
  shownMerged?: true;
  attachments?: InputAttachmentMeta[];
}

interface PetActiveChatTurn {
  routeKey: string;
  sessionId: string;
  clientMessageId?: string;
  executor: "native" | "external";
  /** Pending user run on the selected executor; native runs alone accept steers. */
  workerRunPending: boolean;
  /** The worker or external adapter has received this input. */
  runDispatched?: true;
  externalStop?: Promise<unknown>;
  /** From admission until completion: native same-route input may join this turn. */
  acceptingFollowers: boolean;
  /** Referenced inputs own a turn, including the read before the worker starts. */
  referenceInput: boolean;
  /** True after this exact worker loop can receive input, false if it ends first. */
  steerReady: Promise<boolean>;
  resolveSteerReady: (started: boolean) => void;
  stopRequested: boolean;
  stopConfirmed: boolean;
  /** The model successfully called NewContext during this turn. */
  newContextSucceeded: boolean;
  contextCompacted?: boolean;
  runSettled: boolean;
  followerCount: number;
  steersDrained: Promise<void>;
  resolveSteersDrained?: () => void;
  steers: Map<string, PetQueuedSteer>;
  /** Only admitted input and worker-confirmed consumed steers may cross to Work. */
  inputAttachments: InputAttachmentMeta[];
  /** The leader's own dispatch, whose final reply also answers consumed steers. */
  leaderResult?: Promise<PetDispatchResult>;
  runDone: Promise<void>;
  resolveRunDone: () => void;
  fullyDone: Promise<void>;
  resolveFullyDone: () => void;
}

type PetChatCommand = Extract<PetDispatchCommand, { type: "chat" }>;

export interface PetChatRun {
  ready(): void;
  cancelled(): boolean;
  start(): boolean;
}

export function petChatRouteKey(command: PetChatCommand): string {
  if (!command.source) return "desktop";
  // Missing route identity must fail closed for steering: two anonymous
  // messages may share a channel name without belonging to the same chat.
  // The shared builder returns undefined for exactly that case, and an
  // isolated key keeps such a message in its own turn.
  return (
    imConversationRouteKey(command.source) ??
    `im:${command.source.channel}:isolated:${command.clientMessageId ?? randomUUID()}`
  );
}

function isPetContextControl(command: PetChatCommand): boolean {
  return command.message.trim().toLowerCase() === "/clear";
}

/** Merged phone inputs whose absorbing turn is kept until the phone entrance collects it. */
const ABSORBED_LIMIT = 32;

function readWorkerBoolean(result: unknown, key: string): boolean | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const value = (result as Record<string, unknown>)[key];
  return typeof value === "boolean" ? value : undefined;
}

/** Owns admission and follower state for Mimi's single manager Session. */
export class PetManagerTurnScheduler {
  private activeChatTurn?: PetActiveChatTurn;
  private readonly admission = new AdmissionGate();
  private readonly reportAdmission = new AdmissionGate();
  private readonly waitingChats = new Set<Promise<void>>();
  private readonly absorbed = new Map<string, Promise<PetDispatchResult>>();
  private readonly chatInputs = new Map<
    string,
    { command: PetChatCommand; createdAt: number; result: Promise<PetDispatchResult> }
  >();

  constructor(
    private readonly options: Pick<
      PetDispatchOptions,
      | "worker"
      | "metadata"
      | "managerModel"
      | "externalRuntime"
      | "attachmentContext"
      | "chatInputState"
    >,
    private readonly dispatchNow: (command: PetChatCommand) => Promise<PetDispatchResult>,
    private readonly rememberFollower: (command: PetChatCommand) => Promise<unknown>,
  ) {
    options.worker.subscribeOutbound?.((_line, snapshotEntry) => {
      const active = this.activeChatTurn;
      if (
        !active ||
        active.executor !== "native" ||
        snapshotEntry?.sessionId !== active.sessionId
      ) {
        return;
      }
      const event = snapshotEntry.event;
      if (!event || typeof event !== "object" || Array.isArray(event)) return;
      const record = event as Record<string, unknown>;
      if (record.type === "context_compact") {
        if (
          record.agentId === undefined &&
          (record.sessionId === undefined || record.sessionId === active.sessionId) &&
          typeof record.strategy === "string" &&
          typeof record.before === "number" &&
          typeof record.after === "number" &&
          isToolCacheCompaction({
            strategy: record.strategy,
            before: record.before,
            after: record.after,
          })
        )
          active.contextCompacted = true;
        return;
      }
      if (record.type === "tool_result") {
        if (record.agentId !== undefined) return;
        const result = record.result as { toolName?: unknown; isError?: unknown } | undefined;
        if (result?.toolName === "NewContext" && result.isError !== true) {
          active.newContextSucceeded = true;
        }
        return;
      }
      if (
        record.type !== "steer_injected" ||
        typeof record.id !== "string" ||
        record.agentId !== undefined ||
        (record.sessionId !== undefined && record.sessionId !== active.sessionId)
      )
        return;
      const steer = active.steers.get(record.id);
      // A legacy envelope may name the leader. Scoped events name the input itself.
      if (
        steer?.submitted &&
        !steer.injected &&
        (record.sessionId === undefined ||
          record.clientMessageId === undefined ||
          record.clientMessageId === steer.clientMessageId)
      ) {
        steer.injected = true;
        active.inputAttachments.push(...(steer.attachments ?? []));
        // Shown now, while the reply it joined is still being written.
        this.showMerged(steer);
      }
    });
  }

  /** Marks a follower's chat row as merged into the running reply, once. */
  private showMerged(steer: PetQueuedSteer): void {
    if (steer.shownMerged || !steer.clientMessageId) return;
    steer.shownMerged = true;
    try {
      this.options.chatInputState?.(steer.clientMessageId, "merged");
    } catch {
      // Display state only; the turn itself goes on.
    }
  }

  get current(): Readonly<PetActiveChatTurn> | undefined {
    return this.activeChatTurn;
  }

  /** A receipt belongs to this one user input. Refuse the lease if another input already joined. */
  isolateReceiptTurn(clientMessageId: string | undefined): boolean {
    const active = this.activeChatTurn;
    if (
      !active ||
      active.executor !== "native" ||
      active.clientMessageId !== clientMessageId ||
      active.followerCount ||
      !active.acceptingFollowers ||
      active.stopRequested
    )
      return false;
    active.acceptingFollowers = false;
    return true;
  }

  /**
   * The result of the turn that consumed this phone input as a steer. Its
   * final reply answers that input too, which owns no reply of its own.
   * Each entry is handed out once.
   */
  takeAbsorbingTurn(clientMessageId: string): Promise<PetDispatchResult> | undefined {
    const turn = this.absorbed.get(clientMessageId);
    this.absorbed.delete(clientMessageId);
    return turn;
  }

  recordLeaderAttachments(
    clientMessageId: string | undefined,
    attachments: InputAttachmentMeta[],
  ): void {
    if (this.activeChatTurn && this.activeChatTurn.clientMessageId === clientMessageId)
      this.activeChatTurn.inputAttachments = structuredClone(attachments);
  }

  listChatInputs() {
    return [...this.chatInputs.values()].map(({ command, createdAt }) => ({
      clientMessageId: command.clientMessageId!,
      message: command.message.trim(),
      createdAt,
      pending: this.activeChatTurn?.clientMessageId !== command.clientMessageId,
      ...(command.attachments?.length
        ? {
            attachments: command.attachments.map(
              ({ kind, path, absPath, sessionId, mime, originalName }) => ({
                kind,
                path,
                absPath,
                sessionId,
                ...(mime ? { mime } : {}),
                ...(originalName ? { originalName } : {}),
              }),
            ),
          }
        : {}),
    }));
  }

  private createActiveChatTurn(
    routeKey: string,
    sessionId: string,
    clientMessageId?: string,
    executor: "native" | "external" = "native",
    referenceInput = false,
  ): PetActiveChatTurn {
    let resolveRunDone!: () => void;
    let resolveSteerReady!: (started: boolean) => void;
    let resolveFullyDone!: () => void;
    return {
      routeKey,
      sessionId,
      clientMessageId,
      executor,
      workerRunPending: false,
      acceptingFollowers: !referenceInput,
      referenceInput,
      steerReady: new Promise<boolean>((resolve) => {
        resolveSteerReady = resolve;
      }),
      resolveSteerReady,
      stopRequested: false,
      stopConfirmed: false,
      newContextSucceeded: false,
      runSettled: false,
      followerCount: 0,
      steersDrained: Promise.resolve(),
      steers: new Map(),
      inputAttachments: [],
      runDone: new Promise<void>((resolve) => {
        resolveRunDone = resolve;
      }),
      resolveRunDone,
      fullyDone: new Promise<void>((resolve) => {
        resolveFullyDone = resolve;
      }),
      resolveFullyDone,
    };
  }

  private finishActiveChatTurnIfDrained(active: PetActiveChatTurn): void {
    if (active.followerCount === 0) {
      active.resolveSteersDrained?.();
      active.resolveSteersDrained = undefined;
    }
    // A session-scoped stop still owns the seat while its reply is pending.
    if (!active.runSettled || active.followerCount > 0 || active.externalStop) return;
    if (this.activeChatTurn === active) this.activeChatTurn = undefined;
    active.resolveFullyDone();
  }

  private steeredChatResult(sessionId: string): PetDispatchResult {
    return {
      ok: true,
      type: "chat",
      petSessionId: sessionId,
      result: { text: "", reason: "steered" },
      inputDisposition: "steered",
      suppressReply: true,
    };
  }

  async dispatchChat(command: PetChatCommand): Promise<PetDispatchResult> {
    if (command.recentSessions) {
      try {
        if (command.source || command.hostWake || command.entrance || isPetContextControl(command))
          return { ok: false, code: "invalid-command" };
        command = { ...command, recentSessions: parseMimiSessionSelection(command.recentSessions) };
      } catch (error) {
        return { ok: false, code: "invalid-command", message: (error as Error).message };
      }
    }
    command = { ...command, clientMessageId: command.clientMessageId ?? `pet-${randomUUID()}` };
    const key = `${petChatRouteKey(command)}\0${command.clientMessageId}`;
    const existing = this.chatInputs.get(key);
    if (existing) return existing.result;
    // Main outlives renderer reloads. Retain only accepted, unsettled inputs;
    // retries with the same identity share the existing admission/result.
    // Register synchronously, before model selection or metadata can yield to
    // another report. A chat can itself need a receipt after its model turn.
    let admitted!: () => void;
    const seat = new Promise<void>((resolve) => {
      admitted = resolve;
    });
    this.waitingChats.add(seat);
    const releaseSeat = () => {
      this.waitingChats.delete(seat);
      admitted();
    };
    const result = Promise.resolve()
      .then(() => this.runScheduledChat(command, releaseSeat))
      .finally(() => {
        releaseSeat();
        this.chatInputs.delete(key);
      });
    this.chatInputs.set(key, { command, createdAt: Date.now(), result });
    return result;
  }

  private async runScheduledChat(
    command: PetChatCommand,
    releaseSeat: () => void,
  ): Promise<PetDispatchResult> {
    const sessionId = (await this.options.metadata.ensure()).petSessionId;
    const routeKey = petChatRouteKey(command);
    // Pin the selected manager before admission. External turns cannot consume
    // native steers, including while their manager context is still being built.
    const configured = await this.options.managerModel?.();
    const model = command.model ?? configured;
    if (
      (configured != null && !isPetChatModelKey(configured)) ||
      (model != null && !isPetChatModelKey(model))
    ) {
      return { ok: false, code: "worker-error", message: PET_MODEL_RESELECT };
    }
    command = { ...command, ...(model ? { model } : {}) };
    const executor = parseExternalRuntimeModelKey(model) ? "external" : "native";
    const inputState = (state: "queued" | "merged" | null) => {
      try {
        this.options.chatInputState?.(command.clientMessageId!, state);
      } catch {
        // Display state only; the turn itself goes on.
      }
    };
    let queued = false;

    for (;;) {
      const admission = await this.admission.run(() => {
        const active = this.activeChatTurn;
        if (!active) {
          const leader = this.createActiveChatTurn(
            routeKey,
            sessionId,
            command.clientMessageId,
            executor,
            !!command.recentSessions,
          );
          this.activeChatTurn = leader;
          releaseSeat();
          return { kind: "leader" as const, active: leader };
        }
        if (
          active.routeKey === routeKey &&
          active.executor === "native" &&
          executor === "native" &&
          active.acceptingFollowers &&
          !active.stopRequested &&
          !command.recentSessions &&
          !isPetContextControl(command)
        ) {
          const id = command.clientMessageId ?? `pet-steer-${randomUUID()}`;
          const steer: PetQueuedSteer = {
            id,
            injected: false,
            ...(command.clientMessageId ? { clientMessageId: command.clientMessageId } : {}),
            ...(command.attachments?.length
              ? { attachments: structuredClone(command.attachments) }
              : {}),
          };
          if (active.followerCount === 0) {
            active.steersDrained = new Promise<void>((resolve) => {
              active.resolveSteersDrained = resolve;
            });
          }
          active.followerCount += 1;
          active.steers.set(id, steer);
          return { kind: "steer" as const, active, steer };
        }
        return { kind: "wait" as const, active };
      });

      if (admission.kind === "leader") {
        if (queued) inputState(null);
        try {
          command.onAdmitted?.();
          const run = this.dispatchNow(command);
          admission.active.leaderResult = run;
          const result = await run;
          return result.ok && result.type === "chat"
            ? { ...result, inputDisposition: result.inputDisposition ?? "turn" }
            : result;
        } finally {
          await this.admission.run(() => {
            admission.active.acceptingFollowers = false;
            admission.active.resolveSteerReady(false);
            admission.active.runSettled = true;
            admission.active.resolveRunDone();
            this.finishActiveChatTurnIfDrained(admission.active);
          });
        }
      }

      if (!queued) {
        queued = true;
        inputState("queued");
      }
      if (admission.kind === "wait") {
        await admission.active.fullyDone;
        continue;
      }

      // Same ask-then-confirm sequence the IM bridge uses; see
      // session-turn-scheduler.ts for why unsteer is the confirmation.
      await this.rememberFollower(command);
      const outcome = await resolveSteerOutcome({
        steer: async () => {
          if (!(await admission.active.steerReady)) return { accepted: false };
          const configured = await this.options.managerModel?.();
          if (
            !admission.active.workerRunPending ||
            admission.active.stopRequested ||
            (configured != null && !isPetChatModelKey(configured))
          )
            return { accepted: false };
          admission.steer.submitted = true;
          const response = await this.options.worker.requestWorker(
            "agent/steer",
            {
              sessionId: admission.active.sessionId,
              expectedClientMessageId: admission.active.clientMessageId,
              text: command.message.trim(),
              id: admission.steer.id,
              ...(command.clientMessageId ? { clientMessageId: command.clientMessageId } : {}),
              ...(command.attachments?.length ? { attachments: command.attachments } : {}),
            },
            {
              settleOnExit: true,
              failFast: true,
              meta: { origin: "host", producer: "pet-dispatch-steer" },
            },
          );
          if (!response.ok) throw Error(response.message);
          const accepted = readWorkerBoolean(response.result, "accepted");
          if (accepted === undefined) throw Error("Missing steer receipt");
          return { accepted };
        },
        wasInjected: () => admission.steer.injected,
        unsteer: async () => {
          const response = await this.options.worker.requestWorker(
            "agent/unsteer",
            { sessionId: admission.active.sessionId, id: admission.steer.id },
            {
              settleOnExit: true,
              failFast: true,
              meta: { origin: "host", producer: "pet-dispatch-steer" },
            },
          );
          return {
            removed: !response.ok || readWorkerBoolean(response.result, "removed") !== false,
          };
        },
        runDone: () => admission.active.runDone,
      });
      const consumed = outcome === "consumed";

      await this.admission.run(() => {
        if (consumed && !admission.steer.injected) {
          admission.steer.injected = true;
          admission.active.inputAttachments.push(...(admission.steer.attachments ?? []));
        }
        admission.active.steers.delete(admission.steer.id);
        admission.active.followerCount = Math.max(0, admission.active.followerCount - 1);
        this.finishActiveChatTurnIfDrained(admission.active);
      });

      if (consumed) {
        // Without a live injection event, the end of the turn confirms it.
        this.showMerged(admission.steer);
        const leader = admission.active.leaderResult;
        if (command.entrance === "mobile-app" && command.clientMessageId && leader) {
          this.absorbed.delete(command.clientMessageId);
          this.absorbed.set(command.clientMessageId, leader);
          while (this.absorbed.size > ABSORBED_LIMIT)
            this.absorbed.delete(this.absorbed.keys().next().value!);
        }
        return this.steeredChatResult(admission.active.sessionId);
      }
      await admission.active.fullyDone;
      // The turn ended before consuming this input (or steering was rejected).
      // Retry admission as a normal queued turn; the stable clientMessageId
      // keeps transcript/host-action replay idempotent.
    }
  }

  /** Background reports reserve the same session as chat, without accepting steers. */
  async withManagerTurn<T>(operation: () => Promise<T>, model?: string | null): Promise<T> {
    const active = await this.reportAdmission.run(async () => {
      const sessionId = (await this.options.metadata.ensure()).petSessionId;
      for (;;) {
        const next = await this.admission.run(() => {
          if (this.activeChatTurn) return { wait: this.activeChatTurn.fullyDone };
          const chat = this.waitingChats.values().next().value;
          if (chat) return { wait: chat };
          const turn = this.createActiveChatTurn(
            `internal:${randomUUID()}`,
            sessionId,
            undefined,
            parseExternalRuntimeModelKey(model) ? "external" : "native",
          );
          this.activeChatTurn = turn;
          return { turn };
        });
        if (next.turn) return next.turn;
        await next.wait;
      }
    });
    try {
      return await operation();
    } finally {
      await this.admission.run(() => {
        active.acceptingFollowers = false;
        active.resolveSteerReady(false);
        active.runSettled = true;
        active.resolveRunDone();
        this.finishActiveChatTurnIfDrained(active);
      });
    }
  }

  async runChat<T>(
    clientMessageId: string | undefined,
    run: (turn?: PetChatRun) => Promise<T>,
  ): Promise<T> {
    const active = this.activeChatTurn;
    if (!active || active.clientMessageId !== clientMessageId) return run();
    active.workerRunPending = true;
    const cancelled = () => this.activeChatTurn !== active || active.stopRequested;
    try {
      return await run({
        cancelled,
        start: () => {
          if (cancelled()) return false;
          active.runDispatched = true;
          return true;
        },
        ready: () => {
          if (
            this.activeChatTurn === active &&
            active.executor === "native" &&
            active.workerRunPending
          )
            active.resolveSteerReady(true);
        },
      });
    } finally {
      active.workerRunPending = false;
      active.resolveSteerReady(false);
      active.acceptingFollowers = false;
      active.resolveRunDone();
      // Revoke accepted but unused steers before a host receipt run can
      // consume them with its different prompt and capability set.
      await active.steersDrained;
      // Persist only inputs consumed by this run, before admitting its queued
      // successor. Post-run model/launch work must never overwrite newer input.
      // Retention is best effort: a failed write must not leave this turn
      // unsettled and wedge every later chat behind it.
      await this.options.attachmentContext
        ?.remember({
          routeKey: active.routeKey,
          sessionId: active.sessionId,
          attachments: active.inputAttachments,
        })
        .catch(() => undefined);
      await this.admission.run(() => {
        active.runSettled = true;
        this.finishActiveChatTurnIfDrained(active);
      });
    }
  }

  async stopChat(clientMessageId?: string): Promise<PetDispatchResult> {
    const active = this.activeChatTurn;
    if (
      !active?.clientMessageId ||
      (clientMessageId !== undefined && active.clientMessageId !== clientMessageId)
    ) {
      return { ok: true, type: "chat_stopped", stopped: false };
    }
    if (!active.workerRunPending) {
      if (!active.referenceInput || active.runDispatched || active.runSettled)
        return { ok: true, type: "chat_stopped", stopped: false };
      active.stopRequested = true;
      active.stopConfirmed = true;
      return { ok: true, type: "chat_stopped", stopped: true };
    }
    active.stopRequested = true;
    if (active.executor === "native" && !active.runDispatched) {
      active.stopConfirmed = true;
      active.resolveSteerReady(false);
      return { ok: true, type: "chat_stopped", stopped: true };
    }
    let externalStop: Promise<unknown> | undefined;
    try {
      if (active.executor === "external") {
        if (!this.options.externalRuntime) {
          active.stopRequested = false;
          return { ok: false, code: "worker-error", message: "Mimi 外部 provider 不可用" };
        }
        externalStop = active.externalStop ??= this.options.externalRuntime.stop(active.sessionId);
        await externalStop;
        active.stopConfirmed = true;
        return { ok: true, type: "chat_stopped", stopped: true };
      }
      const response = await this.options.worker.requestWorker(
        "agent/cancel",
        { sessionId: active.sessionId, expectedClientMessageId: active.clientMessageId },
        {
          settleOnExit: true,
          failFast: true,
          meta: { origin: "host", producer: "pet-chat-stop" },
        },
      );
      if (!response.ok) {
        active.stopRequested = false;
        return { ok: false, code: "worker-error", message: response.message };
      }
      const stopped = readWorkerBoolean(response.result, "stopped") === true;
      if (stopped) {
        active.stopConfirmed = true;
        active.resolveSteerReady(false);
      } else {
        active.stopRequested = false;
      }
      return { ok: true, type: "chat_stopped", stopped };
    } catch (error) {
      active.stopRequested = false;
      return {
        ok: false,
        code: "worker-error",
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (externalStop && active.externalStop === externalStop) {
        active.externalStop = undefined;
        this.finishActiveChatTurnIfDrained(active);
      }
    }
  }
}
