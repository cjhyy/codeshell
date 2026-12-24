import type { ExternalPromptOrigin } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type { PendingMobileApprovals } from "@cjhyy/code-shell-server/mobile-remote";
import type { CallShellBusiness } from "./shell-business-contracts.js";
import type { ExternalApprovalEvent } from "../main/external-runtime-approvals.js";

type Route = NonNullable<ReturnType<PendingMobileApprovals["find"]>>;
type NativeApprovalRead =
  | { scope: "session"; sessionId: string }
  | { scope: "mimi" }
  | { scope: "window"; owner: number };
export interface PendingApprovalOperations {
  /** Without sessionIds: every session that still waits for a person. */
  "approvals/pendingSessions": { input: { sessionIds?: string[] }; result: string[] };
  "approvals/replay": { input: NativeApprovalRead; result: string[] };
  "approvals/find": { input: { sessionId: string; requestId: string }; result: Route | undefined };
  "approvals/resolve": {
    input: Partial<Route> & { requestId: string; owner?: number };
    result: void;
  };
  "approvals/forget": { input: { sessionId: string }; result: void };
  /** An external runtime's prompt appeared or ended; Main reports it, the Host keeps and records it. */
  "approvals/external": { input: ExternalDecisionChange; result: void };
}
export type ExternalDecisionChange =
  | {
      type: "requested";
      origin?: ExternalPromptOrigin;
      expiresAt?: number;
      sessionId: string;
      requestId: string;
      toolName: string;
      /** What is asked, as the prompt shows it. */
      action: string;
      risk?: "low" | "medium" | "high";
      /** Present for a question; it is the item of the tool call that asked it. */
      question?: { toolCallId?: string };
    }
  | {
      type: "resolved";
      origin?: ExternalPromptOrigin;
      sessionId: string;
      requestId: string;
      decision: "approved" | "denied" | "expired" | "cancelled";
      surface?: "desktop" | "mobile" | "im";
    };
type MaybeAsync<F extends (...args: never[]) => unknown> = (
  ...args: Parameters<F>
) => ReturnType<F> | Promise<ReturnType<F>>;
export interface MobileApprovalAccess {
  pendingSessions?: MaybeAsync<PendingMobileApprovals["pendingSessions"]>;
  find: MaybeAsync<PendingMobileApprovals["find"]>;
  resolve(
    requestId: string,
    route: Partial<Route>,
    caller?: { owner: number; signal: AbortSignal },
  ): void | Promise<void>;
  forgetSession: MaybeAsync<PendingMobileApprovals["forgetSession"]>;
  replayLines: MaybeAsync<PendingMobileApprovals["replayLines"]>;
}
const SURFACES = { desktop: "desktop", phone: "mobile", im: "im" } as const;

/** Main's external approval router, reported to the Host's one set of waiting requests. */
export function externalDecisionMirror(
  call: CallShellBusiness,
  failed: (error: unknown) => void = () => {},
) {
  return (event: ExternalApprovalEvent): void => {
    const { sessionId, requestId } = event;
    let change: ExternalDecisionChange;
    if (event.type === "requested") {
      const { toolName, riskLevel, description, args } = event.request;
      const toolCallId = (args as { toolCallId?: unknown } | undefined)?.toolCallId;
      change = {
        type: "requested",
        ...(event.origin && { origin: event.origin, expiresAt: event.expiresAt }),
        sessionId,
        requestId,
        toolName,
        action: typeof description === "string" && description ? description : toolName,
        ...(riskLevel ? { risk: riskLevel } : {}),
        ...(toolName === "__ask_user__"
          ? { question: typeof toolCallId === "string" ? { toolCallId } : {} }
          : {}),
      };
    } else
      change = {
        type: "resolved",
        ...(event.origin && { origin: event.origin }),
        sessionId,
        requestId,
        decision:
          event.cause === "timed_out"
            ? "expired"
            : event.cause === "cancelled"
              ? "cancelled"
              : event.approved
                ? "approved"
                : "denied",
        ...(event.via ? { surface: SURFACES[event.via] } : {}),
      };
    // The record follows the prompt; it never holds up or changes its answer.
    void Promise.resolve()
      .then(() => call("approvals/external", change))
      .catch(failed);
  };
}
export function nativePendingApprovals(call: CallShellBusiness) {
  return {
    pendingSessions: (sessionIds?: string[]) =>
      call("approvals/pendingSessions", sessionIds ? { sessionIds } : {}),
    find: (sessionId: string, requestId: string) =>
      call("approvals/find", { sessionId, requestId }),
    resolve: (
      requestId: string,
      route: Partial<Route>,
      caller?: { owner: number; signal: AbortSignal },
    ) =>
      call(
        "approvals/resolve",
        { ...route, requestId, ...(caller ? { owner: caller.owner } : {}) },
        caller?.signal,
      ),
    forgetSession: (sessionId: string) => call("approvals/forget", { sessionId }),
    replayLines: (sessionId: string) => call("approvals/replay", { scope: "session", sessionId }),
    replayForMimi: () => call("approvals/replay", { scope: "mimi" }),
    replayForWindow: (owner: number, signal: AbortSignal) =>
      call("approvals/replay", { scope: "window", owner }, signal),
  };
}
