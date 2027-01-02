/** A response always targets the displayed prompt, never the current selection.
 * Only the Host can decide whether its producer and the caller are still valid. */
export interface ApprovalRoute {
  requestId: string;
  roomId?: string;
  sessionId?: string;
  connectionId?: string;
  generation?: number;
}

export function approvalRouteKey(route: ApprovalRoute): string {
  if (route.roomId !== undefined) return JSON.stringify(["room", route.roomId, route.requestId]);
  return JSON.stringify([
    route.sessionId ?? null,
    route.connectionId ?? null,
    route.generation ?? null,
    route.requestId,
  ]);
}

export function approvalMatchesRoute(approval: ApprovalRoute, route: ApprovalRoute): boolean {
  if (approval.roomId !== route.roomId) return false;
  if (
    (approval.connectionId !== undefined || approval.generation !== undefined) &&
    (route.sessionId !== approval.sessionId ||
      route.connectionId !== approval.connectionId ||
      route.generation !== approval.generation)
  )
    return false;
  return (
    approval.requestId === route.requestId &&
    (route.sessionId === undefined || approval.sessionId === route.sessionId) &&
    (route.connectionId === undefined || approval.connectionId === route.connectionId) &&
    (route.generation === undefined || approval.generation === route.generation)
  );
}

export interface SessionApprovalAnswer {
  approved: boolean;
  answer?: string;
  reason?: string;
  scope?: "once" | "session" | "project";
  pathScope?: "file" | "dir" | "tool";
}

/** Encode the same decision for the authenticated transport. No retries, no
 * authority fields from the card, and no remembered scope on a denial. */
export function sessionApproval(prompt: ApprovalRoute, choice: SessionApprovalAnswer | "keepWaiting") {
  const { sessionId, requestId, connectionId, generation } = prompt;
  const route = {
    ...(sessionId !== undefined && { sessionId }),
    ...(connectionId !== undefined && { connectionId }),
    ...(generation !== undefined && { generation }),
  };
  const decision = choice === "keepWaiting" ? undefined : choice.approved === true
    ? {
        approved: true as const,
        ...(choice.answer !== undefined && { answer: choice.answer }),
        ...(choice.scope && { scope: choice.scope }),
        ...(choice.pathScope && { pathScope: choice.pathScope }),
      }
    : { approved: false as const, ...(choice.reason !== undefined && { reason: choice.reason }) };
  return {
    worker(): Record<string, unknown> {
      const address = { ...route, requestId };
      if (!decision) return address;
      if (!decision.approved) return { ...address, decision };
      const { scope, pathScope, ...once } = decision;
      return {
        ...address,
        decision: !scope || scope === "once" ? once : {
          ...once, always: true, scope, ...(pathScope && pathScope !== "tool" && { pathScope }),
        },
      };
    },
    paired() {
      const address = { ...route, approvalId: requestId };
      if (!decision) return { ...address, type: "approval.keepWaiting" as const };
      const { approved, ...fields } = decision;
      return {
        ...address, type: "approval.respond" as const,
        decision: approved ? "approve" as const : "reject" as const, ...fields,
      };
    },
    local() {
      if (!decision) throw new Error("This prompt does not support extending the deadline");
      return { requestId, ...decision };
    },
  };
}
