import { phoneText } from "./phone-messages";
import {
  parseAccountSession,
  type AccountWebClient,
  type AccountWebSession,
} from "@codeshell/account-ui/account-api";
import {
  detectWebsiteCloud,
  matchesWebsiteTarget,
  parseWebsiteCloudSession,
} from "@codeshell/account-ui/website-cloud";
import { parseSnapshot } from "@codeshell/account-ui/project-snapshot";
import { ACCOUNT_ORIGIN, cloudFetch, mobileCookieLock } from "./account-client";

/** Issue the project-list read under one account and one verified cloud installation. */
export async function listCloudProjects(
  api: AccountWebClient,
  owner: AccountWebSession,
  signal: AbortSignal,
) {
  const target = owner.cloudTarget;
  const capability = await detectWebsiteCloud(
    cloudFetch,
    AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  );
  if (
    !target ||
    !owner.account ||
    !owner.session ||
    !capability ||
    !matchesWebsiteTarget(capability, target, ACCOUNT_ORIGIN)
  )
    throw new Error(phoneText("wrongCloudEnvironment"));
  const accountId = owner.account.id;
  const ticket = await api.request<{
    ticket: string;
    expiresAt: number;
    cloudOrigin: string;
    accountOrigin: string;
    installationId: string;
  }>("/cloud-tickets", "POST", {}, signal);
  if (
    !/^[A-Za-z0-9_-]{43}$/.test(ticket?.ticket) ||
    !Number.isSafeInteger(ticket.expiresAt) ||
    ticket.expiresAt <= Date.now() ||
    ticket.expiresAt > Date.now() + 61000 ||
    ticket.cloudOrigin !== target.cloudOrigin ||
    ticket.accountOrigin !== target.accountOrigin ||
    ticket.installationId !== target.installationId
  )
    throw new Error(phoneText("invalidProjectGrant"));
  return mobileCookieLock(async () => {
    signal.throwIfAborted();
    const current = parseAccountSession(await api.request("/session", "GET", undefined, signal));
    if (current.account?.id !== accountId || current.session?.id !== owner.session?.id)
      throw new Error(phoneText("accountChangedSignInAgain"));
    const previous = await cloudFetch("/api/v1/cloud-browser/status", {
      credentials: "include",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    });
    if (!previous.ok) throw new Error(phoneText("couldNotVerifyCloudAccess"));
    const previousId = (await previous.json())?.session?.id;
    const exchange = await cloudFetch("/api/v1/cloud-browser/session", {
      method: "POST",
      credentials: "include",
      signal: AbortSignal.timeout(10000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticket: ticket.ticket }),
    });
    if (!exchange.ok) throw new Error(phoneText("cloudAuthorizationFailed"));
    const grant = parseWebsiteCloudSession(await exchange.json(), target, accountId);
    try {
      const response = await cloudFetch("/api/v1/projects", {
        credentials: "include",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      });
      if (!response.ok) throw new Error(phoneText("cloudProjectsFailed"));
      return parseSnapshot(await response.json());
    } finally {
      if (previousId !== grant.id) {
        // Cookie changes in this runtime are serialized until this read finishes.
        const response = await cloudFetch("/api/v1/cloud-browser/logout", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: "{}",
          signal: AbortSignal.timeout(10000),
        });
        if (!response.ok && response.status !== 401)
          throw new Error(phoneText("cloudSignOutUnconfirmed"));
      }
    }
  });
}
