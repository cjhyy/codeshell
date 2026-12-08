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
    throw new Error("这台设备暂时无法使用系统通行密钥。");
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
      throw new Error("已取消验证，可以重试或选择其他连接方式。");
    throw new Error("系统未能完成通行密钥验证，请检查这台设备是否能使用该账号的通行密钥。");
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
  if (!opaque(bootstrap.bootstrapProof)) throw new Error("账号验证结果无效，请重试。");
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
    throw new Error("通行密钥创建请求无效，请重试。");
  const response = await ceremony(signal, () => Passkey.create(optionsJSON));
  const result = await api.request<{ verified: boolean }>(
    "/passkeys/registration/verify",
    "POST",
    { ceremonyId, response },
    signal,
  );
  if (result.verified !== true) throw new Error("通行密钥未创建，请重试。");
}

export async function claimComputer(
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
    throw new Error("这台电脑的验证请求无效，请刷新后重试。");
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
    throw new Error("验证已过期，请再点一次电脑。");
  const value = await api.request(
    "/remote-hosts/" + host.hostId + "/client-access",
    "POST",
    { client: "browser", stepUpToken: proof.stepUpToken },
    signal,
  );
  signal.throwIfAborted();
  return websiteComputerClaim(value, host);
}
