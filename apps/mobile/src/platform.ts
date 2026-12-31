import { phoneText } from "./phone-messages";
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
import { gatewayPlatform } from "./gateway";
import { NativeAccountRelay } from "./account-relay";
import { takeRelayCredential } from "./relay-session";
import { rememberedComputerRecovery } from "./relay-reclaim";
import { HOST_KEYS, hostStoredKeys, gatewayInputWrites } from "./host-store";
import { hostStorageKey, parseHostInput, type HostTarget } from "./host-target";
import { fetch as nativeFetch } from "expo/fetch";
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
const LAST_HOST_KEY = "app.lastHost";

// React Native supports a third WebSocket argument, absent from the DOM declarations.
const NativeSocket = WebSocket as unknown as new (
  url: string,
  protocols: undefined,
  options: { headers: Record<string, string> },
) => WebSocket;
const secureStoreUsable = Platform.OS !== "web";
/**
 * A backup also restores items of the default level on a new iPhone. The computer would
 * then take both phones for one device.
 */
const secretOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

const saveSecret = (key: string, value: string) =>
  SecureStore.setItemAsync(key, value, secretOptions);

async function readSecret(key: string): Promise<string | null> {
  const value = await SecureStore.getItemAsync(key);
  // Earlier versions did not choose a level. Android has none and backs up no secrets.
  // The value works either way, so a failed change can wait for the next start.
  if (value !== null && Platform.OS === "ios") await saveSecret(key, value).catch(() => {});
  return value;
}

async function readPersisted(key: string): Promise<string | null> {
  const name = key.split(".").slice(1).join(".");
  if (secureStoreUsable && SECRET_KEYS.has(name)) return readSecret(key);
  return AsyncStorage.getItem(key);
}

function writePersisted(key: string, value: string | null) {
  const name = key.split(".").slice(1).join(".");
  const secret = secureStoreUsable && SECRET_KEYS.has(name);
  const op =
    value === null
      ? secret
        ? SecureStore.deleteItemAsync(key)
        : AsyncStorage.removeItem(key)
      : secret
        ? saveSecret(key, value)
        : AsyncStorage.setItem(key, value);
  op.catch(() => console.warn("[codeshell] device settings could not be saved"));
  return op;
}

class HydratedStore implements RemoteKeyValueStore {
  private readonly values = new Map<string, string>();
  private readonly enqueue?: ReturnType<typeof gatewayInputWrites.bind>;
  constructor(
    private readonly origin: string,
    gateway = false,
  ) {
    if (gateway) this.enqueue = gatewayInputWrites.bind();
  }

  async hydrate(): Promise<void> {
    const stored = await AsyncStorage.getAllKeys().catch((): readonly string[] => []);
    await Promise.all(
      [...HOST_KEYS, ...hostStoredKeys(this.origin, stored)].map(async (key) => {
        const value = await readPersisted(hostStorageKey(this.origin, key));
        if (value !== null) this.values.set(key, value);
      }),
    );
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  private writes = Promise.resolve();
  persistItem(key: string, value: string) {
    this.values.set(key, value);
    const save = () => writePersisted(hostStorageKey(this.origin, key), value);
    if (this.enqueue) return this.enqueue(save);
    const job = this.writes.then(save);
    this.writes = job.catch(() => {});
    return job;
  }
  setItem(key: string, value: string): void {
    if (key.startsWith("cs.sessionInputAttempts.")) {
      void this.persistItem(key, value).catch(() => {});
      return;
    }
    this.values.set(key, value);
    writePersisted(hostStorageKey(this.origin, key), value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
    const clear = () => writePersisted(hostStorageKey(this.origin, key), null);
    if (this.enqueue && key.startsWith("cs.sessionInputAttempts.")) {
      void this.enqueue(clear).catch(() => {});
    } else void clear();
  }
}

/** Keep account/Host cookies on the chosen HTTPS origin, including redirects. */
export function relayFetch(origin: string): typeof fetch {
  return async (input, init) => {
    if (typeof input !== "string" || !input.startsWith("/") || input.startsWith("//"))
      throw new Error(phoneText("invalidComputerAddress"));
    const url = new URL(input, origin);
    if (url.origin !== origin || url.protocol !== "https:")
      throw new Error(phoneText("invalidComputerAddress"));
    const headers = new Headers(init?.headers);
    headers.set("Origin", origin);
    return nativeFetch(url.href, {
      method: init?.method,
      body: init?.body,
      headers,
      signal:
        input === "/__relay/claim" ||
        input === "/__relay/session/resume" ||
        input === "/api/v1/relay/session"
          ? AbortSignal.any([AbortSignal.timeout(15_000), ...(init?.signal ? [init.signal] : [])])
          : init?.signal,
      credentials: "include",
      redirect: "error",
    }) as unknown as Promise<Response>;
  };
}

export async function loadLastHost(): Promise<HostTarget | null> {
  const saved = await AsyncStorage.getItem(LAST_HOST_KEY);
  if (!saved) return null;
  if (!saved.startsWith("relay:")) return parseHostInput(saved);
  const target = parseHostInput(saved.slice("relay:".length));
  return target?.origin.startsWith("https:") ? { origin: target.origin, accountRelay: {} } : null;
}

export async function forgetLastHost(): Promise<void> {
  await AsyncStorage.removeItem(LAST_HOST_KEY);
}

/** Install the platform for one Host. Await before mounting `useRemoteApp`. */
export async function installHostPlatform(target: HostTarget): Promise<void> {
  const gateway = target.gateway && gatewayPlatform(target.gateway);
  const store = new HydratedStore(
    target.gateway
      ? "gateway/" +
          target.gateway.deviceId +
          "/" +
          target.origin +
          "/" +
          target.gateway.environmentId
      : target.origin,
    !!target.gateway,
  );
  await store.hydrate();
  let account: NativeAccountRelay | undefined;
  // A native link whose token is gone (for example after a passcode re-claim
  // switched it to the relay cookie) continues on that cookie: it either still
  // works or ends into the remembered-passcode recovery below.
  let cookieRelay = !!target.relay;
  if (target.accountRelay) {
    if (!secureStoreUsable) throw new Error(phoneText("openInApp"));
    const key = hostStorageKey(target.origin, "accountRelay");
    const storage = {
      read: () => readSecret(key),
      save: (value: string) => saveSecret(key, value),
      clear: () => SecureStore.deleteItemAsync(key),
    };
    if (!target.accountRelay.ticket && !(await storage.read())) cookieRelay = true;
    else {
      account = new NativeAccountRelay(target.origin, storage);
      await account.initialize(target.accountRelay.ticket);
    }
  }
  if (!target.relay)
    await AsyncStorage.setItem(
      LAST_HOST_KEY,
      target.accountRelay ? `relay:${target.origin}` : target.origin,
    );
  let pairingToken = target.pairingToken ?? null;
  const cookieFetch = cookieRelay || target.accountRelay ? relayFetch(target.origin) : undefined;
  const directFetch: typeof fetch = (input, init) =>
    globalThis.fetch(typeof input === "string" ? hostUrl(input) : input, init);
  const cookieSocket = (url: string) =>
    new NativeSocket(url, undefined, { headers: { Origin: target.origin } });

  const platform: RemotePlatform = {
    gateway: !!gateway,
    nativeGatewayVersion: 1,
    hostOrigin: () => target.origin,
    accountRelay: () => !!account || cookieRelay,
    takeInitialRelayCredential: target.relay ? () => takeRelayCredential(target) : undefined,
    // A native link re-claimed with the remembered passcode continues on the
    // relay cookie, exactly like a computer opened from the account list.
    get requireAccountRelay() {
      return cookieRelay;
    },
    // Account computers re-claim with a keychain-remembered passcode when their
    // relay authorization ends, instead of asking the user to verify again.
    recoverAccountRelay: gateway
      ? undefined
      : rememberedComputerRecovery(target, relayFetch, () => {
          account = undefined;
          cookieRelay = true;
        }),
    logConnection: (event, detail) => console.info("[codeshell] connection", event, detail ?? {}),
    get nativeAccountRelay() {
      return account;
    },
    get openWebSocket() {
      if (gateway) return gateway.open;
      return account ? account.openWebSocket.bind(account) : cookieRelay ? cookieSocket : undefined;
    },
    get fetch() {
      return gateway?.fetch ?? account?.fetch ?? (cookieRelay ? cookieFetch! : directFetch);
    },
    storage: () => store,
    isHidden: () => AppState.currentState === "background",
    subscribeLifecycle(handlers) {
      let last = AppState.currentState;
      const appState = AppState.addEventListener("change", (next) => {
        if (next === "active" && last !== "active") {
          // One native foreground event already resumes the socket and rebinds
          // the selected Session. A second focus event would send it twice.
          handlers.visible();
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
    describeDevice: () =>
      [Device.modelName ?? Device.osName ?? "Phone", "CodeShell App"].filter(Boolean).join(" · "),
    legacyPlatform: () => "",
    randomBytes: (n) => Crypto.getRandomBytes(n),
  };
  configureRemotePlatform(platform);
}

// Only a deliberate link request can use the saved, previously paired LAN address.
// No QR tokens or pairing secrets travel through the account connection.
export async function linkLastPairing(
  hostId: string,
  environmentId: string,
  signal: AbortSignal,
  prove: (challenge: string) => Promise<string>,
) {
  const target = await loadLastHost();
  if (
    !target ||
    target.accountRelay ||
    target.relay ||
    !/^http:\/\/(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(target.origin)
  )
    throw Error(phoneText("gatewayNoPair"));
  const url = new URL(target.origin);
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)) throw Error(phoneText("gatewayNoPair"));
  const deviceId = await readPersisted(hostStorageKey(target.origin, "cs.deviceId"));
  const secretHash = await readPersisted(hostStorageKey(target.origin, "cs.deviceSecret"));
  if (!deviceId || !secretHash) throw Error(phoneText("gatewayNoPair"));
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const socket = new NativeSocket("ws://" + url.host + "/ws", undefined, {
      headers: { Origin: target.origin },
    });
    let phase = 0;
    const finish = (ok = false) => {
      if (phase === 4) return;
      phase = 4;
      clearTimeout(timeout);
      signal.removeEventListener("abort", stop);
      socket.close();
      if (ok) resolve();
      else reject(Error(phoneText("gatewayPairFailed")));
    };
    const stop = () => finish(false),
      timeout = setTimeout(stop, 10000);
    signal.addEventListener("abort", stop, { once: true });
    socket.onerror = socket.onclose = stop;
    socket.onopen = () => {
      if (phase === 0)
        socket.send(
          JSON.stringify({ type: "auth.device", deviceId, secretHash, gatewayVersion: 1 }),
        );
    };
    socket.onmessage = async (e) => {
      try {
        const frame = JSON.parse(e.data);
        if (
          phase === 0 &&
          frame.type === "auth.ok" &&
          frame.device?.id === deviceId &&
          frame.host?.environmentId === environmentId
        ) {
          phase = 1;
          socket.send(JSON.stringify({ type: "gateway.pairing.start" }));
        } else if (
          phase === 1 &&
          frame.type === "gateway.pairing.challenge" &&
          frame.hostId === hostId &&
          frame.environmentId === environmentId
        ) {
          phase = 2;
          const proof = await prove(frame.pairingChallenge);
          if (signal.aborted || socket.readyState !== 1) return stop();
          phase = 3;
          socket.send(
            JSON.stringify({
              type: "gateway.pairing.finish",
              proof,
              pairingChallenge: frame.pairingChallenge,
            }),
          );
        } else if (phase === 3 && frame.type === "gateway.pairing.linked") finish(true);
        else if (frame.type === "auth.failed") stop();
      } catch {
        stop();
      }
    };
  });
}
