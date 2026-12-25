import {
  encodeSessionInputIntent,
  sessionInputConflict,
  sessionOperationUnsupported,
  type SessionInput,
  type SessionInputKey,
  type SessionInputReceipt,
  type SessionV3Params,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import {
  SESSION_INPUT_NOT_POSTED,
  sessionInputAwaitingConfirmation,
} from "../shared/agent-delivery.js";
import type { DesktopHostDelivery } from "../shared/desktop-host-protocol.js";
import { draftTarget } from "../main/desktop-host/work-input-fields.js";
import { sameSessionInputKey, type SessionInputAttempts } from "./session-input-attempts.js";

export class SessionInputNotSent extends Error {
  constructor(cause: unknown) {
    super(SESSION_INPUT_NOT_POSTED, { cause });
  }
}
export const inputSlot = (key: Pick<SessionInputKey, "sessionId" | "inputId">) =>
  JSON.stringify([key.sessionId, key.inputId]);
export type Attempt = Awaited<ReturnType<SessionInputAttempts["get"]>>;
type SubmitResult = SessionV3Result<"session-v2/sessions/submitInput">;
export type Lookup = SessionV3Params<"session-v2/sessions/getInputReceipt">;
export type InputRoute = {
  getInputReceipt(key: Lookup): Promise<SessionInputReceipt>;
  submitInput(input: SessionInput): Promise<SubmitResult>;
  retry?: () => boolean;
};
export function inputFailure(code: number, message: string) {
  return Object.assign(new Error(message), { code });
}
export function assertScope(expected: SessionInputKey, actual: SessionInputKey) {
  if (!sameSessionInputKey(expected, actual))
    throw inputFailure(-32010, "Session input scope changed");
}
const conflict = () =>
  inputFailure(sessionInputConflict, "Input operation conflicts with a previous submission");

// Both readers share one profile transaction. A manual retry reuses the
// original claim and digest. Failed preflight must not retire that claim.
export async function deliverSessionInput(
  attempts: SessionInputAttempts,
  prior: Attempt,
  input: SessionInput,
  route: InputRoute,
  assertCurrent: () => void,
  failure: (error: unknown, delivery: DesktopHostDelivery) => unknown,
): Promise<SubmitResult> {
  const { channel: _, input: _body, ...key } = input;
  const slot = inputSlot(key);
  const bytes = new TextEncoder().encode(encodeSessionInputIntent(input));
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const draftId = draftTarget(input.input);
  const claim = prior ? undefined : await attempts.claim(slot, { key, digest, ...(draftId && { draftId }) });
  const attempt = claim && claim.status !== "full" ? claim.attempt : prior;
  const ownsClaim = claim?.status === "claimed";
  if (attempt) assertScope(attempt.key, key);
  const legacyAttempt = attempt !== undefined && attempt.claimId === undefined;
  const digestChanged = attempt !== undefined && attempt.digest !== digest;
  if (digestChanged && !legacyAttempt) throw conflict();
  const lookupKey = { ...key, inputDigest: digest };
  const retire = async () => {
    if (attempt) await attempts.forget(slot, attempt).catch(() => {});
  };
  const settle = async (result: SubmitResult) => {
    const { receipt } = result;
    if (receipt.status === "accepted" || receipt.status === "rejected") await retire();
    else {
      if (digestChanged) throw conflict();
      throw failure(new Error(sessionInputAwaitingConfirmation(key.inputId)), "unknown");
    }
    return result;
  };

  let receipt: SessionInputReceipt;
  try {
    assertCurrent();
    receipt = await route.getInputReceipt(lookupKey);
  } catch (error) {
    if (ownsClaim) await retire();
    throw failure(error, ownsClaim ? "not_sent" : "unknown");
  }
  if (receipt.status !== "missing") return settle({ receipt });
  if (claim?.status === "full") throw new Error("Too many Session inputs await confirmation");
  if (!ownsClaim && !(prior?.claimId && !digestChanged && route.retry?.())) return settle({ receipt });
  try {
    assertCurrent();
  } catch (error) {
    if (ownsClaim) await retire();
    throw failure(error, ownsClaim ? "not_sent" : "unknown");
  }
  let result: SubmitResult;
  try {
    result = await route.submitInput(input);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (
      error instanceof SessionInputNotSent ||
      code === sessionInputConflict ||
      code === sessionOperationUnsupported
    ) {
      if (ownsClaim) await retire();
      throw failure(error, ownsClaim ? "not_sent" : "unknown");
    }
    // The Host looked: it has no record of this input. That says nothing about
    // an earlier post of the same input, whose claim therefore stays.
    const data = error && typeof error === "object" && "data" in error ? error.data : undefined;
    if (ownsClaim && (data as { delivery?: unknown } | undefined)?.delivery === "not_sent") {
      await retire();
      throw failure(error, "not_sent");
    }
    // Never read a replacement connection to settle the original operation.
    const recovered = await (async () => {
      assertCurrent();
      return route.getInputReceipt(lookupKey);
    })().catch(() => undefined);
    if (recovered?.status === "accepted" || recovered?.status === "rejected")
      return settle({ receipt: recovered });
    if (ownsClaim && code === -32602 && recovered?.status === "missing") {
      await retire();
      throw failure(error, "not_sent");
    }
    throw failure(error, "unknown");
  }
  return settle(result);
}
