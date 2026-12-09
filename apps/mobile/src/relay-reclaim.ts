import type { AccountWebClient } from "@codeshell/account-ui/account-api";
import {
  parseWebsiteComputers,
  websiteComputerClaim,
  type WebsiteComputer,
} from "@codeshell/account-ui/website-devices";
import { ACCOUNT_ORIGIN, mobileAccountClient } from "./account-client";
import { claimNativeRelay } from "./relay-session";
import { matchesComputer, readRememberedComputers } from "./remembered-computer";
import type { HostTarget } from "./host-target";

/** Exchange a computer passcode for a one-use claim link to that computer. */
export async function claimComputerWithPasscode(
  api: AccountWebClient,
  host: WebsiteComputer,
  passcode: string,
  signal: AbortSignal,
): Promise<string> {
  return websiteComputerClaim(
    await api.request(
      "/remote-hosts/" + host.hostId + "/passcode-access",
      "POST",
      { passcode },
      signal,
    ),
    host,
  );
}

/**
 * When the relay authorization for an account computer ends, re-claim it with
 * the passcode the user chose to remember in the keychain — the same requests
 * the computer list makes for "remembered" reconnects. Resolves false when
 * nothing is remembered for this computer, so the re-verification screen shows.
 */
export function rememberedComputerRecovery(
  target: HostTarget,
  relayFetch: (origin: string) => typeof fetch,
): ((signal: AbortSignal) => Promise<boolean>) | undefined {
  const relay = target.relay;
  if (!relay) return;
  return async (signal) => {
    const api = mobileAccountClient();
    const session = await api.restoreSession();
    signal.throwIfAborted();
    api.setSession(session);
    const accountId = session.account?.id;
    if (!session.authenticated || !accountId) return false;
    const saved = await readRememberedComputers(ACCOUNT_ORIGIN, accountId);
    const remembered = saved.find(
      (item) => item.publicOrigin === target.origin && item.environmentId === relay.environmentId,
    );
    if (!remembered) return false;
    const hosts = parseWebsiteComputers(
      await api.request("/remote-hosts", "GET", undefined, signal),
      ACCOUNT_ORIGIN,
    );
    const host = hosts.find(
      (item) => !item.revoked && item.online && matchesComputer(remembered, item),
    );
    if (!host) return false;
    const uri = await claimComputerWithPasscode(api, host, remembered.passcode, signal);
    signal.throwIfAborted();
    await claimNativeRelay(host, uri, relayFetch(host.publicOrigin), signal);
    return true;
  };
}
