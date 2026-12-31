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
  const authorized = () => {
    const current = account.snapshot();
    return (
      !signal.aborted &&
      current.kind === "signedIn" &&
      current.online &&
      current.session.session?.id === state.session.session?.id &&
      current.session.account?.id === state.session.account?.id
    );
  };
  const first = account.takeFirstDirectory();
  const load = async () => {
    if (first) {
      const value = await first;
      if (value !== undefined) return value;
      // A server that required the device join can now answer a normal read.
      if (!authorized()) return;
    }
    return account.client.request("/remote-hosts", "GET", undefined, signal);
  };
  const [list] = await Promise.all([load(), state.restoring ? account.check() : undefined]);
  return authorized() ? list : undefined;
}
