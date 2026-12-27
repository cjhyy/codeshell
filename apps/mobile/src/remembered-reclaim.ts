/**
 * Platform-free decisions for re-claiming an account computer with the
 * passcode the user chose to remember. Kept free of React Native imports so
 * the classification can be unit tested.
 */
import { AccountWebError } from "@codeshell/account-ui/account-api";
import type { WebsiteComputer } from "@codeshell/account-ui/website-devices";
import type { AccountRelayRecovery } from "@codeshell/web/lib/platform";
import type { HostTarget } from "./host-target";
import { RelayClaimError } from "./relay-session";

export type RememberedComputer = Pick<
  WebsiteComputer,
  "hostId" | "environmentId" | "publicOrigin"
> & {
  passcode: string;
};

export type ReclaimFailure = Exclude<AccountRelayRecovery, { outcome: "recovered" }>;

export function matchesComputer(saved: RememberedComputer | undefined, host: WebsiteComputer) {
  return (
    saved?.hostId === host.hostId &&
    saved.environmentId === host.environmentId &&
    saved.publicOrigin === host.publicOrigin
  );
}

/**
 * Whether a remembered passcode belongs to the computer a relay connection
 * targets. Cookie relay targets carry the environment; native link targets
 * only know the computer origin, so the computer list check confirms the rest.
 */
export function rememberedForTarget(
  saved: RememberedComputer | undefined,
  target: HostTarget,
): boolean {
  if (!saved || saved.publicOrigin !== target.origin) return false;
  if (target.relay) return saved.environmentId === target.relay.environmentId;
  return !!target.accountRelay;
}

/** Errors that say the computer, relay or network is not ready yet. */
const TRANSIENT_CODES = new Set([
  "computer_passcode_off",
  "computer_passcode_wait",
  "computer_offline",
  "relay_unavailable",
]);
const REJECTED_CODES = new Set(["computer_passcode_incorrect", "invalid_computer_passcode"]);

/** Classify why a passcode re-claim failed: retry later, or ask the user. */
export function classifyReclaimFailure(cause: unknown): ReclaimFailure {
  if (cause instanceof AccountWebError) {
    const code = cause.code ?? "";
    if (REJECTED_CODES.has(code)) return { outcome: "rejected", reason: code };
    if (TRANSIENT_CODES.has(code)) return { outcome: "transient", reason: code };
    if (cause.status === 401) return { outcome: "rejected", reason: "account_signed_out" };
    // Status 0 is a network failure or an account state change mid-request.
    if (cause.status === 0 || cause.status === 429 || cause.status >= 500)
      return { outcome: "transient", reason: code || `account_status_${cause.status}` };
    return { outcome: "rejected", reason: code || `account_status_${cause.status}` };
  }
  if (cause instanceof RelayClaimError) {
    if (cause.removed) return { outcome: "rejected", reason: "phone_removed" };
    if (cause.status === undefined) return { outcome: "rejected", reason: "claim_invalid" };
    if (cause.status === 0 || cause.status === 429 || cause.status >= 500)
      return { outcome: "transient", reason: `claim_status_${cause.status}` };
    return { outcome: "rejected", reason: `claim_status_${cause.status}` };
  }
  // fetch reports an unreachable network as a TypeError.
  if (cause instanceof TypeError) return { outcome: "transient", reason: "network" };
  return { outcome: "rejected", reason: "invalid_response" };
}

/**
 * A remembered passcode is deleted only when the relay definitively says it is
 * wrong, or when this phone was deleted on the computer. `computer_passcode_off`
 * happens while the relay restarts or the computer has not re-registered its
 * passcode yet, so it must survive.
 */
export function forgetsRememberedPasscode(cause: unknown): boolean {
  if (cause instanceof RelayClaimError) return cause.removed;
  return cause instanceof AccountWebError && cause.code === "computer_passcode_incorrect";
}

export interface ReclaimSteps {
  /** The signed-in account id, or undefined when signed out. */
  accountId(signal: AbortSignal): Promise<string | undefined>;
  readRemembered(accountId: string): Promise<RememberedComputer | undefined>;
  forget(accountId: string, hostId: string): Promise<unknown>;
  listComputers(signal: AbortSignal): Promise<WebsiteComputer[]>;
  claimWithPasscode(host: WebsiteComputer, passcode: string, signal: AbortSignal): Promise<string>;
  claimRelay(host: WebsiteComputer, claimUrl: string, signal: AbortSignal): Promise<void>;
}

/**
 * Re-claim the target computer with its remembered passcode. Abort rethrows.
 * `removed`: this phone was deleted on the computer, so only forget the passcode.
 */
export async function reclaimRememberedComputer(
  target: HostTarget,
  steps: ReclaimSteps,
  signal: AbortSignal,
  removed = false,
): Promise<AccountRelayRecovery> {
  type Step<T> = { value: T } | { failure: ReclaimFailure };
  const step = async <T>(run: () => Promise<T>): Promise<Step<T>> => {
    try {
      const value = await run();
      signal.throwIfAborted();
      return { value };
    } catch (cause) {
      signal.throwIfAborted();
      return { failure: classifyReclaimFailure(cause) };
    }
  };

  const account = await step(() => steps.accountId(signal));
  if ("failure" in account) return account.failure;
  const accountId = account.value;
  if (!accountId) return { outcome: "rejected", reason: "account_signed_out" };
  const read = await step(() => steps.readRemembered(accountId));
  if ("failure" in read) return { outcome: "transient", reason: "keychain_unavailable" };
  const remembered = read.value;
  if (!remembered) return { outcome: "rejected", reason: "no_remembered_passcode" };
  if (!rememberedForTarget(remembered, target))
    return { outcome: "rejected", reason: "computer_mismatch" };
  if (removed) {
    const forgotten = await step(() => steps.forget(accountId, remembered.hostId));
    if ("failure" in forgotten) return { outcome: "transient", reason: "keychain_unavailable" };
    return { outcome: "rejected", reason: "phone_removed" };
  }
  const hosts = await step(() => steps.listComputers(signal));
  if ("failure" in hosts) return hosts.failure;
  const listed = hosts.value.find((item) => item.hostId === remembered.hostId);
  if (!listed) return { outcome: "rejected", reason: "computer_removed" };
  if (!matchesComputer(remembered, listed))
    return { outcome: "rejected", reason: "computer_mismatch" };
  if (listed.revoked) return { outcome: "rejected", reason: "computer_revoked" };
  if (!listed.online) return { outcome: "transient", reason: "computer_offline" };
  const claim = await step(() => steps.claimWithPasscode(listed, remembered.passcode, signal));
  if ("failure" in claim) return claim.failure;
  const claimed = await step(() => steps.claimRelay(listed, claim.value, signal));
  if ("failure" in claimed) return claimed.failure;
  return { outcome: "recovered" };
}
