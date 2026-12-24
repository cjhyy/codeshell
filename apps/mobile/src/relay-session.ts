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
  if (
    ticket.protocol !== "https:" ||
    ticket.href !== host.publicOrigin + "/__relay/claim" + ticket.hash ||
    !opaque(ticket.hash.slice(1))
  )
    throw new RelayClaimError(phoneText("invalidComputerAccessLink"));
  const post = relayPost(host, request, signal);
  const claim = await post("/__relay/claim", { ticket: ticket.hash.slice(1), delivery: "cookie" });
  return exchange(host, claim, post);
}

/**
 * Continue the authorization whose cookies this phone still holds, as a
 * running connection does. `undefined` when it is refused or not a grant for
 * this computer: the caller then claims it anew. Anything that may pass, such
 * as a computer that is restarting, fails instead: a new claim is a new identity.
 */
export async function resumeNativeRelay(
  host: WebsiteComputer,
  request: typeof fetch,
  signal: AbortSignal,
): Promise<HostTarget | undefined> {
  const post = relayPost(host, request, signal);
  try {
    return await exchange(host, await post("/__relay/session/resume", {}), post);
  } catch (error) {
    signal.throwIfAborted();
    // fetch reports an unreachable network as a TypeError.
    const status = error instanceof RelayClaimError ? (error.status ?? 0) : 0;
    if (error instanceof TypeError || status === 429 || status >= 500) throw error;
    return undefined;
  }
}

const opaque = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

function relayPost(host: WebsiteComputer, request: typeof fetch, signal: AbortSignal) {
  return async (path: string, body: object) => {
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
}

async function exchange(
  host: WebsiteComputer,
  claim: { handoff?: unknown; expiresAt?: unknown } | null,
  post: ReturnType<typeof relayPost>,
): Promise<HostTarget> {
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
