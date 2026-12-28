import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { GatewayChannels } from "./gateway-channels.js";

test("a computer only accepts the current account, device snapshot and contiguous changes", () => {
  const hostId = randomUUID(),
    accountId = randomUUID(),
    environmentId = randomUUID(),
    deviceId = randomUUID();
  const sent: object[] = [];
  const channel = new GatewayChannels(
    {
      relayOrigin: "https://account.example",
      publicOrigin: "https://desk.example",
      hostId,
      gateway: { accountId, environmentId },
      localHost: { port: 1, signal: new AbortController().signal, setPublicBaseUrl() {} },
    },
    {
      readyState: 1,
      send: (value: string) => sent.push(JSON.parse(value)),
    } as unknown as WebSocket,
  );
  const welcome = {
    accountId,
    environmentId,
    activeDeviceIds: [deviceId],
    revision: 5,
    generation: 2,
    version: 1,
  };
  expect(() => channel.welcome({ ...welcome, accountId: randomUUID() })).toThrow();
  expect(() => channel.welcome({ ...welcome, activeDeviceIds: [deviceId, deviceId] })).toThrow();
  channel.welcome(welcome);
  channel.ready();
  const revoke = { type: "event", name: "device_revoked", generation: 2, revision: 6, deviceId };
  expect(() => channel.receive({ ...revoke, generation: 1 })).toThrow();
  expect(() => channel.receive({ ...revoke, revision: 7 })).toThrow();
  channel.receive(revoke);
  channel.receive({ ...revoke, name: "devices_changed", action: "add", revision: 5 });
  const channelId = "a".repeat(43);
  channel.receive({
    type: "open",
    channelId,
    hostId,
    environmentId,
    deviceId,
    generation: 2,
    handoff: "b".repeat(43),
    authorizationId: randomUUID(),
  });
  expect(sent).toEqual([
    { type: "event", name: "computer_ready", generation: 2, revision: 5 },
    { type: "event", name: "computer_ready", generation: 2, revision: 6 },
    { type: "refused", channelId, reason: "access_removed" },
  ]);
  channel.close();
});
