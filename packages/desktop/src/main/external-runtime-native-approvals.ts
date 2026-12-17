import { askUserApprovalRequest } from "./external-runtime-approvals.js";
import type { ExternalRuntimeServiceDeps } from "./external-runtime-service-deps.js";
import type { startExternalRuntimeSession } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import type {
  ExternalNativeRuntimePolicy,
  NativeRuntimeOffer,
  NativeRuntimeApprovalCard,
} from "../shared/external-runtime-native-policy.js";
import type { ExternalApprovalResult } from "../shared/external-runtime-port.js";
import { runProofAutoApproves, type RunProof } from "@cjhyy/code-shell-host/session-v2";
import {
  answerCodexUserInput,
  codexNativeApprovalAnswer,
  codexNativeApprovalPresentation,
  codexNativeSessionGrantable,
} from "./external-runtime-codex-approvals.js";

type Hooks = NonNullable<Parameters<typeof startExternalRuntimeSession>[0]["hooks"]>;

/** Provider decisions stay scoped across both the native card lookup and the user's answer. */
export function externalNativeApprovalHooks({
  sessionId,
  readOnly,
  current,
  offer,
  policy,
  ask,
}: {
  sessionId: string;
  readOnly: boolean;
  current(): boolean;
  offer?: NativeRuntimeOffer;
  policy: ExternalNativeRuntimePolicy;
  ask?: (card: NativeRuntimeApprovalCard) => Promise<ExternalApprovalResult>;
}): Pick<Hooks, "onHostMcpApproval" | "onNativeApproval" | "onClaudePermissionPrompt"> {
  if (!ask) return {};
  const gated = offer?.gatedTools ?? [];
  return {
    ...(gated.length
      ? {
          onHostMcpApproval: async (call) => {
            if (!current()) return false;
            if (
              gated.some(
                (tool) => tool.serverName === call.serverName && tool.toolName === call.toolName,
              )
            )
              return true;
            const card = await policy.presentCodex(sessionId, {
              sessionId,
              toolName: `mcp__${call.serverName}__${call.toolName ?? "tool"}`,
              args: call.args ?? {},
              riskLevel: "high",
              description:
                call.message ??
                `Codex wants to use ${call.toolName ?? "a tool"} on ${call.serverName}.`,
            });
            return current() && (await ask(card)).approved && current();
          },
        }
      : {}),
    onNativeApproval: async (request) => {
      if (readOnly || !current()) return "decline";
      const grantable = codexNativeSessionGrantable(request.method, request.params);
      const decision = await ask({
        toolName: "Codex native tool",
        method: request.method,
        params: request.params,
        ...(grantable ? {} : { onceOnly: true }),
        ...codexNativeApprovalPresentation(
          request.method,
          request.params,
          request.fileChanges,
          request.fileChangeCount,
        ),
      });
      return current() ? codexNativeApprovalAnswer(grantable, decision) : "decline";
    },
    onClaudePermissionPrompt: async (prompt) => {
      const revoked = { approved: false, reason: "External runtime authority was revoked" };
      if (!current()) return revoked;
      if (gated.some((tool) => `mcp__${tool.serverName}__${tool.toolName}` === prompt.toolName))
        return { approved: true };
      const card = await policy.presentClaude(sessionId, prompt);
      if (!current()) return revoked;
      const decision = await ask(card);
      if (!current()) return revoked;
      return decision.approved
        ? { approved: true, forSession: !card.onceOnly && decision.always === true }
        : { approved: false, ...(decision.reason ? { reason: decision.reason } : {}) };
    },
  };
}

type SessionOptions = Parameters<typeof startExternalRuntimeSession>[0];
type Ask = NonNullable<ExternalRuntimeServiceDeps["requestApproval"]>;

export function externalRuntimeApprovalOptions({
  sessionId,
  policy,
  offer,
  readOnly,
  current,
  approval,
  ask,
  onEvent,
}: {
  sessionId: string;
  policy: ExternalNativeRuntimePolicy;
  offer?: NativeRuntimeOffer;
  readOnly: boolean;
  current(): boolean;
  approval?: {
    requestApproval(request: Parameters<Ask>[1], options?: Parameters<Ask>[2]): ReturnType<Ask>;
  };
  ask?: (request: Parameters<Ask>[1], options?: Parameters<Ask>[2]) => ReturnType<Ask>;
  onEvent: NonNullable<Hooks["onEvent"]>;
}): Pick<SessionOptions, "approvalBackend" | "acpApprovalBackend" | "hooks"> {
  const revoked = { approved: false, reason: "External runtime authority was revoked" };
  return {
    ...(approval
      ? {
          approvalBackend: {
            requestApproval: async (request, withdraw) => {
              if (!current()) return revoked;
              const card = await policy.presentCodex(sessionId, { ...request });
              if (!current()) return revoked;
              const decision = await approval.requestApproval(card, withdraw);
              return current() ? decision : revoked;
            },
          },
          acpApprovalBackend: {
            requestApproval: async (request, withdraw) => {
              if (!current()) return { approved: false, failure: "unavailable" };
              const decision = await approval.requestApproval(
                { ...request, onceOnly: true, reportFailure: true },
                withdraw,
              );
              if (!current() || withdraw?.signal?.aborted)
                return { approved: false, failure: "cancelled" };
              return decision.approved
                ? { approved: true }
                : { approved: false, reason: decision.reason, failure: decision.failure };
            },
          },
        }
      : {}),
    hooks: {
      onEvent,
      ...externalNativeApprovalHooks({
        sessionId,
        readOnly,
        current,
        offer,
        policy,
        ask: approval?.requestApproval,
      }),
      ...(ask
        ? {
            requireStructuredQuestionRecording: true,
            onStructuredQuestion: async ({
              businessSessionId,
              question,
              signal,
              maxAnswerLength,
              ...presentation
            }) => {
              if (businessSessionId !== sessionId || signal.aborted || !current())
                return { status: "cancelled" };
              const decision = await ask(
                {
                  ...askUserApprovalRequest(question, {
                    ...presentation,
                    ...(maxAnswerLength !== undefined
                      ? { maxAnswerLength, structuredQuestion: "acp", skippable: true }
                      : {}),
                  }),
                  reportFailure: true,
                },
                { signal },
              );
              if (signal.aborted || !current()) return { status: "cancelled" };
              if (decision.failure === "timed_out") return { status: "timed_out" };
              if (decision.failure) return { status: "cancelled" };
              return decision.approved &&
                typeof decision.answer === "string" &&
                decision.answer.trim()
                ? { status: "answered", answer: decision.answer }
                : { status: "skipped" };
            },
            onUserInput: (request) =>
              answerCodexUserInput(
                request.params,
                (text, options) => ask(askUserApprovalRequest(text, options)),
                current,
              ),
          }
        : {}),
    },
  };
}

/** Host grant selection stays independent of the provider approval dialect callbacks. */
export async function prepareExternalRuntimeApprovals({
  request,
  fullAccess,
  restricted,
  requestApproval,
  policy,
  featureFlags,
}: {
  request: Pick<
    import("./external-runtime-lifecycle.js").ExternalRuntimeStartRequest,
    "sessionId" | "permissionMode" | "planMode"
  >;
  fullAccess: boolean;
  restricted: boolean;
  requestApproval?: Ask;
  policy: ExternalNativeRuntimePolicy;
  featureFlags: ExternalRuntimeServiceDeps["featureFlags"];
}) {
  const prompt =
    request.permissionMode !== "dontAsk" && requestApproval
      ? (approval: Parameters<Ask>[1], withdraw?: Parameters<Ask>[2]) =>
          requestApproval(request.sessionId, approval, withdraw)
      : undefined;
  // What this start really runs with, as the execution end knows it. The
  // Session's settings and whatever a window shows play no part in a decision.
  const proof: RunProof = {
    sessionId: request.sessionId,
    runId: request.sessionId,
    generation: 0,
    actual: fullAccess ? "bypassPermissions" : (request.permissionMode ?? "default"),
    ceilings: [],
  };
  const toolApprovalBackend = fullAccess
    ? {
        async requestApproval(approval: Parameters<Ask>[1], withdraw?: Parameters<Ask>[2]) {
          const options = withdraw as
            | { signal?: AbortSignal; requireExplicitApproval?: unknown }
            | undefined;
          const automatic = runProofAutoApproves(proof, {
            sessionId: request.sessionId,
            runId: proof.runId,
            generation: proof.generation,
            kind: approval.toolName === "__ask_user__" ? "question" : "approval",
            explicit: options?.requireExplicitApproval === true,
            replayed: false,
            settled: options?.signal?.aborted === true,
          });
          if (automatic) return { approved: true };
          // A question or a call that demands a person is never answered for them.
          return prompt
            ? prompt(approval, withdraw)
            : { approved: false, reason: "This call needs a person's approval." };
        },
      }
    : prompt
      ? { requestApproval: prompt }
      : undefined;
  const nativeOffer = await policy.offer(
    {
      sessionId: request.sessionId,
      restricted,
      planMode: request.planMode,
      permissionMode: request.permissionMode,
      canPrompt: !!toolApprovalBackend,
    },
    featureFlags(),
  );
  return { toolApprovalBackend, nativeOffer };
}
