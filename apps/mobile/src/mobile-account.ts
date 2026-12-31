import { useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Device from "expo-device";
import * as SecureStore from "expo-secure-store";
import app from "../app.json";
import {
  ACCOUNT_ORIGIN,
  accountFetch,
  mobileCookieLock,
  retireCookieSession,
} from "./account-client";
import { AccountSession, type AccountVault } from "./account-session";
import { gatewayInputWrites } from "./host-store";
import { hostStorageKey } from "./host-target";
import { forgetAllMessageDrafts } from "./message-draft-storage";
import { updateRememberedComputers } from "./remembered-computer";
import { forgetAllPairedDisplay } from "./use-paired-display";

const INSTALLED = "app.accountInstalled";
const options = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
const secureKey = (key: string) => hostStorageKey(ACCOUNT_ORIGIN, key);

/** The iOS keychain outlives the app: a reinstalled app must not open signed in. */
let installed: Promise<void> | undefined;
async function prepareInstall() {
  if (await AsyncStorage.getItem(INSTALLED)) return;
  await SecureStore.deleteItemAsync(secureKey("account.session"), options);
  await AsyncStorage.setItem(INSTALLED, "1");
}
async function ready() {
  installed ??= prepareInstall();
  await installed.catch((error) => {
    installed = undefined;
    throw error;
  });
}
const keychain: AccountVault = {
  async read(key) {
    await ready();
    return SecureStore.getItemAsync(secureKey(key), options);
  },
  // Also waits: preparing later would delete the sign-in just written.
  async write(key, value) {
    await ready();
    if (value === null) await SecureStore.deleteItemAsync(secureKey(key), options);
    else await SecureStore.setItemAsync(secureKey(key), value, options);
  },
};
/** Expo's browser preview has no private storage; it signs in for one run only. */
const memory = new Map<string, string>();
const preview: AccountVault = {
  read: async (key) => memory.get(key) ?? null,
  write: async (key, value) => void (value === null ? memory.delete(key) : memory.set(key, value)),
};

export const mobileAccount = new AccountSession({
  vault: Platform.OS === "web" ? preview : keychain,
  fetch: accountFetch,
  legacyCookieLock:
    Platform.OS !== "web" && process.env.EXPO_PUBLIC_CODESHELL_GATEWAY_V1 !== "1"
      ? mobileCookieLock
      : undefined,
  describe: () => ({
    kind: "phone",
    name: (Device.deviceName || Device.modelName || "CodeShell 手机").slice(0, 100),
    ...(Device.modelName ? { model: Device.modelName.slice(0, 100) } : {}),
    appVersion: app.expo.version,
  }),
  async cleanup(accountId, _reason, deviceId) {
    // Signed out or removed: nothing of this account stays on the phone.
    await Promise.allSettled([
      deviceId && gatewayInputWrites.clear(deviceId, AsyncStorage),
      forgetAllPairedDisplay(),
      forgetAllMessageDrafts(),
      updateRememberedComputers(ACCOUNT_ORIGIN, accountId, "clear"),
    ]);
  },
  identified: () => void sendAddress(),
});

let started: Promise<void> | undefined;
/** Called once by the app; every later foreground confirms the sign-in again. */
export function startMobileAccount(): Promise<void> {
  if (started) return started;
  AppState.addEventListener("change", (state) => {
    if (state !== "active") return;
    // A keychain that was still locked at launch is read again.
    if (mobileAccount.state.kind === "signedOut" && mobileAccount.state.reason === "storage")
      void mobileAccount.start();
    else void mobileAccount.check();
  });
  return (started = mobileAccount.start());
}
/** Adopt a completed login, then end the cookie sign-in older versions kept. */
export async function signInMobileAccount(grant: unknown, preloadComputers = false) {
  await mobileAccount.adopt(grant, { preloadComputers });
  if (!mobileAccount.usingCookies) void retireCookieSession();
}
export function useMobileAccount() {
  return useSyncExternalStore(mobileAccount.subscribe, mobileAccount.snapshot);
}
let address: { platform: "ios" | "android"; token: string } | undefined;
/**
 * This phone's push address under its own sign-in: new-device notices reach it,
 * and removing the phone ends it. Best effort, never rejects.
 */
export async function registerPhoneAddress(next: typeof address | null) {
  address = next ?? undefined;
  await sendAddress();
}
async function sendAddress() {
  // Without a sign-in the request is answered locally and nothing is sent.
  if (!address) return;
  await mobileAccount
    .fetch("/api/v1/account/push/subscriptions", {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(address),
    })
    .catch(() => {});
}
