import { phoneText } from "./phone-messages";
import { NativeModules } from "react-native";
import { Passkey, type PasskeyCreateRequest, type PasskeyGetRequest } from "react-native-passkey";
import type { AccountWebClient } from "@codeshell/account-ui/account-api";
import { websiteComputerClaim, type WebsiteComputer } from "@codeshell/account-ui/website-devices";
import { ACCOUNT_ORIGIN } from "./account-client";

const opaque = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const hostname = new URL(ACCOUNT_ORIGIN).hostname;

async function ceremony<T>(signal: AbortSignal, prompt: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  if (!NativeModules.Passkey || !Passkey.isSupported())
    throw new Error(phoneText("passkeyUnsupported"));
  const cancel = () => Passkey.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const result = await prompt();
    signal.throwIfAborted();
    return result;
  } catch (cause) {
    signal.throwIfAborted();
    const code = (cause as { error?: string })?.error;
    if (code === "UserCancelled" || code === "Aborted")
      throw new Error(phoneText("verificationCancelled"));
    throw new Error(phoneText("verificationFailed"));
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

type Envelope<T> = { ceremonyId: string; optionsJSON: T };
function validChallenge(id: string, challenge: unknown) {
  return opaque(id) && typeof challenge === "string" && /^[A-Za-z0-9_-]{16,4096}$/.test(challenge);
}

export async function createFirstPasskey(
  api: AccountWebClient,
  currentPassword: string,
  signal: AbortSignal,
) {
  const bootstrap = await api.request<{ bootstrapProof: string }>(
    "/passkeys/bootstrap/password",
    "POST",
    { currentPassword },
    signal,
  );
  if (!opaque(bootstrap.bootstrapProof)) throw new Error(phoneText("invalidAccountVerification"));
  const { ceremonyId, optionsJSON } = await api.request<Envelope<PasskeyCreateRequest>>(
    "/passkeys/registration/options",
    "POST",
    { name: "CodeShell 手机", bootstrapProof: bootstrap.bootstrapProof },
    signal,
  );
  if (
    !validChallenge(ceremonyId, optionsJSON?.challenge) ||
    optionsJSON.rp?.id !== hostname ||
    optionsJSON.authenticatorSelection?.userVerification !== "required" ||
    !optionsJSON.user?.id
  )
    throw new Error(phoneText("invalidPasskeyRequest"));
  const response = await ceremony(signal, () => Passkey.create(optionsJSON));
  const result = await api.request<{ verified: boolean }>(
    "/passkeys/registration/verify",
    "POST",
    { ceremonyId, response },
    signal,
  );
  if (result.verified !== true) throw new Error(phoneText("passkeyNotCreatedTryAgain"));
}

export async function verifyComputer(
  api: AccountWebClient,
  host: WebsiteComputer,
  signal: AbortSignal,
) {
  const { ceremonyId, optionsJSON } = await api.request<Envelope<PasskeyGetRequest>>(
    "/passkeys/authentication/options",
    "POST",
    { purpose: "remote-access", target: host.hostId },
    signal,
  );
  if (
    !validChallenge(ceremonyId, optionsJSON?.challenge) ||
    optionsJSON.rpId !== hostname ||
    optionsJSON.userVerification !== "required"
  )
    throw new Error(phoneText("invalidVerificationRequest"));
  const response = await ceremony(signal, () => Passkey.get(optionsJSON));
  const proof = await api.request<{ stepUpToken: string; expiresAt: number }>(
    "/passkeys/authentication/verify",
    "POST",
    { ceremonyId, response },
    signal,
  );
  if (
    !opaque(proof.stepUpToken) ||
    !Number.isSafeInteger(proof.expiresAt) ||
    proof.expiresAt <= Date.now()
  )
    throw new Error(phoneText("verificationExpired"));
  return proof.stepUpToken;
}
export async function claimComputer(
  api: AccountWebClient,
  host: WebsiteComputer,
  signal: AbortSignal,
) {
  const proof = { stepUpToken: await verifyComputer(api, host, signal) };
  const value = await api.request(
    "/remote-hosts/" + host.hostId + "/client-access",
    "POST",
    { client: "browser", stepUpToken: proof.stepUpToken },
    signal,
  );
  signal.throwIfAborted();
  return websiteComputerClaim(value, host);
}
