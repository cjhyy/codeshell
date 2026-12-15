import { expect, test } from "bun:test";
import { displayOwner, DisplayStore, preference } from "../src/display-state";

test("a tap beats late storage, concurrent restores read once and only changes reach disk", async () => {
  const writes: string[][] = [];
  let reads = 0;
  let release!: (s: string) => void;
  const getItem = () =>
    new Promise<string>((resolve) => {
      reads++;
      release = resolve;
    });
  const group = preference(
    {
      getItem,
      async setItem(...args) {
        writes.push(args);
      },
    },
    "grouping",
  );
  expect(group.current()).toBeUndefined();
  const first = group.restore();
  const again = group.restore();
  await Promise.resolve();
  await group.choose("project");
  release("time");
  expect(await first).toBe("project");
  expect(await again).toBe("project");
  expect(reads).toBe(1);
  await group.choose("project");
  await group.choose("codex" as never);
  expect(writes).toEqual([["codeshell.mobile.display.grouping", "project"]]);
  await group.choose("time");
  expect(await group.restore()).toBe("time");
});

test("invalid values and storage failures fall back without overwriting persisted choices", async () => {
  for (const value of [null, "__proto__", "/fixture", "all ", "30d ", ""]) {
    const range = preference(
      {
        getItem: async () => value,
        async setItem() {
          throw Error();
        },
      },
      "usageRange",
    );
    expect(await range.restore()).toBe("30d");
  }
  const range = preference(
    {
      getItem() {
        throw Error();
      },
      async setItem() {
        throw Error();
      },
    },
    "usageRange",
  );
  expect(await range.restore()).toBe("30d");
  await range.choose("24h");
  expect(range.current()).toBe("24h");
});

test("fast range changes serialize writes even when the previous one fails", async () => {
  let stop!: () => void;
  const pending = new Promise<void>((resolve) => {
    stop = resolve;
  });
  const calls: string[] = [];
  const range = preference(
    {
      getItem: async () => "7d",
      async setItem(_, value) {
        calls.push(value);
        if (value === "24h") {
          await pending;
          throw Error();
        }
      },
    },
    "usageRange",
  );
  expect(await range.restore()).toBe("7d");
  void range.choose("24h");
  const last = range.choose("all");
  await Promise.resolve();
  expect(calls).toEqual(["24h"]);
  stop();
  await last;
  expect(calls).toEqual(["24h", "all"]);
  expect(range.current()).toBe("all");
});

test("same session id across computers, devices, transports and connections never shares a display", () => {
  const owners = [
    ["origin", "direct", "env", "A1"],
    ["origin", "direct", "env", "B1"],
    ["origin", "direct", "env", "A2"],
    ["relay", "direct", "env", "A1"],
    ["origin", "account", "env", "A1"],
    ["origin", "direct", "env2", "A1"],
  ].map(([origin, kind, env, id]) => displayOwner(origin!, kind!, env, id));
  expect(new Set(owners).size).toBe(owners.length);
  const key = "same";
  const a = new DisplayStore(owners[0]);
  a.remember(key, ["one"]);
  for (const owner of owners) expect(new DisplayStore(owner).get(key)).toBeUndefined();
  const unknown = new DisplayStore(displayOwner("origin", "direct", "env", undefined));
  unknown.remember(key, "two");
  expect(unknown.get(key)).toBeUndefined();
  expect(a.get(key)).toEqual(["one"]);
  a.remember(key, []);
  expect(a.get(key)).toEqual([]);
  a.clear();
  expect(a.get(key)).toBeUndefined();
});

test("snapshots have bounded capacity, explicit invalidation and expiry", () => {
  let time = 0;
  const store = new DisplayStore("A", () => time);
  for (let n = 0; n <= 12; n++) store.remember(String(n), n);
  expect(store.get("0")).toBeUndefined();
  store.forget("2");
  expect(store.get("2")).toBeUndefined();
  time = 59999;
  expect(store.get("1")).toBe(1);
  time++;
  expect(store.get("1")).toBeUndefined();
});

test("only identical pending reads coalesce, and failure never poisons retry", async () => {
  const store = new DisplayStore("A");
  let calls = 0;
  const load = async () => ++calls;
  const first = store.read("day", load);
  expect(store.read("day", load)).toBe(first);
  expect(await store.read("week", load)).toBe(2);
  expect(await first).toBe(1);
  await expect(
    store.read("day", async () => {
      throw Error("busy");
    }),
  ).rejects.toThrow("busy");
  expect(await store.read("day", load)).toBe(3);
  const unknown = new DisplayStore();
  expect(await Promise.all([unknown.read("day", load), unknown.read("day", load)])).toEqual([4, 5]);
});
