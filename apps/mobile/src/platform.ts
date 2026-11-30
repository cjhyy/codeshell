/**
 * React Native implementation of the remote-client platform seam
 * (packages/web/src/lib/platform.ts).
 *
 * `useRemoteSocket` reads device credentials synchronously inside the socket's
 * open handler, while SecureStore and AsyncStorage are asynchronous. The store
 * here is therefore an in-memory map hydrated before the remote app mounts;
 * writes update memory immediately and persist in the background.
 *
 * Credentials are namespaced by Host origin, so pairing a second computer never
 * presents the first computer's device secret.
 */
import { AppState, Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import NetInfo from "@react-native-community/netinfo";
import * as SecureStore from "expo-secure-store";
import * as Crypto from "expo-crypto";
import * as Device from "expo-device";
import {
  configureRemotePlatform,
  hostUrl,
  type RemoteKeyValueStore,
  type RemotePlatform,
} from "@codeshell/web/lib/platform";

/** Keys holding secrets: Keychain / Keystore on device. */
const SECRET_KEYS = new Set(["cs.deviceSecret"]);
/** Keys the shared client stores per Host. */
const HOST_KEYS = ["cs.deviceId", "cs.deviceSecret", "cs.deviceName"] as const;
const LAST_HOST_KEY = "app.lastHost";

export interface HostTarget {
  /** `http(s)://host[:port]` */
  origin: string;
  /** One-use pairing token from the scanned QR, if any. */
  pairingToken?: string;
}

/** Parse a Desktop pairing link (`http://192.168.1.5:7788/mobile?pairing=…`) or a bare origin. */
export function parseHostInput(input: string): HostTarget | null {
  const text = input.trim();
  const origin = /^(https?:\/\/[^/?#\s]+)/i.exec(text)?.[1];
  if (!origin) return null;
  const token = /[?&]pairing=([^&#\s]+)/.exec(text)?.[1];
  return {
    origin: origin.replace(/\/+$/, ""),
    ...(token ? { pairingToken: decodeURIComponent(token) } : {}),
  };
}

/** Stable SecureStore-safe key (only [A-Za-z0-9._-] are allowed). */
function hostKey(origin: string, key: string): string {
  return `h_${origin.replace(/[^A-Za-z0-9]/g, "_")}.${key}`;
}

const secureStoreUsable = Platform.OS !== "web";

async function readPersisted(key: string): Promise<string | null> {
  const name = key.split(".").slice(1).join(".");
  if (secureStoreUsable && SECRET_KEYS.has(name)) return SecureStore.getItemAsync(key);
  return AsyncStorage.getItem(key);
}

function writePersisted(key: string, value: string | null): void {
  const name = key.split(".").slice(1).join(".");
  const secret = secureStoreUsable && SECRET_KEYS.has(name);
  const op =
    value === null
      ? secret
        ? SecureStore.deleteItemAsync(key)
        : AsyncStorage.removeItem(key)
      : secret
        ? SecureStore.setItemAsync(key, value)
        : AsyncStorage.setItem(key, value);
  op.catch((error: unknown) => console.warn("[codeshell] persist failed", key, error));
}

class HydratedStore implements RemoteKeyValueStore {
  private readonly values = new Map<string, string>();
  constructor(private readonly origin: string) {}

  async hydrate(): Promise<void> {
    await Promise.all(
      HOST_KEYS.map(async (key) => {
        const value = await readPersisted(hostKey(this.origin, key));
        if (value !== null) this.values.set(key, value);
      }),
    );
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
    writePersisted(hostKey(this.origin, key), value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
    writePersisted(hostKey(this.origin, key), null);
  }
}

export async function loadLastHost(): Promise<string | null> {
  return AsyncStorage.getItem(LAST_HOST_KEY);
}

export async function forgetLastHost(): Promise<void> {
  await AsyncStorage.removeItem(LAST_HOST_KEY);
}

/** Install the platform for one Host. Await before mounting `useRemoteApp`. */
export async function installHostPlatform(target: HostTarget): Promise<void> {
  const store = new HydratedStore(target.origin);
  await store.hydrate();
  await AsyncStorage.setItem(LAST_HOST_KEY, target.origin);
  let pairingToken = target.pairingToken ?? null;

  const platform: RemotePlatform = {
    hostOrigin: () => target.origin,
    // The account relay bootstrap is cookie/page based; the app pairs directly.
    accountRelay: () => false,
    storage: () => store,
    isHidden: () => AppState.currentState === "background",
    subscribeLifecycle(handlers) {
      let last = AppState.currentState;
      const appState = AppState.addEventListener("change", (next) => {
        if (next === "active" && last !== "active") {
          handlers.visible();
          handlers.focus();
        } else if (next === "background") handlers.hidden();
        last = next;
      });
      let wasConnected: boolean | null = null;
      const net = NetInfo.addEventListener((state) => {
        const connected = state.isConnected === true;
        if (connected && wasConnected === false) handlers.online();
        wasConnected = connected;
      });
      return () => {
        appState.remove();
        net();
      };
    },
    readPairingToken: () => pairingToken,
    clearPairingToken: () => {
      pairingToken = null;
    },
    fetch: (input, init) =>
      globalThis.fetch(typeof input === "string" ? hostUrl(input) : input, init),
    describeDevice: () =>
      [Device.modelName ?? Device.osName ?? "Phone", "CodeShell App"].filter(Boolean).join(" · "),
    legacyPlatform: () => "",
    randomBytes: (n) => Crypto.getRandomBytes(n),
  };
  configureRemotePlatform(platform);
}
