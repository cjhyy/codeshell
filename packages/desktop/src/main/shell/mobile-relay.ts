import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import type { CallShellBusiness } from "../../shared/shell-business-contracts.js";
import type { OrchestratorCtx } from "../mobile-remote/handle-client-event.js";

const method = "session-v2/sessions/bots";
type Proof = Parameters<NonNullable<OrchestratorCtx["verifyRelay"]>>[0];

/**
 * Whether a phone may see and answer this request of a member in its lead's
 * chat. The Host decides from the run that raised the request: an assignment of
 * that lead. Anything it cannot prove stays in the member's own chat.
 */
export async function verifyMobileRelay(
  callBusiness: CallShellBusiness,
  { deviceId, viewerId, sessionId, requestId, relay, signal }: Proof,
): Promise<boolean> {
  const { teamId, ...lead } = relay;
  const reply = await callBusiness(
    "mobile/sessionV2Read",
    {
      ...{ deviceId, viewerId, sessionVersion: 3 as const, method },
      params: { kind: "group", ...lead, relayFor: { teamId, sessionId, requestId } },
    },
    signal,
  );
  if ("error" in reply) return false;
  const result = sessionV3[method].result.safeParse(reply.result);
  return (
    result.success &&
    result.data.kind === "group" &&
    result.data.group?.leadOnly === true &&
    result.data.teamId === teamId &&
    result.data.sessionId === lead.sessionId &&
    result.data.projectId === lead.projectId &&
    result.data.hostId === lead.hostId
  );
}

/** A replay to the lead's chat leaves out what could not be answered from there. */
export async function relayableLines(
  lines: readonly string[],
  verify: (requestId: string) => Promise<boolean>,
): Promise<string[]> {
  const allowed = await Promise.all(
    lines.map((line) => verify(JSON.parse(line).params.requestId).catch(() => false)),
  );
  return lines.filter((_, index) => allowed[index]);
}
