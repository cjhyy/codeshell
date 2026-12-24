import type { PetGatewayReplyCapability } from "@cjhyy/code-shell-pet";
import type { PetHostActionContext, PetHostActionExecution } from "./pet-dispatch-contracts.js";
import { gatewayReplyResultFits } from "./pet-dispatch-gateway.js";
import type { PetManagerTurnHost } from "./pet-dispatch-helpers.js";
import { PetDispatchRuns } from "./pet-dispatch-runs.js";

/** Executes the host actions Mimi requested, each at most once per manager turn. */
export abstract class PetDispatchActions extends PetDispatchRuns {
  /** The shared turn plumbing the closure and report turns run on. */
  protected turnHost(onAdmission?: () => void): PetManagerTurnHost {
    return {
      options: this.options,
      getReplyAttachmentRoots: () => this.getReplyAttachmentRoots(),
      currentVoiceContext: () => this.currentVoiceContext(),
      prepareWorldContextInput: (input, knownTasks) =>
        this.prepareWorldContextInput(input, knownTasks),
      recallWorld: (input) => this.recallWorld(input),
      requestManagerRun: (params, producer) =>
        this.requestManagerRun(params, producer, { onAdmission }),
      executeHostActions: (requests, capability, replayIdentity) =>
        this.executeHostActions(requests, capability, replayIdentity),
    };
  }

  protected async executeHostActions(
    requests: Array<{ kind: string; payload: Record<string, unknown> }>,
    gatewayReplyCapability?: PetGatewayReplyCapability,
    /**
     * Replay identity. When provided, each action is looked up in the durable
     * receipt log first and its recorded outcome is reused instead of re-running
     * the side effect.
     *
     * Needed because Engine treats a repeated `clientMessageId` as "replay the
     * stored run_result" — it does not re-run the model, but this dispatcher used
     * to re-read `extensions.pet.hostActions` and execute them again, so a
     * duplicate delivery could send a second message or repeat a follow-up mutation.
     */
    replayIdentity?: { petSessionId: string; clientMessageId?: string; readOnly?: boolean },
    /** Deterministic per-turn guards, persisted through the normal receipt path. */
    blockedReasons?: ReadonlyMap<string, string>,
    /** Trusted per-turn routing facts for host actions that need an origin. */
    context?: PetHostActionContext,
  ): Promise<PetHostActionExecution[]> {
    const executions: PetHostActionExecution[] = [];
    const receipts = this.options.hostActionReceipts;
    const canReplay =
      receipts !== undefined &&
      replayIdentity !== undefined &&
      typeof replayIdentity.clientMessageId === "string" &&
      replayIdentity.clientMessageId.length > 0;

    for (const [actionIndex, request] of requests.entries()) {
      if (replayIdentity?.readOnly) {
        const prior = canReplay
          ? await receipts
              .find?.(replayIdentity.petSessionId, replayIdentity.clientMessageId!, actionIndex)
              .catch(() => undefined)
          : undefined;
        const receipt = prior?.kind === request.kind ? prior : undefined;
        executions.push(
          receipt?.ok
            ? { ...request, ok: true, result: receipt.result }
            : { ...request, ok: false, error: receipt?.error ?? "原操作缺少可确认的回执，未执行" },
        );
        continue;
      }
      const executor = this.options.hostActions?.[request.kind];
      if (!executor) {
        executions.push({ ...request, ok: false, error: "host action is unavailable" });
        continue;
      }

      // Claim before any external side effect. If the process dies after a
      // platform accepts a message but before completion is recorded, replay
      // sees the durable uncertainty receipt and does not send it again.
      if (canReplay) {
        let claim: Awaited<ReturnType<typeof receipts.claim>>;
        try {
          claim = await receipts.claim(
            replayIdentity.petSessionId,
            replayIdentity.clientMessageId!,
            actionIndex,
            request.kind,
          );
        } catch (error) {
          executions.push({
            ...request,
            ok: false,
            error: `无法安全记录操作，未执行：${error instanceof Error ? error.message : String(error)}`,
          });
          continue;
        }
        if (!claim.claimed) {
          const prior = claim.receipt;
          if (prior.kind !== request.kind) {
            executions.push({ ...request, ok: false, error: "操作重放回执类型不匹配，未执行" });
            continue;
          }
          const recoverInternalRegistration =
            prior.phase === "claimed" &&
            request.kind === "followUpMutation" &&
            request.payload.action === "register";
          if (!recoverInternalRegistration) {
            executions.push(
              prior.ok
                ? { ...request, ok: true, result: prior.result }
                : { ...request, ok: false, error: prior.error ?? "host action failed" },
            );
            continue;
          }
        }
      }

      try {
        const blockedReason = blockedReasons?.get(request.kind);
        const isFutureFollowUpEdit =
          request.kind === "followUpMutation" &&
          ["register", "reschedule", "cancel"].includes(String(request.payload.action));
        if (blockedReason && !isFutureFollowUpEdit) throw new Error(blockedReason);
        if (request.kind === "gatewayReply") {
          if (!gatewayReplyCapability) throw new Error("Gateway 回复能力不可用");
          const attachmentPaths = request.payload.attachmentPaths;
          if (
            attachmentPaths !== undefined &&
            (!Array.isArray(attachmentPaths) ||
              gatewayReplyCapability.attachments.length === 0 ||
              attachmentPaths.length > gatewayReplyCapability.maxAttachments)
          ) {
            throw new Error("Gateway 渠道不支持所请求的附件");
          }
        }
        const result = await executor(
          request.payload,
          context ? { ...context, actionIndex } : undefined,
        );
        if (
          request.kind === "gatewayReply" &&
          (!gatewayReplyCapability || !gatewayReplyResultFits(result, gatewayReplyCapability))
        ) {
          throw new Error("Gateway 回复结果超出当前渠道能力");
        }
        executions.push({ ...request, ok: true, result });
        if (canReplay) {
          await receipts
            .record(replayIdentity.petSessionId, replayIdentity.clientMessageId!, actionIndex, {
              kind: request.kind,
              ok: true,
              result,
              completedAt: Date.now(),
            })
            .catch(() => undefined);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        executions.push({ ...request, ok: false, error: message });
        // Record failures too: a retry must report the SAME outcome rather than
        // quietly attempting the side effect a second time.
        if (canReplay) {
          await receipts
            .record(replayIdentity.petSessionId, replayIdentity.clientMessageId!, actionIndex, {
              kind: request.kind,
              ok: false,
              error: message,
              completedAt: Date.now(),
            })
            .catch(() => undefined);
        }
      }
    }
    return executions;
  }
}
