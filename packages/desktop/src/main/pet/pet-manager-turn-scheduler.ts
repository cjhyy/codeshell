import { randomUUID } from "node:crypto";
import type { InputAttachmentMeta } from "@cjhyy/code-shell-server/storage";
import { parseExternalRuntimeModelKey } from "../../shared/external-runtime-models.js";
import type {
  PetDispatchCommand,
  PetDispatchOptions,
  PetDispatchResult,
} from "./pet-dispatch-service.js";
import {
  AdmissionGate,
  imConversationRouteKey,
  resolveSteerOutcome,
} from "./session-turn-scheduler.js";

interface PetQueuedSteer {
  id: string;
  injected: boolean;
  attachments?: InputAttachmentMeta[];
}

interface PetActiveChatTurn {
  routeKey: string;
  sessionId: string;
  clientMessageId?: string;
  executor: "native" | "external";
  /** Pending user run on the selected executor; native runs alone accept steers. */
  workerRunPending: boolean;
  /** From admission until completion: native same-route input may join this turn. */
  acceptingFollowers: boolean;
  /** Resolves true when agent/run starts, false if the turn ends without one. */
  runStarted: Promise<boolean>;
  resolveRunStarted: (started: boolean) => void;
  stopRequested: boolean;
  stopConfirmed: boolean;
  /** The model successfully called NewContext during this turn. */
  newContextSucceeded: boolean;
  runSettled: boolean;
  followerCount: number;
  steersDrained: Promise<void>;
  resolveSteersDrained?: () => void;
  steers: Map<string, PetQueuedSteer>;
  /** Only admitted input and worker-confirmed consumed steers may cross to Work. */
  inputAttachments: InputAttachmentMeta[];
  runDone: Promise<void>;
  resolveRunDone: () => void;
  fullyDone: Promise<void>;
  resolveFullyDone: () => void;
}

type PetChatCommand = Extract<PetDispatchCommand, { type: "chat" }>;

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

/**
 * agent/run and agent/steer are handled concurrently by the worker, and the
 * run registers its active turn only after an async session lookup. A steer
 * sent right after agent/run can therefore be rejected simply because the turn
 * is not registered yet. No worker event marks that moment (session_user_message
 * is optional and Mimi does not send displayText), so retry briefly while our
 * own run is still pending instead of falling back to a separate reply.
 */
const STEER_REGISTRATION_RETRY_MS = 50;
const STEER_REGISTRATION_MAX_ATTEMPTS = 40;

function isPetContextControl(command: PetChatCommand): boolean {
  return command.message.trim().toLowerCase() === "/clear";
}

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
  private readonly chatInputs = new Map<
    string,
    { command: PetChatCommand; createdAt: number; result: Promise<PetDispatchResult> }
  >();

  constructor(
    private readonly options: Pick<
      PetDispatchOptions,
      "worker" | "metadata" | "managerModel" | "externalRuntime" | "attachmentContext"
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
      if (record.type === "tool_result") {
        if (record.agentId !== undefined) return;
        const result = record.result as { toolName?: unknown; isError?: unknown } | undefined;
        if (result?.toolName === "NewContext" && result.isError !== true) {
          active.newContextSucceeded = true;
        }
        return;
      }
      if (record.type !== "steer_injected" || typeof record.id !== "string") return;
      const steer = active.steers.get(record.id);
      if (steer && !steer.injected) {
        steer.injected = true;
        active.inputAttachments.push(...(steer.attachments ?? []));
      }
    });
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
  ): PetActiveChatTurn {
    let resolveRunDone!: () => void;
    let resolveRunStarted!: (started: boolean) => void;
    let resolveFullyDone!: () => void;
    return {
      routeKey,
      sessionId,
      clientMessageId,
      executor,
      workerRunPending: false,
      acceptingFollowers: true,
      runStarted: new Promise<boolean>((resolve) => {
        resolveRunStarted = resolve;
      }),
      resolveRunStarted,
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
    if (!active.runSettled || active.followerCount > 0) return;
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
    const model = command.model ?? (await this.options.managerModel?.());
    command = { ...command, ...(model ? { model } : {}) };
    const executor = parseExternalRuntimeModelKey(model) ? "external" : "native";

    for (;;) {
      const admission = await this.admission.run(() => {
        const active = this.activeChatTurn;
        if (!active) {
          const leader = this.createActiveChatTurn(
            routeKey,
            sessionId,
            command.clientMessageId,
            executor,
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
          !isPetContextControl(command)
        ) {
          const id = command.clientMessageId ?? `pet-steer-${randomUUID()}`;
          const steer: PetQueuedSteer = {
            id,
            injected: false,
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
        try {
          const result = await this.dispatchNow(command);
          return result.ok && result.type === "chat"
            ? { ...result, inputDisposition: result.inputDisposition ?? "turn" }
            : result;
        } finally {
          await this.admission.run(() => {
            admission.active.acceptingFollowers = false;
            admission.active.resolveRunStarted(false);
            admission.active.runSettled = true;
            admission.active.resolveRunDone();
            this.finishActiveChatTurnIfDrained(admission.active);
          });
        }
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
          // Admitted during preparation: wait for the leader's run to start.
          // A turn that ends without one releases us to re-admit as our own turn.
          if (!admission.active.workerRunPending) {
            const started = await admission.active.runStarted;
            if (!started) return { accepted: false };
          }
          const request = () =>
            this.options.worker.requestWorker(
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
          for (let attempt = 0; ; attempt += 1) {
            if (!admission.active.workerRunPending || admission.active.stopRequested) {
              return { accepted: false };
            }
            const response = await request();
            if (response.ok && readWorkerBoolean(response.result, "accepted") === true) {
              return { accepted: true };
            }
            // A rejected steer while our run is still pending usually means the
            // worker has not registered the turn yet (see the constants above).
            if (!response.ok || attempt + 1 >= STEER_REGISTRATION_MAX_ATTEMPTS) {
              return { accepted: false };
            }
            await Promise.race([
              new Promise<void>((resolve) => setTimeout(resolve, STEER_REGISTRATION_RETRY_MS)),
              admission.active.runDone,
            ]);
          }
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

      if (consumed) return this.steeredChatResult(admission.active.sessionId);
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
        active.resolveRunStarted(false);
        active.runSettled = true;
        active.resolveRunDone();
        this.finishActiveChatTurnIfDrained(active);
      });
    }
  }

  async runChat<T>(clientMessageId: string | undefined, run: () => Promise<T>): Promise<T> {
    const active = this.activeChatTurn;
    if (active && active.clientMessageId === clientMessageId) {
      active.workerRunPending = true;
      active.resolveRunStarted(true);
    }
    try {
      return await run();
    } finally {
      if (active) {
        active.workerRunPending = false;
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
  }

  async stopChat(clientMessageId?: string): Promise<PetDispatchResult> {
    const active = this.activeChatTurn;
    if (
      !active?.clientMessageId ||
      !active.workerRunPending ||
      (clientMessageId !== undefined && active.clientMessageId !== clientMessageId)
    ) {
      return { ok: true, type: "chat_stopped", stopped: false };
    }
    active.stopRequested = true;
    try {
      if (active.executor === "external") {
        if (!this.options.externalRuntime) {
          active.stopRequested = false;
          return { ok: false, code: "worker-error", message: "Mimi 外部 provider 不可用" };
        }
        await this.options.externalRuntime.stop(active.sessionId);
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
      if (stopped) active.stopConfirmed = true;
      if (!stopped) active.stopRequested = false;
      return { ok: true, type: "chat_stopped", stopped };
    } catch (error) {
      active.stopRequested = false;
      return {
        ok: false,
        code: "worker-error",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
