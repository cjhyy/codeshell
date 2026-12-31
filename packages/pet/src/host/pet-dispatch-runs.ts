import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { parseExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import { formatPetPersona, PET_PERSONA_PRESETS, type PetGroundedTaskRef } from "../index.js";
import { isPetChatModelKey, PET_MODEL_RESELECT } from "../browser/pet-settings.js";
import type { SessionDirectoryReader } from "../index.disclosure.js";
import { PetClosureInbox, type ClaimedReceipt } from "./pet-closure-inbox.js";
import { petContextOriginForSource } from "./pet-context-links.js";
import type {
  PetDispatchCommand,
  PetDispatchResult,
  PetDispatchOptions,
} from "./pet-dispatch-contracts.js";
import { withPetLedgerContext, type PetWorldContextInput } from "./pet-dispatch-helpers.js";
import type { PetImmediateTurn } from "./pet-immediate-turn.js";
import { PetManagerTurnScheduler, type PetChatRun } from "./pet-manager-turn-scheduler.js";
import * as noticeGate from "./pet-notice-turn-gate.js";

/** Runs one manager turn at a time, with the voice, ledger, grants and context it needs. */
export abstract class PetDispatchRuns {
  /** Mimi's last durable lists; internal turns resend them to the ledger unchanged. */
  protected lastLedgerContext?: Readonly<Record<string, unknown>>;
  protected readonly turns: PetManagerTurnScheduler;
  protected sessionsRead?: { sessionId: string; token: string; read: SessionDirectoryReader };
  protected immediateTurn?: PetImmediateTurn;
  protected readonly closureInbox: PetClosureInbox;

  constructor(protected readonly options: PetDispatchOptions) {
    this.closureInbox = new PetClosureInbox(options.longTasks);
    this.turns = new PetManagerTurnScheduler(
      options,
      (command) => {
        const sessionId = this.turns.current!.sessionId;
        return this.closureInbox.withChat<PetDispatchResult>(
          command,
          sessionId,
          () => this.turns.isolateReceiptTurn(command.clientMessageId),
          () => noticeGate.isNoticeOwnerTurn(command, this.options.noticeTurns),
          (text) => ({
            ok: true,
            type: "chat",
            petSessionId: sessionId,
            result: { text, reason: "task_receipt" },
            suppressReply: !!command.source,
          }),
          (receipt) => this.dispatchNow(command, { receipt }),
        );
      },
      (command) =>
        this.prepareWorldContextInput({
          message: command.message.trim(),
          clientMessageId: command.clientMessageId!,
          eventKind: "chat",
          originRef: petContextOriginForSource(command.source, command.clientMessageId),
        }),
    );
  }

  protected abstract dispatchNow(
    command: PetDispatchCommand,
    turn?: { receipt?: ClaimedReceipt; managerTurnHeld?: boolean },
  ): Promise<PetDispatchResult>;

  protected async requestChatRun(
    command: Extract<PetDispatchCommand, { type: "chat" }>,
    params: Record<string, unknown>,
  ) {
    return this.turns.runChat(command.clientMessageId, (turn) =>
      noticeGate.withNoticeTurn(this.options.noticeTurns, command, params, () =>
        this.requestRoutedRun(params, "pet-dispatch", turn),
      ),
    );
  }

  protected async requestRoutedRun(
    params: Record<string, unknown>,
    producer: string,
    turn?: PetChatRun,
  ) {
    const aborted = { ok: true as const, result: { reason: "aborted_streaming" } };
    if (turn?.cancelled()) return aborted;
    // Internal reports/closures intentionally omit a per-turn model. Resolve
    // their manager setting here as well, so they never fall back to an API.
    const { model: suppliedModel, ...runParams } = params;
    const configured = await this.options.managerModel?.();
    if (turn?.cancelled()) return aborted;
    const model =
      typeof suppliedModel === "string"
        ? suppliedModel
        : suppliedModel === null
          ? undefined
          : configured;
    if (
      (configured != null && !isPetChatModelKey(configured)) ||
      (model != null && !isPetChatModelKey(model))
    ) {
      return { ok: false as const, message: PET_MODEL_RESELECT };
    }
    const routedParams = withPetLedgerContext(
      { ...runParams, ...(model ? { model } : {}) },
      this.lastLedgerContext,
    );
    const profile = routedParams.profileParams as Record<string, unknown> | undefined;
    const id = routedParams.sessionId;
    const grant =
      profile?.sessionsRootDir && typeof id === "string" && this.options.sessionsDirectory
        ? { sessionId: id, token: randomUUID(), read: this.options.sessionsDirectory }
        : undefined;
    if (grant) {
      this.sessionsRead = grant;
      // With a directory grant all reads must reach the current Host.
      const { sessionsRootDir: _root, ...rest } = profile!;
      routedParams.profileParams = { ...rest, sessionsDirectoryToken: grant.token };
    }
    try {
      if (turn && !turn.start()) return aborted;
      return await this.dispatchRoutedRun(routedParams, producer, turn?.ready, model);
    } finally {
      if (this.sessionsRead === grant) this.sessionsRead = undefined;
    }
  }

  protected async dispatchRoutedRun(
    routedParams: Record<string, unknown>,
    producer: string,
    onSteerReady: (() => void) | undefined,
    model: string | null | undefined,
  ) {
    if (parseExternalRuntimeModelKey(model)) {
      if (!this.options.externalRuntime) {
        return {
          ok: false as const,
          message: `Mimi 外部 provider ${model} 不可用，请检查安装和登录状态后重试`,
        };
      }
      try {
        return await this.options.externalRuntime.run(routedParams);
      } catch (error) {
        return {
          ok: false as const,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    }
    return this.options.worker.requestWorker("agent/run", routedParams, {
      ...(onSteerReady ? { onSteerReady } : {}),
      waitForRunCompletion: true,
      // An exited worker cannot answer this turn. Release the chat and its
      // queued inputs immediately instead of waiting for the RPC timeout.
      settleOnExit: true,
      failFast: true,
      meta: { origin: "host", producer },
    });
  }

  protected async requestManagerRun(
    params: Record<string, unknown>,
    producer: string,
    {
      onAdmission,
      managerTurnHeld = false,
    }: {
      onAdmission?: () => void;
      managerTurnHeld?: boolean;
    } = {},
  ) {
    const model =
      typeof params.model === "string" ? params.model : await this.options.managerModel?.();
    const run = () => {
      onAdmission?.();
      return this.requestRoutedRun({ ...params, model: model ?? null }, producer);
    };
    return managerTurnHeld ? run() : this.turns.withManagerTurn(run, model);
  }

  protected async currentVoiceContext(): Promise<string> {
    try {
      if (this.options.voiceContext) return await this.options.voiceContext();
      return formatPetPersona(
        PET_PERSONA_PRESETS.mimi,
        (await this.options.personalization?.()) ?? {},
      );
    } catch {
      return formatPetPersona(PET_PERSONA_PRESETS.mimi, {});
    }
  }

  protected async prepareWorldContextInput(
    input: Omit<PetWorldContextInput, "groundedTasks" | "associationState">,
    knownTasks: PetGroundedTaskRef[] = [],
  ): Promise<PetWorldContextInput> {
    const links = this.options.contextLinks;
    const result: PetWorldContextInput = {
      ...input,
      groundedTasks: knownTasks.slice(0, 4),
      associationState: links ? "available" : "disabled",
    };
    if (!links) return result;
    try {
      // Links are hints for a follow-up, never a reason to attach the last eight
      // unrelated objectives or to re-record them indefinitely. Explicit reports
      // and wake-ups already carry the task identities supplied by their caller.
      if (!knownTasks.length && input.eventKind === "chat") {
        const previous = await links.query({ originId: input.originRef.id, limit: 1 });
        const message = input.message.trim();
        const follows =
          /^(?:继续|接着|刚才|上次|之前那个|就按|再试|continue\b|resume\b|retry\b)/iu.test(message);
        const candidates = (previous.entries[0]?.tasks ?? []).filter(
          (task) => follows || message.includes(task.taskId) || message.includes(task.sessionId),
        );
        const context = (
          candidates.length ? await this.options.longTasks?.context() : undefined
        ) as
          | {
              active?: PetGroundedTaskRef[];
              recent?: PetGroundedTaskRef[];
            }
          | undefined;
        const live = new Map(
          [...(context?.active ?? []), ...(context?.recent ?? [])].map((task) => [
            task.taskId,
            task,
          ]),
        );
        const referenced = [...new Set(candidates.map((task) => task.taskId))];
        result.groundedTasks = referenced
          .flatMap((id) => {
            const task = live.get(id);
            return task && typeof task.sessionId === "string" && typeof task.objective === "string"
              ? [{ taskId: id, sessionId: task.sessionId, objective: task.objective.slice(0, 800) }]
              : [];
          })
          .slice(0, 4);
      }
      await links.record({
        clientMessageId: input.clientMessageId,
        originRef: input.originRef,
        eventKind: input.eventKind,
        at: Date.now(),
        tasks: result.groundedTasks,
      });
    } catch {
      // This index is a disposable query view. Failure never authorizes a
      // guessed task or blocks the user's chat; expose degraded coverage.
      result.associationState = "unavailable";
    }
    return result;
  }

  protected async recordContextTasks(
    input: PetWorldContextInput,
    tasks: PetGroundedTaskRef[],
  ): Promise<void> {
    if (!tasks.length) return;
    const known = new Map([...input.groundedTasks, ...tasks].map((task) => [task.taskId, task]));
    input.groundedTasks = [...known.values()].slice(-4);
    if (!this.options.contextLinks) return;
    try {
      await this.options.contextLinks.record({
        clientMessageId: input.clientMessageId,
        originRef: input.originRef,
        eventKind: input.eventKind,
        at: Date.now(),
        tasks: input.groundedTasks,
      });
    } catch {
      input.associationState = "unavailable";
    }
  }

  protected async recallWorld(input: PetWorldContextInput): Promise<Record<string, unknown>> {
    const extras = await this.options.worldContext?.(input);
    return {
      ...(extras?.memories !== undefined ? { memories: extras.memories } : {}),
      ...(extras?.memoryWindow !== undefined ? { memoryWindow: extras.memoryWindow } : {}),
    };
  }

  protected async getReplyAttachmentRoots(): Promise<string[]> {
    const roots = await this.options.replyAttachmentRoots?.().catch(() => []);
    return [...new Set([this.options.hostCwd, ...(roots ?? [])])]
      .filter((path) => typeof path === "string" && isAbsolute(path))
      .slice(0, 64)
      .map((path) => path.slice(0, 4_096));
  }
}
