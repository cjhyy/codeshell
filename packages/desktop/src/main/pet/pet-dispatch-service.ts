import type { PetLongTask, PetFollowUpWake } from "@cjhyy/code-shell-pet";
import { parseSessionDirectoryQuery } from "@cjhyy/code-shell-pet/disclosure";
import type { ClaimedReceipt } from "./pet-closure-inbox.js";
import { runLongTaskClosureTurn } from "./pet-closure-turn.js";
import { PetDispatchChat } from "./pet-dispatch-chat.js";
import type {
  PetLongTaskClosureReport,
  PetSessionReport,
  PetSessionReportResult,
  PetDispatchCommand,
  PetDispatchResult,
} from "./pet-dispatch-contracts.js";
import { runSessionReportTurn } from "./pet-report-turn.js";

export * from "./pet-dispatch-contracts.js";
export { boundedWorld } from "./pet-dispatch-disclosure.js";
export { ARCHIVE_SUMMARY_MAX_LENGTH, buildArchiveFallbackSummary } from "./pet-dispatch-replies.js";
export { formatPetLongTaskClosureMessage } from "./pet-closure-turn.js";
export { stringifyBoundedPetWorld, type PetWorldContextInput } from "./pet-dispatch-helpers.js";

/** Mimi's manager dispatch: commands, wakes, reports and the live turn's grants. */
export class PetDispatchService extends PetDispatchChat {
  revokeTurnCapabilities() {
    this.immediateTurn?.close();
    this.sessionsRead = undefined;
  }

  async readSessions(sessionId: string, args: Record<string, unknown>) {
    const grant = this.sessionsRead;
    if (!grant || grant.sessionId !== sessionId || grant.token !== args?.token)
      throw Error("Mimi Sessions grant expired");
    if (Object.keys(args).length !== 2) throw Error("Invalid Mimi Sessions request");
    const result = await grant.read(parseSessionDirectoryQuery(args.query));
    if (this.sessionsRead !== grant) throw Error("Mimi Sessions grant expired");
    return result;
  }

  async requestImmediateDelegation(sessionId: string, args: Record<string, unknown>) {
    if (!this.immediateTurn) throw Error("No active Mimi delegation turn");
    return args.control !== undefined
      ? this.immediateTurn.control(sessionId, args)
      : this.immediateTurn.request(sessionId, args);
  }

  async getSessionId(): Promise<string> {
    return (await this.options.metadata.ensure()).petSessionId;
  }

  /** Rebuild trusted PetWorld at wake time and fence continuation to the exact source. */
  async wakeFollowUp(
    item: PetFollowUpWake,
  ): Promise<{ launched: boolean; text: string; taskId?: string }> {
    if (item.intent !== "resume" || !item.sourceSessionId)
      throw new Error("invalid resume follow-up");
    // Scheduled wakes bypass user-chat admission. Pin their manager and executor
    // before reserving the internal turn just as ordinary chat does.
    const model = await this.options.managerModel?.();
    const result = await this.turns.withManagerTurn(
      () =>
        this.dispatchNow(
          {
            type: "chat",
            hostWake: item,
            // Per occurrence: a repeating follow-up's next wake must not replay this one.
            clientMessageId: `pet-followup-${item.id}-${item.revision}-${item.occurrence}`,
            ...(model ? { model } : {}),
            message:
              "The host is waking a previously authorized follow-up. Re-check current state and continue ONLY its exact original Session if still appropriate. " +
              "Never start a new Session, change the objective, bypass a pending decision, or treat launch as completion. " +
              "If blocked or already resolved, briefly explain what the owner needs to do. Follow-up descriptive data: " +
              JSON.stringify({
                title: item.title,
                text: item.text,
                sourceSessionId: item.sourceSessionId,
              }),
          },
          { managerTurnHeld: true },
        ),
      model,
    );
    if (!result.ok || result.type !== "chat")
      throw new Error(!result.ok ? (result.message ?? result.code) : "invalid follow-up reply");
    const started = result.delegations?.[0] ?? result.delegation;
    const text =
      result.authoritativeReply ?? (result.result as { text?: string } | undefined)?.text;
    return {
      launched: Boolean(started),
      text:
        result.delegationError ??
        text?.trim() ??
        (started ? "已交回原任务，等待实际结果。" : "请核对原任务后继续。"),
      ...(started?.taskId ? { taskId: started.taskId } : {}),
    };
  }

  /**
   * Turn a trusted Work Session terminal signal into a durable Mimi manager
   * decision. Mimi may report/ask the user, or start one bounded follow-up.
   * The turn itself lives in pet-closure-turn.ts.
   */
  async reportLongTaskClosure(task: PetLongTask): Promise<PetLongTaskClosureReport> {
    return this.closureInbox.report(task, (row, onAdmission) =>
      runLongTaskClosureTurn(this.turnHost(onAdmission), row),
    );
  }

  /**
   * Turn an explicit report from any Session into a new injected Mimi manager
   * turn (see pet-report-turn.ts). When the source also belongs to a durable
   * delegated task, the host may attach that task's original IM reply
   * capability; every other Session reports internally.
   */
  async reportSessionMessage(
    report: PetSessionReport,
    task?: PetLongTask,
  ): Promise<PetSessionReportResult> {
    return runSessionReportTurn(this.turnHost(), report, task);
  }

  /** See PetManagerTurnScheduler.takeAbsorbingTurn. */
  takeAbsorbingTurn(clientMessageId: string): Promise<PetDispatchResult> | undefined {
    return this.turns.takeAbsorbingTurn(clientMessageId);
  }

  async dispatch(command: PetDispatchCommand): Promise<PetDispatchResult> {
    if (command?.type === "stop_chat") return this.turns.stopChat(command.clientMessageId);
    return command?.type === "chat" ? this.turns.dispatchChat(command) : this.dispatchNow(command);
  }

  protected async dispatchNow(
    command: PetDispatchCommand,
    {
      receipt,
      managerTurnHeld = false,
    }: {
      receipt?: ClaimedReceipt;
      managerTurnHeld?: boolean;
    } = {},
  ): Promise<PetDispatchResult> {
    if (!command || typeof command !== "object" || typeof command.type !== "string") {
      return { ok: false, code: "invalid-command" };
    }
    switch (command.type) {
      case "get_global_status": {
        const taskInbox = await this.readTaskInbox();
        const snapshot = await this.options.aggregator.getSnapshot();
        const metadata = await this.options.metadata.ensure();
        const pending = snapshot.pending.filter((entry) => entry.status === "pending");
        return {
          ok: true,
          type: "global_status",
          version: snapshot.version,
          generation: snapshot.generation,
          observedAt: snapshot.observedAt,
          workerState: snapshot.workerState,
          petSessionId: metadata.petSessionId,
          runningCount: snapshot.sessions.filter((session) => session.runState === "running")
            .length,
          queuedCount: snapshot.sessions.filter((session) => session.runState === "queued").length,
          pendingCount: pending.length,
          sessions: snapshot.sessions.slice(0, 100),
          ...(taskInbox ? { taskInbox } : {}),
          chatInputs: this.turns.listChatInputs(),
        };
      }
      case "list_pending": {
        const taskInbox = await this.readTaskInbox({
          statuses: ["waiting", "paused", "interrupted"],
        });
        return {
          ok: true,
          type: "pending_list",
          pending: (await this.options.aggregator.getSnapshot()).pending
            .filter((pending) => pending.status === "pending")
            .slice(0, 100),
          ...(taskInbox ? { taskInbox } : {}),
        };
      }
      case "open_session":
        return {
          ok: true,
          type: "open_session",
          result: await this.options.aggregator.resolveNavigation(command.target),
        };
      case "chat":
        return this.dispatchChatTurn(command, { receipt, managerTurnHeld });
      default:
        return { ok: false, code: "unsupported-in-phase-1" };
    }
  }
}
