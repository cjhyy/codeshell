import { Platform } from "react-native";
import * as SecureStore from "expo-secure-store";
import { hostStorageKey } from "./host-target";
import type { RememberedComputer } from "./remembered-reclaim";

export { matchesComputer, type RememberedComputer } from "./remembered-reclaim";

const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
export async function readRememberedComputer(
  origin: string,
  accountId: string,
): Promise<RememberedComputer | undefined> {
  if (Platform.OS === "web") return;
  const raw = await SecureStore.getItemAsync(
    hostStorageKey(origin, "accountComputer." + accountId),
    options,
  );
  if (!raw) return;
  const saved = JSON.parse(raw);
  if (
    typeof saved?.hostId === "string" &&
    typeof saved.environmentId === "string" &&
    typeof saved.publicOrigin === "string" &&
    typeof saved.passcode === "string" &&
    saved.passcode.length >= 6 &&
    saved.passcode.length <= 128
  )
    return saved;
}
export async function writeRememberedComputer(
  origin: string,
  accountId: string,
  saved?: RememberedComputer,
) {
  if (Platform.OS === "web") return;
  const key = hostStorageKey(origin, "accountComputer." + accountId);
  if (saved) await SecureStore.setItemAsync(key, JSON.stringify(saved), options);
  else await SecureStore.deleteItemAsync(key, options);
}
