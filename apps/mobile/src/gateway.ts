import { Platform } from "react-native";
import { fetch as nativeFetch } from "expo/fetch";
import { GatewayClient, GatewayError } from "@codeshell/web/connection/gateway-client";
import type { WebsiteComputer } from "@codeshell/account-ui/website-devices";
import { ACCOUNT_ORIGIN } from "./account-client";
import { mobileAccount } from "./mobile-account";
import type { HostTarget } from "./host-target";
import { phoneText, type PhoneMessageKey } from "./phone-messages";

export function gatewayNotice(reason: string): PhoneMessageKey {
  switch (reason) {
    case "upgrade_required":
      return "featureUpdateRequired";
    case "client_upgrade_required":
      return "phoneUpdateRequired";
    case "computer_reauth":
      return "computerSignInRequired";
    case "computer_offline":
      return "relayComputerOffline";
    case "confirm_required":
      return "verifyThisComputerAgain";
    case "login_expired":
      return "accountSessionExpired";
    case "device_revoked":
      return "accountPhoneRemoved";
    case "access_removed":
      return "computerAccessRemoved";
    case "busy":
      return "gatewayBusy";
    default:
      return "computerOpenFailed";
  }
}

export const gatewayEnabled =
  Platform.OS !== "web" && process.env.EXPO_PUBLIC_CODESHELL_GATEWAY_V1 === "1";
const NativeSocket = WebSocket as unknown as new (
  url: string,
  protocols: undefined,
  options: { headers: Record<string, string> },
) => WebSocket;
let active: { sessionId: string; deviceId: string; client: GatewayClient } | undefined;

function observeIdentity() {
  const current = mobileAccount.gatewayIdentity();
  if (active && (active.sessionId !== current?.sessionId || active.deviceId !== current.deviceId)) {
    active.client.close();
    active = undefined;
  }
}
let observing = false;

function connection(sessionId: string, deviceId: string) {
  const current = mobileAccount.gatewayIdentity();
  if (!gatewayEnabled || current?.sessionId !== sessionId || current.deviceId !== deviceId)
    throw Error(phoneText("relayAccessExpired"));
  if (active && active.sessionId === sessionId && active.deviceId === deviceId)
    return active.client;
  if (!observing) {
    mobileAccount.subscribe(observeIdentity);
    observing = true;
  }
  active?.client.close();
  const client = new GatewayClient({
    deviceId,
    socket: async () =>
      new NativeSocket(
        ACCOUNT_ORIGIN.replace(/^https:/, "wss:") + "/api/v1/gateway/client",
        undefined,
        {
          headers: {
            Origin: ACCOUNT_ORIGIN,
            Authorization: "Bearer " + (await mobileAccount.gatewayBearer(sessionId)),
          },
        },
      ),
    onEnd: (reason) => {
      void mobileAccount.gatewayEnded(sessionId, reason).catch(() => {});
    },
  });
  active = { sessionId, deviceId, client };
  return client;
}

async function request(sessionId: string, path: string, init?: RequestInit) {
  const url = new URL(path, ACCOUNT_ORIGIN);
  if (
    url.origin !== ACCOUNT_ORIGIN ||
    !url.pathname.startsWith("/api/v1/gateway/") ||
    url.hash ||
    url.pathname + url.search !== path
  )
    throw Error(phoneText("invalidComputerAddress"));
  const headers = new Headers();
  const incoming = new Headers(init?.headers);
  for (const key of [
    "content-type",
    "content-range",
    "x-content-sha256",
    "range",
    "x-codeshell-workspace",
    "x-codeshell-channel",
  ]) {
    const v = incoming.get(key);
    if (v !== null) headers.set(key, v);
  }
  headers.set("Origin", ACCOUNT_ORIGIN);
  headers.set("Authorization", "Bearer " + (await mobileAccount.gatewayBearer(sessionId)));
  return nativeFetch(url.href, {
    method: init?.method,
    body: init?.body,
    headers,
    signal: init?.signal,
    credentials: "omit",
    redirect: "error",
  }) as unknown as Promise<Response>;
}

export async function selectGatewayComputer(
  host: WebsiteComputer,
  signal: AbortSignal,
  method: "probe" | "code" | "passkey" | "create",
  code?: string,
): Promise<HostTarget> {
  const identity = mobileAccount.gatewayIdentity();
  if (!identity) throw Error(phoneText("relayAccessExpired"));
  const { sessionId, deviceId } = identity;
  const client = connection(sessionId, deviceId);
  const gateway = { hostId: host.hostId, environmentId: host.environmentId, sessionId, deviceId };
  await client.prepare(gateway, signal, async (challengeId, methods) => {
    const confirm = async (data: object) =>
      request(sessionId, "/api/v1/gateway/confirmations", {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challengeId, ...data }),
      });
    try {
      if (method === "probe" && host.passcodeAvailable) throw new GatewayError("confirm_required");
      const option = method === "code" ? "passcode" : "passkey";
      if (!methods.includes(option)) throw Error(phoneText("verificationFailed"));
      const proof =
        method === "code"
          ? { passcode: code }
          : {
              stepUpToken: await (
                await import("./computer-passkey")
              ).verifyComputer(mobileAccount.client, host, signal),
            };
      const response = await confirm({ method: option, ...proof });
      if (!response.ok) throw Error(phoneText("verificationFailed"));
      const result = await response.json();
      if (typeof result.proof !== "string") throw Error(phoneText("verificationFailed"));
      return result.proof;
    } catch (error) {
      if (!signal.aborted) void confirm({ cancel: true }).catch(() => {});
      throw error;
    }
  });
  return {
    origin: host.publicOrigin,
    gateway,
    relay: { name: host.name, environmentId: host.environmentId },
  };
}

export function gatewayPlatform(target: NonNullable<HostTarget["gateway"]>) {
  const { sessionId, deviceId, hostId } = target;
  const client = connection(sessionId, deviceId);
  const fetch: typeof globalThis.fetch = async (path, init) => {
    if (
      typeof path !== "string" ||
      !path.startsWith("/api/") ||
      path.includes("\\") ||
      path.includes("#") ||
      new URL(path, ACCOUNT_ORIGIN).pathname !== path.split("?")[0]
    )
      throw Error(phoneText("invalidComputerAddress"));
    const headers = new Headers(init?.headers);
    headers.set("x-codeshell-channel", client.channel(target));
    return request(sessionId, "/api/v1/gateway/hosts/" + hostId + path, { ...init, headers });
  };
  return { open: () => client.openSocket(target), fetch };
}
