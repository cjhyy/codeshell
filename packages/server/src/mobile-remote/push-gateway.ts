import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import type { TrustedDeviceStore } from "./trusted-device-store.js";
type Platform = "ios" | "android";
type Notice = "approval" | "reminder";

export class MobilePushGateway {
  static configured(devices: TrustedDeviceStore, env = process.env): MobilePushGateway | undefined {
    const path = env.CODE_SHELL_PUSH_CREDENTIAL_FILE;
    if (!env.CODE_SHELL_PUSH_GATEWAY || !path) return;
    let fd: number | undefined;
    try {
      const origin = new URL(env.CODE_SHELL_PUSH_GATEWAY);
      if (
        origin.protocol !== "https:" ||
        origin.username ||
        origin.password ||
        origin.href !== origin.origin + "/"
      )
        return;
      fd = openSync(
        path,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.size > 256 ||
        (process.platform !== "win32" &&
          ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))
      )
        return;
      const data = Buffer.alloc(257);
      const length = readSync(fd, data, 0, data.length, 0);
      const credential = data.toString("ascii", 0, length).trim();
      if (!/^[a-z0-9][a-z0-9-]{0,63}\.[A-Za-z0-9_-]{43}$/.test(credential)) return;
      return new MobilePushGateway(devices, origin.origin, credential);
    } catch {
      return;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private readonly recent = new Set<string>();
  constructor(
    private readonly devices: TrustedDeviceStore,
    private readonly origin: string,
    private readonly credential: string,
    private readonly request: typeof fetch = fetch,
  ) {}

  private post(path: string, body: object) {
    return this.request(this.origin + "/v1/" + path, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: "Bearer " + this.credential,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12000),
    });
  }

  async register(
    id: string,
    native: { platform: Platform; token: string } | null,
    refresh = false,
  ): Promise<boolean> {
    const revision = this.devices.beginPushChange(id, native === null, refresh);
    if (!revision) return false;
    if (!native) return true;
    const response = await this.post("subscriptions", native);
    if (response.status !== 201) {
      await response.body?.cancel();
      return false;
    }
    const result = (await response.json()) as { subscription?: unknown; expiresAt?: unknown };
    if (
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

  async notify(kind: Notice, eventId: string, deviceId?: string): Promise<void> {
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
        // A rotated token must survive a late expiry receipt for the previous one.
        if (response.status === 410) this.devices.expirePush(id, subscription.handle);
        await response.body?.cancel();
      } catch {
        // Transport failure can follow provider acceptance. Do not deliver this event twice.
      }
    }
  }
}
