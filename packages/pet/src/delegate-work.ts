import { immediateReceipt } from "./immediate-delegation.js";
import type {
  ToolContext,
  ToolDefinition,
  ToolVisibilityContext,
} from "@cjhyy/code-shell-core/extension";
import {
  DELEGATE_WORK_TOOL_NAME,
  isPetWorkExecutionBackend,
  isPetEstimateMinutes,
  normalizePetWorkDelegation,
  type PetSessionContinuationEvidence,
} from "./delegation.js";
import {
  GATEWAY_REPLY_TOOL_NAME,
  gatewayReplyTextProblem,
  gatewayReplyTool,
} from "./host-actions.js";
import type { PetWorkDelegationDecision } from "./delegation.js";
import { recordDelegationFailure } from "./pending-delegations.js";
import type { PetRunScopedServices } from "./profile.js";
import { hasOnlyDeclaredToolArguments } from "./tool-arguments.js";

// Keep the wire/domain type forward-compatible with persisted "codex"
// decisions, but advertise only backends the current host actually launches.
const SUPPORTED_DELEGATE_WORK_BACKENDS = ["codeshell"] as const;
const DELEGATE_WORK_ARGUMENTS = [
  "workspace_id",
  "operation",
  "work_selector",
  "operation_ticket",
  "objective",
  "estimated_minutes",
  "executor",
  "session_id",
  "session_continuation",
  "replace_pending_index",
  "cancel_pending_index",
  "reply",
];

export const delegateWorkToolDef: ToolDefinition = {
  name: DELEGATE_WORK_TOOL_NAME,
  description:
    "Delegate one execution objective to exactly one host-provided Workspace. " +
    "Use only as Mimi after deciding that the user's request requires execution. " +
    "Before calling, decide whether this is the same concrete work thread as one reusable Session. " +
    "Reuse requires session_id and session_continuation identifying that prior work and explaining why this objective continues it. " +
    "An explicit session_id without grounded continuation evidence is rejected; it never creates a replacement Session. " +
    "Titles may describe old work: inspect recent request/result data and use Sessions search/describe before dismissing a possible continuation. " +
    "A shared Workspace, URL, filename, entity, or broad topic alone does not prove continuity. " +
    "If the user asked for a new Session, omit session_id regardless of how continuous the work looks. " +
    "The available Workspaces are the entries of the workspaces list in your context; copy workspace_id exactly from one of them. " +
    "Reusable Session candidates are the entries of the reusableSessions list, each naming its Workspace; being listed is not a reason to reuse a Session. " +
    "A launch receipt or the current runtime context delegatedWorkControls supplies a work selector and allowedActions. Use these for changes to that exact work. " +
    "Older Hosts return pendingDelegations which they launch after the turn. " +
    "Independent work goes in separate calls (one Work Session each); one piece of work with several steps is one call. " +
    "When the user adds to or corrects work already pending in this turn, pass replace_pending_index with the merged complete objective instead of adding another entry; " +
    "when the user withdraws it, pass cancel_pending_index. Indexes come from pendingDelegations in earlier results. " +
    "A reply describes only what the calls in this response actually do: a requested change needs its own replace call.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      operation: {
        type: "string",
        enum: ["inspect", "append", "correct", "cancel"],
        description:
          "To act on prior work, choose an allowed action from its current receipt or delegatedWorkControls entry. For a new launch omit operation and work_selector.",
      },
      operation_ticket: {
        type: "string",
        description:
          "When the current manager context lists delegationTickets, copy an unused ticket for a new action. Retry the same action with its original ticket. Other manager turns omit it.",
      },
      work_selector: {
        type: "string",
        description:
          "The exact selector issued for this manager turn. Copy its workspace_id. For append or correct give the new input in objective. For cancel or inspect state the reason in objective.",
      },
      workspace_id: {
        type: "string",
        description:
          "Exact opaque id of one entry of the workspaces list in your context. With cancel_pending_index, the Workspace of the entry being withdrawn.",
      },
      objective: {
        type: "string",
        description:
          "With cancel_pending_index, a short note of why the user withdrew it. Otherwise a faithful, self-contained objective for the Work Session. Preserve the user's inputs, permissions, and explicit constraints; do not invent new restrictions. For read-only web research, do not forbid saved authenticated access unless the user explicitly did so: prohibit new registration or asking the user to log in again while allowing a matching saved login through normal credential gates.",
      },
      estimated_minutes: {
        type: "integer",
        minimum: 1,
        maximum: 43200,
        description:
          "Optional expected duration in minutes supplied in the request or work plan. Omit when unknown. Mimi can remind the owner after twice this duration.",
      },
      executor: {
        type: "string",
        enum: [...SUPPORTED_DELEGATE_WORK_BACKENDS],
        description:
          "Execution backend. Omit or use 'codeshell' for a normal Work Session. External Codex execution is not supported by this host and must never be substituted silently.",
      },
      session_id: {
        type: "string",
        description:
          "Optional exact id of one entry of the reusableSessions list in your context, in the same Workspace as workspace_id. Pass it only after deciding this objective clearly continues that Session; omit it for new or uncertain work, whenever the user asked to start a new Session, and when no reusable Session is listed. The host never infers an omitted id.",
      },
      session_continuation: {
        type: "object",
        additionalProperties: false,
        properties: {
          prior_thread: {
            type: "string",
            maxLength: 4_096,
            description:
              "Quote the selected candidate's entire displayed name identifying its prior work thread. Do not invent a summary or quote only a shared topic.",
          },
          reason: {
            type: "string",
            maxLength: 2_000,
            description:
              "Explain why the current objective continues, corrects, or retries that specific prior work, including which existing context, state, or artifact is needed. A shared Workspace or topic is insufficient.",
          },
        },
        required: ["prior_thread", "reason"],
        description:
          "Mimi's explicit evidence for reusing session_id. For new or uncertain work omit session_id and session_continuation together. Reusing session_id without grounded evidence is rejected; the host never silently creates a replacement Session.",
      },
      replace_pending_index: {
        type: "integer",
        minimum: 1,
        description:
          "Index of an entry in this turn's pendingDelegations to replace. Keep its workspace_id and session_id and send the complete merged objective.",
      },
      cancel_pending_index: {
        type: "integer",
        minimum: 1,
        description:
          "Index of an entry in this turn's pendingDelegations to withdraw before launch, only when the user no longer wants that work. To change pending work use replace_pending_index instead. Send workspace_id, objective (the reason) and optionally reply; nothing else.",
      },
      reply: {
        type: "string",
        minLength: 1,
        maxLength: 2_000,
        description:
          "IM Gateway turns only. The short user-facing acknowledgement for this delegation, in your own voice, e.g. that the work is handed off and you will report back. " +
          "You write it before the host answers, so it must match this call's own arguments: say an existing Session continues only when you pass session_id, otherwise say new work was handed off. " +
          "It must not claim the work has started or finished. When accepted it replaces any earlier draft and becomes this turn's Gateway reply; the turn ends after this response, so do not call GatewayReply afterwards. " +
          "When one response makes several DelegateWork calls, put reply only on the last call and cover every pending delegation in it. " +
          "Omit it when the reply needs a button or attachments, or on desktop turns (where it is ignored).",
      },
    },
    required: ["workspace_id", "objective"],
  },
};

export function delegateWorkAvailability(ctx: ToolVisibilityContext): boolean {
  return ctx.behaviorProfile === "pet";
}

type DelegateWorkOutcome = { text: string; repliedAfterChange: boolean };

/**
 * A committed reply ends the turn after this model batch, and later
 * DelegateWork calls in the same batch still run. When one of them fails, or
 * changes the pending list without carrying its own reply, the committed
 * draft may describe work that is not pending: withdraw it and keep the turn
 * open so Mimi answers once more against the final list.
 */
export async function delegateWorkTool(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<string> {
  const replyCommittedBefore = ctx?.runYield?.peek?.("reply_committed") === true;
  const outcome = await runDelegateWork(args, ctx);
  const services = ctx?.runScopedServices as Partial<PetRunScopedServices> | undefined;
  const failed = outcome.text.startsWith("Error:");
  if (failed && services) recordDelegationFailure(services, ctx?.modelStep);
  // GatewayReply refuses a reply written after a failure in the same response;
  // here a reply committed before this failure or change is withdrawn.
  if (!replyCommittedBefore || outcome.repliedAfterChange) return outcome.text;
  services?.invalidatePetGatewayReply?.();
  ctx?.runYield?.consume?.("reply_committed");
  const note =
    `The reply recorded in this response was withdrawn because the pending delegations changed after it or a ${DELEGATE_WORK_TOOL_NAME} call in this response failed. ` +
    `Reply once more covering every delegation still pending (put reply on your last ${DELEGATE_WORK_TOOL_NAME} call, or call ${GATEWAY_REPLY_TOOL_NAME}).`;
  if (failed) return `${outcome.text} ${note}`;
  return JSON.stringify({
    ...JSON.parse(outcome.text),
    earlierReply: "withdrawn",
    earlierReplyNote: note,
  });
}

function pendingIndex(value: unknown, name: string): number | string | undefined {
  if (value === undefined) return undefined;
  return Number.isSafeInteger(value) && (value as number) >= 1
    ? (value as number)
    : `Error: ${name} must be the positive integer index of an entry in pendingDelegations.`;
}

function pendingView(decision: PetWorkDelegationDecision) {
  return (decision.pending ?? []).map(({ index, delegation }) => ({
    index,
    workspace_id: delegation.workspaceId,
    ...(delegation.reusableSessionId ? { session_id: delegation.reusableSessionId } : {}),
    objective: delegation.objective,
  }));
}

async function commitReply(
  reply: string | undefined,
  routed: boolean | undefined,
  ctx: ToolContext | undefined,
  overriddenTo?: string,
): Promise<{ fields: Record<string, unknown>; recorded: boolean }> {
  if (reply === undefined) {
    return routed
      ? {
          fields: {
            replyNote: `This call recorded no Gateway reply. Unless a later ${DELEGATE_WORK_TOOL_NAME} call in this response carries reply, call ${GATEWAY_REPLY_TOOL_NAME} once covering every pending delegation.`,
          },
          recorded: false,
        }
      : { fields: {}, recorded: false };
  }
  if (!routed) {
    return {
      fields: {
        reply: "ignored",
        replyNote: "This turn has no Gateway route; answer with normal assistant text.",
      },
      recorded: false,
    };
  }
  if (overriddenTo) {
    // The acknowledgement was written against Mimi's own session choice;
    // the host changed it, so that text may now be untrue.
    return {
      fields: {
        reply: "not_recorded",
        replyNote: `The host changed the session decision to ${overriddenTo}; call ${GATEWAY_REPLY_TOOL_NAME} with a reply that matches it.`,
      },
      recorded: false,
    };
  }
  const committed = await gatewayReplyTool({ text: reply }, ctx);
  if (committed.startsWith("Error:")) {
    return {
      fields: {
        reply: "not_recorded",
        replyNote: `${committed} Call ${GATEWAY_REPLY_TOOL_NAME} for this turn.`,
      },
      recorded: false,
    };
  }
  return {
    fields: {
      reply: "accepted_not_sent",
      replyNote:
        `The reply was recorded and the host delivers it after this turn, replacing any earlier draft. ` +
        `Other ${DELEGATE_WORK_TOOL_NAME} calls already in this response still run; then the turn ends. ` +
        `Do not call ${GATEWAY_REPLY_TOOL_NAME} or produce assistant text.`,
    },
    recorded: true,
  };
}

async function runDelegateWork(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<DelegateWorkOutcome> {
  const fail = (text: string): DelegateWorkOutcome => ({ text, repliedAfterChange: false });
  const services = ctx?.runScopedServices as Partial<PetRunScopedServices> | undefined;
  const workspaces = Array.isArray(services?.petWorkspaces) ? services.petWorkspaces : undefined;
  const reusableSessions = Array.isArray(services?.petReusableSessions)
    ? services.petReusableSessions
    : undefined;
  if (!services?.requestPetWorkDelegation || !workspaces || !reusableSessions) {
    return fail("Error: DelegateWork is available only in a Mimi manager turn.");
  }
  if (!hasOnlyDeclaredToolArguments(args, DELEGATE_WORK_ARGUMENTS)) {
    return fail(`Error: DelegateWork accepts only ${DELEGATE_WORK_ARGUMENTS.join(", ")}.`);
  }
  const replaceIndex = pendingIndex(args.replace_pending_index, "replace_pending_index");
  const cancelIndex = pendingIndex(args.cancel_pending_index, "cancel_pending_index");
  if (typeof replaceIndex === "string") return fail(replaceIndex);
  if (typeof cancelIndex === "string") return fail(cancelIndex);
  if (replaceIndex !== undefined && cancelIndex !== undefined) {
    return fail("Error: pass either replace_pending_index or cancel_pending_index, not both.");
  }
  if (
    (replaceIndex !== undefined || cancelIndex !== undefined) &&
    !services.changePetWorkDelegations
  ) {
    return fail("Error: this host cannot change pending delegations.");
  }
  if (
    services.immediateDelegationToken &&
    (replaceIndex !== undefined || cancelIndex !== undefined)
  )
    return fail(
      "Error: this turn launches work immediately. A pending index cannot change a launched task; use its current Work selector.",
    );
  const reply = typeof args.reply === "string" ? args.reply.trim() : undefined;
  if (args.reply !== undefined && reply === undefined)
    return fail("Error: reply must be a string.");
  // Validate before changing the pending list, so a rejected reply never
  // leaves a recorded change behind it.
  const replyRoute = reply === undefined ? undefined : gatewayReplyTextProblem(reply, ctx);
  const routed = (replyRoute ?? gatewayReplyTextProblem("", ctx)).routed;
  if (replyRoute?.routed && replyRoute.error) return fail(`Error: ${replyRoute.error}`);

  if (args.operation !== undefined || args.work_selector !== undefined) {
    const operation = args.operation;
    if (
      !services.immediateDelegationToken ||
      !ctx?.sessionId ||
      !ctx.toolCallId ||
      ctx.isSubAgent ||
      (operation !== "inspect" &&
        operation !== "append" &&
        operation !== "correct" &&
        operation !== "cancel") ||
      typeof args.work_selector !== "string" ||
      typeof args.workspace_id !== "string" ||
      typeof args.objective !== "string" ||
      !args.objective.trim() ||
      args.objective.length > 8000 ||
      !hasOnlyDeclaredToolArguments(args, [
        "operation",
        "work_selector",
        "workspace_id",
        "objective",
        "reply",
        "operation_ticket",
      ])
    )
      return fail(
        "Error: invalid immediate work operation. Use its current selector, workspace and allowed action.",
      );
    const submit = services.immediateDelegationRequest;
    if (!submit) return fail("Error: work control is unavailable.");
    try {
      const result = await submit(ctx.sessionId, {
        token: services.immediateDelegationToken,
        callId: ctx.toolCallId,
        ...(typeof args.operation_ticket === "string" && { ticket: args.operation_ticket }),
        control: {
          action: operation,
          selector: args.work_selector,
          workspaceId: args.workspace_id,
          text: args.objective.trim(),
        },
      });
      if (
        !result ||
        typeof result !== "object" ||
        !("status" in result) ||
        !["unchanged", "queued", "correction_queued", "stopped"].includes(String(result.status))
      ) {
        const detail =
          result && typeof result === "object" && "detail" in result
            ? String(result.detail)
            : "The original operation could not be confirmed.";
        return fail("Error: " + detail);
      }
      const replied = await commitReply(reply, routed, ctx);
      return {
        text: JSON.stringify({ ...result, ...replied.fields }),
        repliedAfterChange: replied.recorded,
      };
    } catch (error) {
      return fail("Error: " + (error instanceof Error ? error.message : String(error)));
    }
  }

  if (cancelIndex !== undefined) {
    if (
      !hasOnlyDeclaredToolArguments(args, [
        "cancel_pending_index",
        "workspace_id",
        "objective",
        "reply",
      ])
    ) {
      return fail(
        "Error: a cancellation accepts only cancel_pending_index, workspace_id, objective and reply.",
      );
    }
    if (typeof args.workspace_id !== "string" || !args.workspace_id) {
      return fail(
        "Error: workspace_id is required: copy the Workspace of the entry being withdrawn.",
      );
    }
    const decision = services.changePetWorkDelegations!({
      kind: "cancel",
      index: cancelIndex,
      workspaceId: args.workspace_id,
    });
    if (!decision.ok) return fail(`Error: ${decision.error ?? "the cancellation was rejected"}`);
    const replied = await commitReply(reply, routed, ctx);
    return {
      text: JSON.stringify({
        status: "cancelled",
        index: cancelIndex,
        ...replied.fields,
        pendingDelegations: pendingView(decision),
      }),
      repliedAfterChange: replied.recorded,
    };
  }

  const workspaceId = typeof args.workspace_id === "string" ? args.workspace_id.trim() : "";
  const objective = typeof args.objective === "string" ? args.objective.trim() : "";
  const executor = args.executor === undefined ? "codeshell" : args.executor;
  const reusableSessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
  if (!workspaceId) return fail("Error: workspace_id is required.");
  if (args.workspace_id !== workspaceId) {
    return fail("Error: workspace_id must be copied exactly from the available Workspace list.");
  }
  if (
    args.session_id !== undefined &&
    (!reusableSessionId || args.session_id !== reusableSessionId)
  ) {
    return fail(
      "Error: session_id must be one exact non-blank reusable Session id. " +
        "For a continuation, copy the existing Session id; omit session_id only to request new work.",
    );
  }
  if (!objective) return fail("Error: objective is required.");
  if (objective.length > 8_000)
    return fail("Error: objective is too long (maximum 8000 characters).");
  if (executor === "codex") {
    return fail(
      "Error: the external Codex execution backend is not supported yet; do not substitute a CodeShell Work Session.",
    );
  }
  if (!isPetWorkExecutionBackend(executor)) {
    return fail(
      `Error: unknown executor ${JSON.stringify(executor)}. Use ${SUPPORTED_DELEGATE_WORK_BACKENDS.map(
        (backend) => JSON.stringify(backend),
      ).join(" or ")}.`,
    );
  }

  const workspace = workspaces.find((candidate) => candidate?.id === workspaceId);
  if (!workspace) {
    return fail(
      `Error: unknown workspace_id ${JSON.stringify(workspaceId)}. Copy one exact id from workspaces: ${
        workspaces.length
          ? workspaces.map((candidate) => JSON.stringify(candidate.id)).join(", ")
          : "(none available this turn)"
      }.`,
    );
  }
  const reusableSession = reusableSessionId
    ? reusableSessions.find((candidate) => candidate?.id === reusableSessionId)
    : undefined;
  if (reusableSessionId && !reusableSession) {
    return fail(
      `Error: unknown session_id ${JSON.stringify(reusableSessionId)}. ` +
        "Do not send it again. Identify the intended Session and copy its exact eligible id. " +
        "If the user asked to continue existing work, do not silently create a replacement. " +
        "Omit session_id only when the user's request calls for independent new work or explicitly asks for a new Session.",
    );
  }
  if (reusableSession && reusableSession.workspaceId !== workspaceId) {
    // A bare "does not belong" is a dead end: the model has no action to take
    // and re-sends the same pair. Name both halves and the two ways out, so
    // the next call is a correction rather than a repeat.
    return fail(
      `Error: session_id ${JSON.stringify(reusableSessionId)} belongs to Workspace ` +
        `${JSON.stringify(reusableSession.workspaceId)}, not ${JSON.stringify(workspaceId)}. ` +
        "Do not send this pair again. Inspect the intended Session and correct the selector, or set workspace_id to " +
        `${JSON.stringify(reusableSession.workspaceId)} to continue this Session. ` +
        "A rejected continuation does not authorize creating a replacement Session.",
    );
  }
  const evidence = args.session_continuation;
  const evidenceRecord =
    evidence && typeof evidence === "object" && !Array.isArray(evidence)
      ? (evidence as Record<string, unknown>)
      : undefined;
  const continuationEvidence =
    evidenceRecord &&
    Object.keys(evidenceRecord).every((key) => key === "prior_thread" || key === "reason")
      ? ({
          priorThread: evidenceRecord.prior_thread,
          reason: evidenceRecord.reason,
        } as PetSessionContinuationEvidence)
      : { priorThread: "", reason: "" };
  const estimatedMinutes = args.estimated_minutes;
  if (estimatedMinutes !== undefined && !isPetEstimateMinutes(estimatedMinutes))
    return fail("Error: estimated_minutes must be an integer between 1 and 43200.");
  const normalized = normalizePetWorkDelegation(
    {
      workspaceId,
      objective,
      ...(estimatedMinutes !== undefined ? { estimatedMinutes } : {}),
      ...(executor === "codex" ? { executionBackend: "codex" as const } : {}),
      ...(reusableSession ? { reusableSessionId: reusableSession.id } : {}),
      ...(evidence !== undefined ? { continuationEvidence } : {}),
    },
    reusableSessions,
  );
  if (!normalized.ok) return fail(`Error: ${normalized.error}`);
  if (services.immediateDelegationToken && replaceIndex === undefined) {
    const request = services.immediateDelegationRequest;
    if (!request || !ctx?.sessionId || !ctx.toolCallId || ctx.isSubAgent)
      return fail(
        "Error: Missing manager launch identity. Reconcile the original task before continuing.",
      );
    try {
      const answer = await request(ctx.sessionId, {
        token: services.immediateDelegationToken,
        callId: ctx.toolCallId,
        ...(typeof args.operation_ticket === "string" && { ticket: args.operation_ticket }),
        delegation: normalized.delegation,
      });
      const receipt = immediateReceipt(answer);
      if (!receipt) {
        const detail =
          answer &&
          typeof answer === "object" &&
          "error" in answer &&
          typeof answer.error === "string"
            ? answer.error
            : "Host launch receipt unavailable; check the task ledger.";
        return fail("Error: " + detail);
      }
      services.recordImmediateDelegation?.(ctx.toolCallId);
      const replied = await commitReply(reply, routed, ctx);
      return {
        text: JSON.stringify({
          status: "accepted",
          launchStatus: receipt.status,
          workspace: { id: workspaceId, name: workspace.name },
          session: normalized.sessionDecision,
          work: receipt,
          ...replied.fields,
        }),
        repliedAfterChange: replied.recorded,
      };
    } catch (error) {
      return fail("Error: " + (error instanceof Error ? error.message : String(error)));
    }
  }
  const decision =
    replaceIndex !== undefined
      ? services.changePetWorkDelegations!({
          kind: "replace",
          index: replaceIndex,
          delegation: normalized.delegation,
        })
      : services.changePetWorkDelegations
        ? services.changePetWorkDelegations({ kind: "add", delegation: normalized.delegation })
        : services.requestPetWorkDelegation(normalized.delegation);
  if (!decision.ok) return fail(`Error: ${decision.error ?? "work delegation was rejected"}`);
  const sessionDecision =
    decision.sessionDecision && decision.sessionDecision.mode !== normalized.sessionDecision.mode
      ? decision.sessionDecision
      : normalized.sessionDecision;
  const sessionOverridden = sessionDecision !== normalized.sessionDecision;
  const replied = await commitReply(
    reply,
    routed,
    ctx,
    sessionOverridden ? sessionDecision.mode : undefined,
  );
  return {
    text: JSON.stringify({
      status: replaceIndex !== undefined ? "replaced" : "accepted",
      launchStatus: "pending",
      ...(decision.index !== undefined ? { index: decision.index } : {}),
      ...replied.fields,
      workspace: { id: workspace.id, name: workspace.name },
      objective,
      session: {
        ...sessionDecision,
        ...(sessionDecision.mode === "reuse" && reusableSession
          ? { name: reusableSession.name }
          : {}),
      },
      ...(decision.pending ? { pendingDelegations: pendingView(decision) } : {}),
    }),
    repliedAfterChange: replied.recorded,
  };
}
