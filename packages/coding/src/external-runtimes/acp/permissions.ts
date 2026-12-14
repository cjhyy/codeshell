import type { CreateSessionToolHostOptions } from "@cjhyy/code-shell-core/extension";
import { AcpRpcError, acpRecord } from "./stdio.js";

export type AcpApprovalBackend = NonNullable<CreateSessionToolHostOptions["approvalBackend"]>;

export const cancelledPermission = Object.freeze({ outcome: { outcome: "cancelled" } });

/** Map a Host decision to a single-use option offered by this particular request. */
export async function requestAcpPermission(
  params: Record<string, unknown>,
  context: {
    agentName: string;
    businessSessionId: string;
    backend?: AcpApprovalBackend;
    toolTitle?: string;
    signal: AbortSignal;
  },
) {
  const tool = acpRecord(params.toolCall);
  const toolCallId = tool?.toolCallId;
  if (typeof toolCallId !== "string" || !toolCallId || !Array.isArray(params.options)) {
    throw new AcpRpcError(-32602, "Invalid ACP permission request");
  }
  const ids = new Set<string>();
  const allow: string[] = [];
  const reject: string[] = [];
  for (const entry of params.options) {
    const option = acpRecord(entry);
    if (
      typeof option?.optionId !== "string" ||
      !option.optionId ||
      ids.has(option.optionId) ||
      typeof option.name !== "string" ||
      typeof option.kind !== "string"
    ) {
      throw new AcpRpcError(-32602, "Invalid ACP permission option");
    }
    ids.add(option.optionId);
    if (option.kind === "allow_once") allow.push(option.optionId);
    if (option.kind === "reject_once") reject.push(option.optionId);
  }
  const { backend, signal } = context;
  if (!backend || signal.aborted || (allow.length !== 1 && reject.length !== 1)) {
    return cancelledPermission;
  }

  const title = cleanDisplayText(tool?.title) || context.toolTitle || "use a tool";
  const name = cleanDisplayText(tool?.name) || cleanDisplayText(tool?.kind) || "tool";
  const result = await abortableApproval(signal, () =>
    backend.requestApproval(
      {
        sessionId: context.businessSessionId,
        toolName: `acp_${name}`,
        args: { ...acpRecord(tool?.rawInput), toolCallId },
        description: `${context.agentName} requests permission to ${title}`,
        riskLevel: "high",
      },
      { signal },
    ),
  );
  if (!result || signal.aborted) return cancelledPermission;
  const choice = result.approved
    ? allow
    : result.failure === undefined ||
        result.failure === "denied" ||
        result.failure === "policy_denied"
      ? reject
      : [];
  return choice.length === 1
    ? { outcome: { outcome: "selected", optionId: choice[0] } }
    : cancelledPermission;
}

export function cleanDisplayText(value: unknown): string | undefined {
  return typeof value === "string"
    ? value
        .slice(0, 512)
        .replace(/[\p{Cc}\p{Cf}]/gu, " ")
        .trim()
    : undefined;
}

async function abortableApproval<T>(
  signal: AbortSignal,
  ask: () => Promise<T>,
): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  let withdraw!: () => void;
  const withdrawal = new Promise<undefined>((resolve) => (withdraw = () => resolve(undefined)));
  signal.addEventListener("abort", withdraw, { once: true });
  try {
    return await Promise.race([ask(), withdrawal]);
  } catch {
    return undefined;
  } finally {
    signal.removeEventListener("abort", withdraw);
  }
}
