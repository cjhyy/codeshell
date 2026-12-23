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

/**
 * The per-device keys this Host left in storage. Their names are not known
 * before the connection says which Host and device this is, so read them back
 * by prefix: without them a restarted app cannot ask what became of a message.
 */
export function hostStoredKeys(origin: string, stored: readonly string[]): string[] {
  const namespace = hostStorageKey(origin, "");
  return stored
    .filter((key) => key.startsWith(namespace + INPUT_ATTEMPTS))
    .map((key) => key.slice(namespace.length));
}
