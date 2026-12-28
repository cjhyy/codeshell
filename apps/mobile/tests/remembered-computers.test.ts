import "./react-native-fixture";
import { afterAll, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { remoteDeviceCredential } from "@codeshell/web/lib/accountRelaySession";
import {
  browserRemotePlatform,
  configureRemotePlatform,
  remotePlatform,
} from "@codeshell/web/lib/platform";
import { hostStorageKey } from "../src/host-target";

const storage = new Map<string, string>();
const WHEN_UNLOCKED = 5;
const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 6;
/** Like the iOS keychain: an item keeps its level until a write names another one. */
const levels = new Map<string, number>();
let writable = true;
mock.module("expo-secure-store", () => ({
  WHEN_UNLOCKED,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  getItemAsync: async (key: string) => storage.get(key) ?? null,
  setItemAsync: async (key: string, value: string, options?: { keychainAccessible?: number }) => {
    if (!writable) throw new Error("fixture keychain refuses writes");
    storage.set(key, value);
    levels.set(key, options?.keychainAccessible ?? levels.get(key) ?? WHEN_UNLOCKED);
  },
  deleteItemAsync: async (key: string) => {
    storage.delete(key);
    levels.delete(key);
  },
}));
function restoreBackupOnAnotherPhone() {
  for (const key of [...storage.keys()])
    if (levels.get(key) === WHEN_UNLOCKED_THIS_DEVICE_ONLY) storage.delete(key);
}
// Model just the phone's ordinary settings. Replacing window.localStorage
// here also changes browser clients running in the same test process.
const settings = new Map<string, string>();
mock.module("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => settings.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      settings.set(key, value);
    },
    removeItem: async (key: string) => {
      settings.delete(key);
    },
    getAllKeys: async () => [...settings.keys()],
  },
}));
mock.module("expo/fetch", () => ({ fetch: async () => Response.error() }));
mock.module("expo-device", () => ({ modelName: "Fixture phone" }));
mock.module("@react-native-community/netinfo", () => ({
  default: { addEventListener: () => () => {} },
}));
const { readRememberedComputers, updateRememberedComputers } =
  await import("../src/remembered-computer");
const { installHostPlatform } = await import("../src/platform");

beforeEach(() => {
  for (const kept of [storage, levels, settings]) kept.clear();
  writable = true;
});
afterAll(() => {
  configureRemotePlatform(browserRemotePlatform);
});

test("legacy and newly remembered computers keep their identities, order, and account scope", async () => {
  const origin = "https://account.example";
  const host = (id: string) => ({
    hostId: id,
    environmentId: "env-" + id,
    publicOrigin: "https://" + id + ".example",
    passcode: "fixture-" + id,
  });
  const first = host("first"),
    second = host("second"),
    third = host("third");
  storage.set(hostStorageKey(origin, "accountComputer.a"), JSON.stringify(first));
  expect(await readRememberedComputers(origin, "a")).toEqual([first]);
  await Promise.all([
    updateRememberedComputers(origin, "a", { remember: second }),
    updateRememberedComputers(origin, "a", { remember: third }),
  ]);
  await updateRememberedComputers(origin, "b", { remember: first });
  expect(await readRememberedComputers(origin, "a")).toEqual([third, second, first]);
  expect(await updateRememberedComputers(origin, "a", { remember: second })).toEqual([
    second,
    third,
    first,
  ]);
  expect(await updateRememberedComputers(origin, "a", { forget: third.hostId })).toEqual([
    second,
    first,
  ]);
  await updateRememberedComputers(origin, "a", "clear");
  expect(await readRememberedComputers(origin, "a")).toEqual([]);
  expect(await readRememberedComputers(origin, "b")).toEqual([first]);
});

const origin = "https://computer.example";
const deviceSecret = hostStorageKey(origin, "cs.deviceSecret");
const relayToken = hostStorageKey(origin, "accountRelay");

test("a backup restored on another phone brings none of this phone's secrets along", async () => {
  const request = spyOn(globalThis, "fetch").mockImplementation((async () =>
    Response.json({
      relayAccessToken: "r".repeat(43),
      next: "/mobile",
      handoff: "h".repeat(43),
      hostAccessToken: "a".repeat(43),
      secretHash: "s".repeat(43),
      deviceId: "fixture-account-phone",
      expiresAt: Date.now() + 60_000,
    })) as unknown as typeof fetch);
  try {
    await installHostPlatform({ origin, accountRelay: { ticket: "t".repeat(43) } });
  } finally {
    request.mockRestore();
  }
  await installHostPlatform({ origin });
  const { secretHash } = remoteDeviceCredential();
  expect([...storage.keys()]).toEqual([relayToken, deviceSecret]);

  restoreBackupOnAnotherPhone();
  expect([...storage.keys()]).toEqual([]);
  await installHostPlatform({ origin });
  expect(remoteDeviceCredential().secretHash).not.toBe(secretHash);
});

/** Connect with what an earlier version saved, at the level it did not choose. */
async function connectWithEarlierSecrets() {
  storage.set(deviceSecret, "fixture-device-secret");
  storage.set(relayToken, "r".repeat(43));
  await installHostPlatform({ origin, accountRelay: {} });
  expect(remoteDeviceCredential().secretHash).toBe("fixture-device-secret");
  expect(remotePlatform().nativeAccountRelay).toBeDefined();
  expect(storage.get(deviceSecret)).toBe("fixture-device-secret");
  expect(storage.get(relayToken)).toBe("r".repeat(43));
}

test("secrets from an earlier version also stay on this phone once it connected", async () => {
  await connectWithEarlierSecrets();
  restoreBackupOnAnotherPhone();
  expect([...storage.keys()]).toEqual([]);
});

test("secrets from an earlier version still connect a phone whose keychain refuses writes", async () => {
  writable = false;
  await connectWithEarlierSecrets();
});
