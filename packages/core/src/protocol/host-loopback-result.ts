import type { ApprovalResult } from "../types.js";
import type { InjectCredentialFn } from "../tool-system/context.js";
import type {
  AgentPanelDescriptor,
  AgentPanelToolDescriptor,
  PanelDiscoveryResult,
  PanelInvokeResult,
  PanelOpenResult,
} from "../tool-system/panel-bridge.js";

type HostLoopbackOutcome = { ok: true; value: unknown } | HostLoopbackFailureOutcome;

interface HostLoopbackFailureOutcome {
  ok: false;
  failure: HostLoopbackFailure;
  detail: string;
}

/** Terminal classification of a Host request that did not return a result. */
export type HostLoopbackFailure =
  | "denied"
  | "cancelled"
  | "session_closed"
  | "owner_lost"
  | "timed_out"
  /** The host does not provide this capability (e.g. headless serve has no browser). */
  | "unsupported"
  /** The host replied, but with something that wasn't parseable JSON. */
  | "malformed";

/**
 * Sentinel a cancel/close path hands to an INTERNAL pending entry's resolver.
 * Real approvals settle as `{approved:false}` (a denial); internal host requests
 * must not reuse that shape, or "the user stopped the turn" reads as "the user
 * refused the operation". Carries the reason so the bridge can classify it.
 */
interface InternalPendingCancellation {
  readonly __internalCancelled: true;
  readonly failure: HostLoopbackFailure;
  readonly reason: string;
}

export function internalCancellation(
  failure: HostLoopbackFailure,
  reason: string,
): InternalPendingCancellation {
  return { __internalCancelled: true, failure, reason };
}

export function asInternalCancellation(value: unknown): InternalPendingCancellation | undefined {
  return value &&
    typeof value === "object" &&
    (value as { __internalCancelled?: unknown }).__internalCancelled === true
    ? (value as InternalPendingCancellation)
    : undefined;
}

/** Human-facing tail appended to a host-loopback failure detail. */
const HOST_LOOPBACK_FAILURE_DETAIL: Record<HostLoopbackFailure, string> = {
  denied: "declined by the user",
  cancelled: "cancelled because the turn was stopped",
  session_closed: "cancelled because the session closed",
  owner_lost: "unavailable because the approving client disconnected",
  timed_out: "timed out waiting for the host",
  unsupported: "is not supported by this host",
  malformed: "returned a malformed result",
};

export function hostLoopbackFailure(
  label: string,
  failure: HostLoopbackFailure,
): HostLoopbackFailureOutcome {
  return { ok: false, failure, detail: `${label} ${HOST_LOOPBACK_FAILURE_DETAIL[failure]}` };
}

/** Keep model-facing failure text within the Panel tool's output budget. */
const MAX_HOST_LOOPBACK_DETAIL_CHARS = 500;

function boundedHostDetail(text: string): string {
  const oneLine = text.replace(/\s+/gu, " ").trim();
  return oneLine.length <= MAX_HOST_LOOPBACK_DETAIL_CHARS
    ? oneLine
    : `${oneLine.slice(0, MAX_HOST_LOOPBACK_DETAIL_CHARS)}…`;
}

/** Recover a known failure before a Panel caller falls back to a malformed result. */
function hostLoopbackDetail(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const candidate = result as { failure?: unknown; error?: unknown; detail?: unknown };
  // Desktop Panel replies carry detail. Protocol failures use error and a classification.
  if (typeof candidate.error === "string" && candidate.error) {
    return boundedHostDetail(candidate.error);
  }
  if (typeof candidate.detail === "string" && candidate.detail) {
    return boundedHostDetail(candidate.detail);
  }
  // Render recognized classifications through the protocol's fixed wording.
  if (typeof candidate.failure === "string") {
    return HOST_LOOPBACK_FAILURE_DETAIL[candidate.failure as HostLoopbackFailure];
  }
  return undefined;
}

/**
 * Normalize what a host-loopback resolver received into either the parsed host
 * payload or a classified failure. Shared by all four bridges so their terminal
 * semantics can't drift apart.
 *
 * Accepts `{approved:true, answer:<json>}` (the ApprovalResult shape main replies
 * with), a bare JSON string, or an InternalPendingCancellation sentinel.
 */
export function parseHostLoopbackDecision(decision: unknown, label: string): HostLoopbackOutcome {
  const cancelled = asInternalCancellation(decision);
  if (cancelled) {
    return hostLoopbackFailure(label, cancelled.failure);
  }
  let raw: string | undefined;
  if (decision && typeof decision === "object" && "approved" in decision) {
    const result = decision as ApprovalResult;
    raw = result.approved ? result.answer : undefined;
  } else if (typeof decision === "string") {
    raw = decision;
  }
  if (raw === undefined) return hostLoopbackFailure(label, "denied");
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    // The host answered but garbled it. That is NOT a denial — blaming the user
    // for a host serialization bug sends the model looking in the wrong place.
    return hostLoopbackFailure(label, "malformed");
  }
}

/** Browser and Panel use different keys for a classified failure on the same loopback. */
export function hostLoopbackResult(outcome: HostLoopbackOutcome, detailKey: "detail" | "error") {
  return outcome.ok
    ? outcome.value
    : { ok: false, failure: outcome.failure, [detailKey]: outcome.detail };
}

/** Credential injection exposes only the error text in its legacy failure result. */
export function credentialLoopbackResult(
  outcome: HostLoopbackOutcome,
): Awaited<ReturnType<InjectCredentialFn>> {
  if (!outcome.ok) return { ok: false, error: outcome.detail };
  return outcome.value as Awaited<ReturnType<InjectCredentialFn>>;
}

/** Workspace and generic Host actions require a successful object reply. */
export function settleObjectHostReply(outcome: HostLoopbackOutcome, label: string): object {
  if (!outcome.ok) throw new Error(outcome.detail);
  const parsed = outcome.value as { ok?: unknown; error?: unknown } | null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(hostLoopbackFailure(label, "malformed").detail);
  }
  if ("ok" in parsed && parsed.ok === false) {
    throw new Error(typeof parsed.error === "string" ? parsed.error : `${label} failed`);
  }
  return parsed;
}

interface PanelDiscoveryItems {
  panels: AgentPanelDescriptor;
  tools: AgentPanelToolDescriptor;
}

export function panelDiscoveryResult<K extends keyof PanelDiscoveryItems>(
  reply: unknown,
  key: K,
): PanelDiscoveryResult<PanelDiscoveryItems[K]> {
  const result = reply as ({ ok?: boolean } & Partial<Record<K, unknown>>) | null;
  const items = result?.[key];
  if (result?.ok === true && Array.isArray(items)) return { items };
  // The Panel tool distinguishes failed discovery from a successful empty list.
  const fallback = key === "panels" ? "panel list failed" : "panel tools query failed";
  return { items: [], failed: hostLoopbackDetail(reply) ?? fallback };
}

export function panelOpenResult(reply: unknown, panelId: string): PanelOpenResult {
  const result = reply as PanelOpenResult | null;
  if (result?.ok === true && result.panelId) return result;
  return {
    ok: false,
    panelId: result?.panelId ?? panelId,
    detail: hostLoopbackDetail(reply) ?? "panel host returned a malformed result",
  };
}

export function panelInvokeResult(
  reply: unknown,
  panelId: string,
  toolName: string,
): PanelInvokeResult {
  const result = reply as PanelInvokeResult | null;
  if (result?.ok === true && result.panelId && result.toolName) return result;
  return {
    ok: false,
    panelId: result?.panelId ?? panelId,
    toolName: result?.toolName ?? toolName,
    detail: hostLoopbackDetail(reply) ?? "panel host returned a malformed result",
  };
}
