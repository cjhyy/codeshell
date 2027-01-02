import { expect, test } from "bun:test";
import { hostStorageKey } from "../src/host-target";
import { GatewayInputWrites, hostStoredKeys } from "../src/host-store";

test("a restarted app reads back this computer's unconfirmed messages, and only its own", () => {
  const origin = "https://one.example";
  const inputs = "cs.sessionInputAttempts.host-1.device-1";
  expect(
    hostStoredKeys(origin, [
      hostStorageKey(origin, inputs),
      hostStorageKey(origin, "cs.somethingElse"),
      hostStorageKey("https://two.example", inputs),
      "app.lastHost",
    ]),
  ).toEqual([inputs]);
});

test("sign-out fences old input writers and preserves LAN and other device records", async () => {
  const writes = new GatewayInputWrites();
  const write = writes.bind();
  const records = new Map<string, string>();
  const key = "cs.sessionInputAttempts.host-1.device-1";
  const mine = hostStorageKey("gateway/device-1/https://one.example/env", key);
  const others = [
    hostStorageKey("https://one.example", key),
    hostStorageKey("gateway/device-12/https://one.example/env", key),
  ];
  for (const item of others) records.set(item, "keep");
  const saving = write(async () => {
    await Promise.resolve();
    records.set(mine, "pending");
  });
  await Promise.resolve();
  const clearing = writes.clear("device-1", {
    async getAllKeys() {
      return [...records.keys()];
    },
    async multiRemove(keys) {
      for (const item of keys) records.delete(item);
    },
  });
  await Promise.all([saving, clearing]);
  await expect(
    write(async () => {
      records.set(mine, "late");
    }),
  ).rejects.toThrow("account_ended");
  expect([...records.keys()]).toEqual(others);
});

test("navigation modes are restored within the paired computer's storage namespace", () => {
  const origin = "https://one.example";
  const mode = "codeshell.navigation.bots.host-1";
  expect(
    hostStoredKeys(origin, [
      hostStorageKey(origin, mode),
      hostStorageKey("https://two.example", mode),
      hostStorageKey(origin, "codeshell.navigation.other"),
    ]),
  ).toEqual([mode]);
});
