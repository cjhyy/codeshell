import { expect, mock, test } from "bun:test";
import { hostStorageKey } from "../src/host-target";

const storage = new Map<string, string>();
mock.module("react-native", () => ({ Platform: { OS: "ios" } }));
mock.module("expo-secure-store", () => ({
  getItemAsync: async (key: string) => storage.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    storage.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    storage.delete(key);
  },
}));
const { readRememberedComputers, updateRememberedComputers } =
  await import("../src/remembered-computer");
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
