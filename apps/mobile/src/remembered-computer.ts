import { Platform } from "react-native";
import * as SecureStore from "expo-secure-store";
import type { WebsiteComputer } from "@codeshell/account-ui/website-devices";
import { hostStorageKey } from "./host-target";

export type RememberedComputer = Pick<
  WebsiteComputer,
  "hostId" | "environmentId" | "publicOrigin"
> & {
  passcode: string;
};

const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
export function matchesComputer(saved: RememberedComputer | undefined, host: WebsiteComputer) {
  return (
    saved?.hostId === host.hostId &&
    saved.environmentId === host.environmentId &&
    saved.publicOrigin === host.publicOrigin
  );
}
function isRemembered(value: unknown): value is RememberedComputer {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<RememberedComputer>;
  return (
    typeof item.hostId === "string" &&
    typeof item.environmentId === "string" &&
    typeof item.publicOrigin === "string" &&
    typeof item.passcode === "string" &&
    item.passcode.length >= 6 &&
    item.passcode.length <= 128
  );
}

async function readList(key: string): Promise<RememberedComputer[]> {
  const raw = await SecureStore.getItemAsync(key, options);
  if (!raw) return [];
  const stored: unknown = JSON.parse(raw);
  // Older releases remembered only the last computer under this key.
  return (Array.isArray(stored) ? stored : [stored]).filter(isRemembered);
}

let pending: Promise<unknown> = Promise.resolve();
export async function readRememberedComputers(origin: string, accountId: string) {
  if (Platform.OS === "web") return [];
  await pending;
  return readList(hostStorageKey(origin, "accountComputer." + accountId));
}

export function updateRememberedComputers(
  origin: string,
  accountId: string,
  change: { remember: RememberedComputer } | { forget: string } | "clear",
): Promise<RememberedComputer[]> {
  if (Platform.OS === "web") return Promise.resolve([]);
  const key = hostStorageKey(origin, "accountComputer." + accountId);
  const write = pending.then(async () => {
    if (change === "clear") {
      await SecureStore.deleteItemAsync(key, options);
      return [];
    }
    const hostId = "remember" in change ? change.remember.hostId : change.forget;
    const next = (await readList(key)).filter((item) => item.hostId !== hostId);
    if ("remember" in change) next.unshift(change.remember);
    if (next.length) await SecureStore.setItemAsync(key, JSON.stringify(next), options);
    else await SecureStore.deleteItemAsync(key, options);
    return next;
  });
  pending = write.catch(() => {});
  return write;
}
