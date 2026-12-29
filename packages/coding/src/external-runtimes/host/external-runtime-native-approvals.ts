import { questionOutcome, recordExternalQuestion } from "./external-runtime-question.js";
import {
  askUserApprovalRequest,
  type ExternalApprovalDecision,
} from "./external-runtime-approval-request.js";
import {
  type ExternalNativeRuntimePolicy,
  type NativeRuntimeOffer,
  type NativeRuntimeApprovalCard,
} from "./external-runtime-native-policy.js";
import {
  answerCodexUserInput,
  codexNativeApprovalAnswer,
  codexNativeSessionGrantable,
} from "./external-runtime-codex-approvals.js";
import { codexNativeApprovalPresentation } from "../index.js";
import type { ExternalRuntimeServiceDeps } from "./external-runtime-service-deps.js";
import type { startExternalRuntimeSession } from "../index.js";
import type { ToolContext } from "@cjhyy/code-shell-core/extension";
import type { CaptureApproval, ExternalApprovalAttempt } from "./external-runtime-approval-turn.js";

type Hooks = NonNullable<Parameters<typeof startExternalRuntimeSession>[0]["hooks"]>;

/** Provider decisions stay scoped across both the native card lookup and the user's answer. */
export function externalNativeApprovalHooks({
  sessionId,
  readOnly,
  capture,
  offer,
  policy,
  ask,
}: {
  sessionId: string;
  readOnly: boolean;
  capture: CaptureApproval;
  offer?: NativeRuntimeOffer;
  policy: ExternalNativeRuntimePolicy;
  ask?: ApprovalBackend["requestApproval"];
}): Pick<Hooks, "onHostMcpApproval" | "onNativeApproval" | "onClaudePermissionPrompt"> {
  if (!ask) return {};
  const gated = offer?.gatedTools ?? [];
  return {
    ...(gated.length
      ? {
          onHostMcpApproval: async (call) => {
            const toolName = `mcp__${call.serverName}__${call.toolName ?? "tool"}`;
            const attempt = capture({ toolName });
            if (!attempt.current()) return false;
            if (
              gated.some(
                (tool) => tool.serverName === call.serverName && tool.toolName === call.toolName,
              )
            )
              // The gated proxy owns the actual input decision.
              return attempt.hasLiveGrant?.() === true;
            const card = await policy.presentCodex(sessionId, {
              sessionId,
              toolName,
              args: call.args ?? {},
              riskLevel: "high",
              description:
                call.message ??
                `Codex wants to use ${call.toolName ?? "a tool"} on ${call.serverName}.`,
            });
            return (
              attempt.current() &&
              (await ask(card, undefined, attempt)).approved &&
              attempt.current()
            );
          },
        }
      : {}),
    onNativeApproval: async (request) => {
      const attempt = capture({ toolName: "Codex native tool" });
      if (readOnly || !attempt.current()) return "decline";
      const grantable = codexNativeSessionGrantable(request.method, request.params);
      const decision = await ask(
        {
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
        },
        undefined,
        attempt,
      );
      return attempt.current() ? codexNativeApprovalAnswer(grantable, decision) : "decline";
    },
    onClaudePermissionPrompt: async (prompt) => {
      const revoked = { approved: false, reason: "External runtime authority was revoked" };
      const attempt = capture({ ...prompt });
      if (!attempt.current()) return revoked;
      if (gated.some((tool) => `mcp__${tool.serverName}__${tool.toolName}` === prompt.toolName))
        return { approved: attempt.hasLiveGrant?.() === true };
      const card = await policy.presentClaude(sessionId, prompt);
      if (!attempt.current()) return revoked;
      const decision = await ask(card, undefined, attempt);
      if (!attempt.current()) return revoked;
      return decision.approved
        ? { approved: true, forSession: !card.onceOnly && decision.always === true }
        : { approved: false, ...(decision.reason ? { reason: decision.reason } : {}) };
    },
  };
}

type SessionOptions = Parameters<typeof startExternalRuntimeSession>[0];
type Ask = NonNullable<ExternalRuntimeServiceDeps["requestApproval"]>;

interface ApprovalBackend {
  requestApproval(
    request: NativeRuntimeApprovalCard,
    options?: Parameters<Ask>[2] & { requireExplicitApproval?: boolean },
    attempt?: ExternalApprovalAttempt,
  ): Promise<ExternalApprovalDecision>;
}

export function externalAskUser(
  sessionId: string,
  ask: Ask,
  capture: CaptureApproval,
  onEvent: NonNullable<Hooks["onEvent"]>,
): NonNullable<ToolContext["askUser"]> {
  return async (question, options) => {
    const card = askUserApprovalRequest(question, { ...options });
    const attempt = capture(card, options);
    if (!attempt.current()) throw new Error("External runtime authority was revoked");
    const send = (request: typeof card) =>
      ask(sessionId, { ...request, reportFailure: true }, { signal: attempt.signal, attempt });
    const decision = options?.toolCallId
      ? await send(card)
      : await recordExternalQuestion(attempt, onEvent, question, card.args, send);
    if (!attempt.current()) throw new Error("External runtime authority was revoked");
    options?.onOutcome?.(questionOutcome(decision));
    return decision.answer ?? decision.reason ?? (decision.approved ? "approved" : "denied");
  };
}

export function externalRuntimeApprovalOptions({
  sessionId,
  policy,
  offer,
  readOnly,
  current,
  capture = (_, options) => ({
    current: () => !options?.signal?.aborted && current(),
    signal: options?.signal,
  }),
  approval,
  ask,
  onDeferredUserInput,
  onEvent,
}: {
  sessionId: string;
  policy: ExternalNativeRuntimePolicy;
  offer?: NativeRuntimeOffer;
  readOnly: boolean;
  current(): boolean;
  capture?: CaptureApproval;
  approval?: ApprovalBackend;
  onDeferredUserInput?: (text: string) => void;
  ask?: (request: Parameters<Ask>[1], options?: Parameters<Ask>[2]) => ReturnType<Ask>;
  onEvent: NonNullable<Hooks["onEvent"]>;
}): Pick<SessionOptions, "approvalBackend" | "acpApprovalBackend" | "hooks"> {
  const withdrawn = { approved: false, failure: "cancelled" } as const;
  const revoked = { approved: false, reason: "External runtime authority was revoked" };
  return {
    ...(approval
      ? {
          approvalBackend: {
            requestApproval: async (request, withdraw) => {
              const attempt = capture({ ...request }, withdraw);
              const stale = () => (attempt.signal?.aborted ? withdrawn : revoked);
              if (!attempt.current()) return stale();
              const card = await policy.presentCodex(sessionId, { ...request });
              if (!attempt.current()) return stale();
              const decision = await approval.requestApproval(card, withdraw, attempt);
              return attempt.current() ? decision : stale();
            },
          },
          acpApprovalBackend: {
            requestApproval: async (request, withdraw) => {
              const attempt = capture({ ...request }, withdraw);
              if (attempt.signal?.aborted) return withdrawn;
              if (!attempt.current()) return { approved: false, failure: "unavailable" };
              const decision = await approval.requestApproval(
                { ...request, onceOnly: true, reportFailure: true },
                withdraw,
                attempt,
              );
              if (!attempt.current() || withdraw?.signal?.aborted)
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
        capture,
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
              const attempt = capture({ toolName: "__ask_user__" }, { signal });
              if (businessSessionId !== sessionId || signal.aborted || !attempt.current())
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
                { signal: attempt.signal ?? signal, attempt },
              );
              if (signal.aborted || !attempt.current()) return { status: "cancelled" };
              if (decision.failure === "timed_out") return { status: "timed_out" };
              if (decision.failure) return { status: "cancelled" };
              return decision.approved &&
                typeof decision.answer === "string" &&
                decision.answer.trim()
                ? { status: "answered", answer: decision.answer }
                : { status: "skipped" };
            },
            onDeferredUserInput,
            onUserInput: (request) => {
              const attempt = capture({ toolName: "__ask_user__" });
              return answerCodexUserInput(
                request.params,
                async (text, options, source) => {
                  const decision = await recordExternalQuestion(
                    attempt,
                    onEvent,
                    text,
                    options,
                    (card) =>
                      ask({ ...card, reportFailure: true }, { signal: attempt.signal, attempt }),
                    source,
                  );
                  return decision.approved && !decision.failure ? decision : {};
                },
                attempt.current,
              );
            },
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
  const eligible =
    fullAccess &&
    !restricted &&
    !request.planMode &&
    request.permissionMode === "bypassPermissions";
  const toolApprovalBackend: ApprovalBackend | undefined =
    eligible || prompt
      ? {
          async requestApproval(approval, withdraw, attempt) {
            const route = attempt?.decide?.();
            if (withdraw?.signal?.aborted || route === "deny")
              return { approved: false, failure: "cancelled" };
            if (eligible && route === "automatic") return { approved: true };
            if (!prompt) return { approved: false, reason: "This call needs a person's approval." };
            const decision = await prompt(
              approval,
              attempt
                ? { ...withdraw, signal: attempt.signal ?? withdraw?.signal, attempt }
                : withdraw,
            );
            return withdraw?.signal?.aborted ||
              (decision.approved && attempt?.hasLiveGrant?.() === false)
              ? { approved: false, failure: "cancelled" }
              : decision;
          },
        }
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
