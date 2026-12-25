import type { AccountWebClient } from "@codeshell/account-ui/account-api";
import {
  parseWebsiteComputers,
  websiteComputerClaim,
  type WebsiteComputer,
} from "@codeshell/account-ui/website-devices";
import { ACCOUNT_ORIGIN } from "./account-client";
import { mobileAccount } from "./mobile-account";
import { claimNativeRelay } from "./relay-session";
import { readRememberedComputers } from "./remembered-computer";
import { reclaimRememberedComputer, rememberedForTarget } from "./remembered-reclaim";
import type { HostTarget } from "./host-target";
import type { AccountRelayRecovery } from "@codeshell/web/lib/platform";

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
 * the computer list makes for "remembered" reconnects. Works for cookie relay
 * targets and for native link targets of the same computer; `onRecovered` runs
 * after the new cookie grant is in place (a native link switches to it).
 * Transient outcomes keep the connection retrying; rejections ask the user.
 */
export function rememberedComputerRecovery(
  target: HostTarget,
  relayFetch: (origin: string) => typeof fetch,
  onRecovered?: () => void,
): ((signal: AbortSignal) => Promise<AccountRelayRecovery>) | undefined {
  if (!target.relay && !target.accountRelay) return;
  return async (signal) => {
    const api = mobileAccount.client;
    const result = await reclaimRememberedComputer(
      target,
      {
        async accountId() {
          // The first sign that this phone was removed is often its relay ending.
          await mobileAccount.check();
          const { state } = mobileAccount;
          if (state.kind !== "signedIn") return undefined;
          if (!state.online) throw new Error("account service unavailable");
          return state.session.account!.id;
        },
        readRemembered: async (accountId) =>
          (await readRememberedComputers(ACCOUNT_ORIGIN, accountId)).find((item) =>
            rememberedForTarget(item, target),
          ),
        listComputers: async (stepSignal) =>
          parseWebsiteComputers(
            await api.request("/remote-hosts", "GET", undefined, stepSignal),
            ACCOUNT_ORIGIN,
          ),
        claimWithPasscode: (host, passcode, stepSignal) =>
          claimComputerWithPasscode(api, host, passcode, stepSignal),
        claimRelay: async (host, claimUrl, stepSignal) => {
          await claimNativeRelay(host, claimUrl, relayFetch(host.publicOrigin), stepSignal);
        },
      },
      signal,
    );
    if (result.outcome === "recovered") onRecovered?.();
    return result;
  };
}
