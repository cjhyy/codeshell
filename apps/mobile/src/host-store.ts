import { hostStorageKey } from "./host-target";

/** Keys the shared client stores per Host. */
export const HOST_KEYS = [
  "cs.deviceId",
  "cs.deviceSecret",
  "cs.deviceName",
  "cs.lastSession",
  "cs.sessionReadHost",
  "cs.sessionReadCheckpoints",
  "cs.defaultPermissionMode",
] as const;
/** One key per Host and device: messages whose delivery is not confirmed yet. */
const INPUT_ATTEMPTS = "cs.sessionInputAttempts.";

/** One account device can have unconfirmed inputs on several computers.
 * Fence previous writers before deleting their data, including pending saves. */
export class GatewayInputWrites {
  private generation = 0;
  private writes = Promise.resolve();

  bind() {
    const generation = this.generation;
    return (save: () => Promise<void>) => {
      const next = this.writes.then(() => {
        if (this.generation !== generation) throw Error("account_ended");
        return save();
      });
      this.writes = next.catch(() => {});
      return next;
    };
  }

  async clear(
    deviceId: string,
    storage: {
      getAllKeys(): Promise<readonly string[]>;
      multiRemove(keys: string[]): Promise<void>;
    },
  ) {
    this.generation++;
    await this.writes;
    const prefix = hostStorageKey("gateway/" + deviceId + "/", "").slice(0, -1);
    const keys = (await storage.getAllKeys()).filter(
      (key) => key.startsWith(prefix) && key.includes("." + INPUT_ATTEMPTS),
    );
    if (keys.length) await storage.multiRemove(keys);
  }
}

export const gatewayInputWrites = new GatewayInputWrites();

/**
 * The per-device keys this Host left in storage. Their names are not known
 * before the connection says which Host and device this is, so read them back
 * by prefix. A restart restores delivery tracking and the navigation mode
 * chosen for this authority, even if several Hosts share one origin.
 */
export function hostStoredKeys(origin: string, stored: readonly string[]): string[] {
  const namespace = hostStorageKey(origin, "");
  return stored
    .filter(
      (key) =>
        key.startsWith(namespace + INPUT_ATTEMPTS) ||
        key.startsWith(namespace + "codeshell.navigation.bots."),
    )
    .map((key) => key.slice(namespace.length));
}
