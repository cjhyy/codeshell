import type { TrustedDeviceStore } from "./trusted-device-store.js";
type Platform = "ios" | "android";
/** Each kind has fixed lock-screen text on the account service; nothing else is sent. */
export type MobilePushNotice = "approval" | "reminder" | "mimiReply" | "mimiFailed";
export type MobilePushPath = "subscriptions" | "notifications" | "remove";
/**
 * Sends one push request through the CodeShell account this computer is
 * signed in to. Undefined when no account is signed in or it could not be reached.
 */
export type MobilePushTransport = (
  path: MobilePushPath,
  body: object,
) => Promise<{ status: number; value?: unknown } | undefined>;

/**
 * Phone notifications go through the CodeShell account the computer is signed
 * in to. The account service keeps each phone's address; this computer keeps
 * only the opaque subscription id per paired phone.
 */
export class MobilePushGateway {
  private readonly recent = new Set<string>();
  constructor(
    private readonly devices: TrustedDeviceStore,
    private readonly send: MobilePushTransport,
  ) {}

  private post(path: MobilePushPath, body: object) {
    return this.send(path, body).catch(() => undefined);
  }

  async register(
    id: string,
    native: { platform: Platform; token: string } | null,
    refresh = false,
  ): Promise<boolean> {
    // Claim the change before any await, so a later opt-out always wins.
    const previous = native ? undefined : this.devices.pushHandle(id);
    const revision = this.devices.beginPushChange(id, native === null, refresh);
    if (!revision) return false;
    if (!native) {
      // Best effort: the account forgets the address; expiry covers a failure.
      if (previous) void this.post("remove", { subscription: previous });
      return true;
    }
    const response = await this.post("subscriptions", native);
    const result = response?.value as { subscription?: unknown; expiresAt?: unknown } | undefined;
    if (
      response?.status !== 201 ||
      !result ||
      typeof result.subscription !== "string" ||
      !/^[\w-]{1,8192}$/.test(result.subscription) ||
      typeof result.expiresAt !== "number" ||
      !Number.isSafeInteger(result.expiresAt) ||
      result.expiresAt <= Date.now()
    )
      return false;
    return this.devices.commitPushChange(id, revision, {
      handle: result.subscription,
      expiresAt: result.expiresAt,
    });
  }

  async notify(kind: MobilePushNotice, eventId: string, deviceId?: string): Promise<void> {
    const key = JSON.stringify([kind, eventId, deviceId]);
    if (!eventId || this.recent.has(key)) return;
    this.recent.add(key);
    if (this.recent.size > 1024) this.recent.delete(this.recent.values().next().value!);
    for (const [id, subscription] of await this.devices.pushRecipients()) {
      if ((deviceId && deviceId !== id) || subscription.expiresAt <= Date.now()) continue;
      if ((await this.devices.pushRecipients()).get(id)?.handle !== subscription.handle) continue;
      try {
        const response = await this.post("notifications", {
          kind,
          subscription: subscription.handle,
        });
        // Gone, removed or registered under another account. A rotated token
        // must survive a late expiry receipt for the previous one.
        if (response?.status === 410) this.devices.expirePush(id, subscription.handle);
      } catch {
        // Transport failure can follow provider acceptance. Do not deliver this event twice.
      }
    }
  }
}

const PUSH_PATHS = new Set<string>(["subscriptions", "notifications", "remove"]);

/** One push request to the account service, with that account's own session token. */
export async function sendAccountPush(
  account: { origin: string; token: string },
  path: MobilePushPath,
  body: object,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<{ status: number; value?: unknown }> {
  if (!PUSH_PATHS.has(path)) throw new Error("Unknown push request");
  const response = await request(account.origin + "/api/v1/account/push/" + path, {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: "Bearer " + account.token,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
  });
  if (response.status !== 201) {
    await response.body?.cancel();
    return { status: response.status };
  }
  return { status: 201, value: await response.json() };
}
