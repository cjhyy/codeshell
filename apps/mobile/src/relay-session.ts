import { phoneText } from "./phone-messages";
import type { WebsiteComputer } from "@codeshell/account-ui/website-devices";
import type { HostTarget } from "./host-target";

function shortLived(expiry: unknown): boolean {
  const now = Date.now();
  return (
    typeof expiry === "number" &&
    Number.isSafeInteger(expiry) &&
    expiry > now &&
    expiry <= now + 630_000
  );
}

/** A relay claim failed; `status` is the HTTP status, absent for an invalid answer. */
export class RelayClaimError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Claim the selected computer using only host-only HttpOnly cookies. */
export async function claimNativeRelay(
  host: WebsiteComputer,
  claimUrl: string,
  request: typeof fetch,
  signal: AbortSignal,
): Promise<HostTarget> {
  const ticket = new URL(claimUrl);
  const opaque = (value: unknown): value is string =>
    typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
  if (
    ticket.protocol !== "https:" ||
    ticket.href !== host.publicOrigin + "/__relay/claim" + ticket.hash ||
    !opaque(ticket.hash.slice(1))
  )
    throw new RelayClaimError(phoneText("invalidComputerAccessLink"));
  const post = async (path: string, body: object) => {
    const response = await request(path, {
      method: "POST",
      credentials: "include",
      redirect: "error",
      signal,
      headers: { "Content-Type": "application/json", Origin: host.publicOrigin },
      body: JSON.stringify(body),
    });
    if (!response.ok)
      throw new RelayClaimError(phoneText("computerAccessExpired"), response.status);
    return response.json();
  };
  const claim = await post("/__relay/claim", { ticket: ticket.hash.slice(1), delivery: "cookie" });
  if (!opaque(claim?.handoff) || !shortLived(claim.expiresAt))
    throw new RelayClaimError(phoneText("invalidComputerGrant"));
  const grant = await post("/api/v1/relay/session", { handoff: claim.handoff });
  if (
    grant?.hostId !== host.hostId ||
    grant?.environmentId !== host.environmentId ||
    !opaque(grant.secretHash) ||
    typeof grant.deviceId !== "string" ||
    !grant.deviceId ||
    !shortLived(grant.expiresAt)
  )
    throw new RelayClaimError(phoneText("wrongComputerGrant"));
  return {
    origin: host.publicOrigin,
    relay: { name: host.name, environmentId: host.environmentId },
  };
}
