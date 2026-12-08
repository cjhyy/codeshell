import { expect, test } from "bun:test";
import { registerDeviceRelayIpc } from "./device-relay-ipc.js";
import { accountComputerListUrl } from "../shared/device-relay.js";
test("only live main frames can register/read/forget a computer, including completion-time ownership", async () => {
  const handlers = new Map<string, (...args: any[]) => any>();
  let destroyed = false;
  const sender = { isDestroyed: () => destroyed, mainFrame: {} };
  const event = { sender, senderFrame: sender.mainFrame };
  let authorize: (() => boolean) | undefined;
  registerDeviceRelayIpc({
    ipcMain: {
      handle: (name, handler) => {
        handlers.set(name, handler);
      },
    },
    isMainWindow: (contents) => contents === (sender as any),
    controller: {
      relayStatus: () => ({ registered: false }),
      enroll: (_input, allowed) => {
        authorize = allowed;
      },
      forget: () => {},
    } as any,
  });
  for (const handler of handlers.values()) {
    expect(() => handler({ ...event, senderFrame: {} }, {})).toThrow();
    expect(() => handler({ ...event, sender: { ...sender } }, {})).toThrow();
  }
  handlers.get("mobileRemote:relayEnroll")!(event, {});
  expect(authorize!()).toBe(true);
  destroyed = true;
  expect(authorize!()).toBe(false);
  for (const handler of handlers.values()) expect(() => handler(event, {})).toThrow();
});

test("the account computer list entry follows the relay.phone feature gate", () => {
  const relay = {
    state: "ready",
    registered: true,
    accountId: "acct",
    relayOrigin: "https://account.example/",
  } as const;
  expect(accountComputerListUrl(relay, { state: "ready" })).toBe("https://account.example/devices");
  for (const state of ["hidden", "sign-in", "pending"] as const)
    expect(accountComputerListUrl(relay, { state })).toBeUndefined();
  expect(
    accountComputerListUrl({ state: "ready", registered: true }, { state: "ready" }),
  ).toBeUndefined();
});

test("the computer passcode channel also lists and revokes trusted phones with strict input", async () => {
  const handlers = new Map<string, (...args: any[]) => any>();
  const sender = { isDestroyed: () => false, mainFrame: {} };
  const event = { sender, senderFrame: sender.mainFrame };
  const passcodes: Array<string | null> = [];
  const requests: unknown[] = [];
  registerDeviceRelayIpc({
    ipcMain: { handle: (name, handler) => void handlers.set(name, handler) },
    isMainWindow: (contents) => contents === (sender as any),
    controller: {
      configureComputerPasscode: async (passcode: string | null) => void passcodes.push(passcode),
      trustedPhones: async (request: unknown) => {
        requests.push(request);
        return { supported: true, phones: [] };
      },
    } as any,
  });
  const channel = handlers.get("mobileRemote:computerPasscode")!;
  await channel(event, "long enough passcode");
  await channel(event, null);
  expect(passcodes).toEqual(["long enough passcode", null]);
  expect(await channel(event, { trustedPhones: {} })).toEqual({ supported: true, phones: [] });
  await channel(event, { trustedPhones: { revoke: "phone-1" } });
  await channel(event, { trustedPhones: { revokeAll: true } });
  expect(requests).toEqual([{}, { revoke: "phone-1" }, { revokeAll: true }]);
  for (const invalid of [
    {},
    { trustedPhones: null },
    { trustedPhones: {}, extra: 1 },
    { trustedPhones: { revoke: "" } },
    { trustedPhones: { revoke: 1 } },
    { trustedPhones: { revokeAll: false } },
    { trustedPhones: { revoke: "a", revokeAll: true } },
    { trustedPhones: { other: "a" } },
  ])
    expect(() => channel(event, invalid)).toThrow("受信手机管理不可用。");
  expect(requests).toHaveLength(3);
  expect(() => channel({ ...event, senderFrame: {} }, { trustedPhones: {} })).toThrow();
});
