import { describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { NativeMobile } from "./mobile-client.js";
import { HostedMobile } from "../../host/remote/mobile.js";

const VERSION = "0123456789abcdef0123456789abcdef";

function nativeMobile() {
  const account = { origin: "https://account.example", id: randomUUID() };
  const hostId = randomUUID();
  const environmentId = randomUUID();
  const publicOrigin = "https://device.example";
  let provider: any;
  const mobile = new NativeMobile(() => ({ call: async () => undefined }) as any, {
    host: {
      status: () => undefined,
      start: async () => {},
      stop: async () => {},
      setAccountRelayAccess: (value: any) => {
        provider = value;
      },
      relayTarget: () => ({ port: 1, signal: new AbortController().signal }),
      onlineDeviceIds: () => [],
    } as any,
    tunnel: { stop: async () => {}, isRunning: () => false, isConnected: () => false } as any,
    binary: {} as any,
    passcode: { isSet: () => false } as any,
    account: {
      status: () => ({ state: "signed-in", origin: account.origin, account: { id: account.id } }),
    } as any,
    custody: {} as any,
    changed: () => {},
  });
  mobile.changed({
    state: "ready",
    registered: true,
    hostId,
    environmentId,
    accountId: account.id,
    relayOrigin: account.origin,
    publicOrigin,
    remoteAccessEnabled: true,
    computerPasscodeEnabled: true,
  } as any);
  const id = randomUUID();
  const open = () =>
    mobile.handle(
      "mobile/open",
      {
        input: {
          id,
          mode: "relay",
          publicOrigin,
          access: { hostId, environmentId, accountId: account.id, accountOrigin: account.origin },
        },
      },
      new AbortController().signal,
    );
  const sync = (input: unknown) =>
    mobile.handle("mobile/passcode", { input }, new AbortController().signal);
  return { mobile, id, open, sync, provider: () => provider };
}

describe("computer passcode across the Host/main process boundary", () => {
  test("a passcode restored by the Host after restart is accepted by the native gateway", async () => {
    const { id, open, sync, provider } = nativeMobile();
    await open();
    // A fresh gateway knows no passcode until the Host tells it.
    expect(provider().acceptsComputerPasscode(VERSION)).toBe(false);
    await sync({ id, version: VERSION });
    expect(provider().acceptsComputerPasscode(VERSION)).toBe(true);
    expect(provider().acceptsComputerPasscode("f".repeat(32))).toBe(false);
  });

  test("a stale gateway id or invalid version cannot enable a passcode, and null clears it", async () => {
    const { id, open, sync, provider } = nativeMobile();
    await open();
    await sync({ id: randomUUID(), version: VERSION });
    expect(provider().acceptsComputerPasscode(VERSION)).toBe(false);
    await sync({ id, version: "not-a-version" });
    expect(provider().acceptsComputerPasscode("not-a-version")).toBe(false);
    await sync({ id, version: VERSION });
    expect(provider().acceptsComputerPasscode(VERSION)).toBe(true);
    await sync({ id, version: null });
    expect(provider().acceptsComputerPasscode(VERSION)).toBe(false);
  });

  test("the Host forwards its current passcode version to the open gateway before each status", async () => {
    const sent: Array<[string, unknown]> = [];
    const peer = {
      call: async (method: string, input: any) => {
        sent.push([method, input?.input ?? input]);
        return undefined;
      },
      notify: (method: string, input: unknown) => sent.push([method, input]),
    };
    const hosted = new HostedMobile(() => peer as any, "/unused/grant", "/unused/env", {} as any);
    const version = spyOn(hosted.controller, "computerPasscodeVersion");
    // No open gateway: only the status is published.
    version.mockReturnValue(VERSION);
    hosted.statusChanged({ state: "ready", registered: true } as any);
    expect(sent.map(([method]) => method)).toEqual(["mobile/status"]);

    sent.length = 0;
    const id = randomUUID();
    (hosted as any).active = { id, gate: new AbortController() };
    hosted.statusChanged({ state: "ready", registered: true } as any);
    expect(sent).toEqual([
      ["mobile/passcode", { id, version: VERSION }],
      ["mobile/status", { state: "ready", registered: true }],
    ]);

    sent.length = 0;
    version.mockReturnValue(undefined);
    hosted.statusChanged({ state: "stopped", registered: true } as any);
    expect(sent[0]).toEqual(["mobile/passcode", { id, version: null }]);
  });
});
