import { DesktopHostErrors, type DesktopHostDelivery } from "./desktop-host-protocol.js";

/**
 * Only `Error.message` crosses the context bridge, so the preload writes the
 * delivery state of a failed command into the text and the window reads it
 * back here. Both sides use this file; nothing else is matched.
 */
const NOT_SENT = " was not sent: ";
const UNKNOWN = " delivery is unknown; check the session before trying again: ";

/** Session v2 input failures raised by the preload before anything is posted. */
export const SESSION_INPUT_NOT_POSTED = "Session input could not be posted to the Host";
export const SESSION_INPUT_PORT_CHANGED = "Session connection changed before send";
/** A reservation exists and no terminal receipt answers for it yet. */
export const sessionInputAwaitingConfirmation = (inputId: string): string =>
  `Session input ${inputId} is awaiting confirmation. Check its receipt.`;

export function agentDeliveryMessage(
  method: string,
  delivery: DesktopHostDelivery,
  detail: string,
): string {
  return `${method}${delivery === "not_sent" ? NOT_SENT : UNKNOWN}${detail}`;
}

const transportCodes = [DesktopHostErrors.revoked, DesktopHostErrors.reconnecting];

/**
 * Delivery state of a rejected `agent/run` for the input `inputId`, or
 * undefined when the rejection is an ordinary command error. A Host transport
 * code without a stated side is read as `unknown`, never as `not_sent`.
 */
export function readRunDelivery(error: unknown, inputId: string): DesktopHostDelivery | undefined {
  const text = typeof error === "string" ? error : (error as { message?: unknown } | null)?.message;
  const message = typeof text === "string" ? text : "";
  if (message.startsWith(`agent/run${NOT_SENT}`)) return "not_sent";
  if (message.startsWith(`agent/run${UNKNOWN}`)) return "unknown";
  if (
    message === SESSION_INPUT_NOT_POSTED ||
    message === `${SESSION_INPUT_PORT_CHANGED} (${DesktopHostErrors.revoked})`
  )
    return "not_sent";
  if (message === sessionInputAwaitingConfirmation(inputId)) return "unknown";
  return transportCodes.some((code) => message.endsWith(` (${code})`)) ? "unknown" : undefined;
}

/** Anything else, a timeout included, may have reached the session. */
export function steerWasNotSent(error: unknown): boolean {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" && message.startsWith(`agent/steer${NOT_SENT}`);
}
