import type { AccountSession } from "@codeshell/web/connection/account-session";
export * from "@codeshell/web/connection/account-session";

// Only an identified native device can share the refresh already in progress.
// Legacy cookie sessions must finish their exchange first.
export function canLoadComputers(account: AccountSession) {
  const { state } = account;
  return (
    state.kind === "signedIn" &&
    (state.online || (!!state.restoring && !account.usingCookies && !!account.gatewayIdentity()))
  );
}

export async function readComputerList(account: AccountSession, signal: AbortSignal) {
  const { state } = account;
  if (state.kind !== "signedIn" || !canLoadComputers(account)) return;
  const [list] = await Promise.all([
    account.client.request("/remote-hosts", "GET", undefined, signal),
    state.restoring ? account.check() : undefined,
  ]);
  const current = account.snapshot();
  if (
    signal.aborted ||
    current.kind !== "signedIn" ||
    !current.online ||
    current.session.session?.id !== state.session.session?.id
  )
    return;
  return list;
}
