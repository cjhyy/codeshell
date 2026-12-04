import type { startExternalRuntimeSession } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import type {
  ExternalNativeRuntimePolicy,
  NativeRuntimeOffer,
  NativeRuntimeApprovalCard,
} from "../shared/external-runtime-native-policy.js";
import type { ExternalApprovalResult } from "../shared/external-runtime-port.js";
import {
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
