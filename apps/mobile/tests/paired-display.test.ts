// Synthetic identities and an in-memory storage only. The digest is the same SHA-256 that
// expo-crypto computes on device.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../../packages/web/src/test-utils/renderHook";
import { displayOwner } from "../src/display-state";
import {
  drawerSource,
  PAIRED_DISPLAY_KEY,
  PairedDisplayStore,
  pairedAppearance,
  usePairedDisplayStore,
  type PairedStorage,
} from "../src/paired-display";

const sha256 = async (text: string) => createHash("sha256").update(text).digest("hex");
const A = displayOwner("http://192.0.2.10:4000", "direct", "env-a", "auth-a")!;
const A2 = displayOwner("http://192.0.2.10:4000", "direct", "env-a", "auth-a2")!;
const B = displayOwner("http://192.0.2.11:4000", "relay", "env-b", "auth-b")!;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

type Gate = Promise<void> | undefined;
function disk(initial?: string) {
  const data = new Map<string, string>(initial ? [[PAIRED_DISPLAY_KEY, initial]] : []);
  const log: string[] = [];
  const io = {
    data,
    log,
    readGate: undefined as Gate,
    writeGate: undefined as Gate,
    failRead: false,
    failWrite: false,
    text: () => data.get(PAIRED_DISPLAY_KEY),
    stored: () => JSON.parse(data.get(PAIRED_DISPLAY_KEY) ?? '{"scopes":[]}').scopes,
  };
  const storage: PairedStorage = {
    async getItem(key) {
      log.push("get");
      await io.readGate;
      if (io.failRead) throw Error("unavailable");
      return data.get(key) ?? null;
    },
    async setItem(key, value) {
      log.push("set");
      await io.writeGate;
      if (io.failWrite) throw Error("full");
      data.set(key, value);
    },
    async removeItem(key) {
      log.push("remove");
      await io.writeGate;
      data.delete(key);
    },
  };
  return { ...io, io, storage };
}
function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

test("a cold start restores both choices for the same approved identity only", async () => {
  const d = disk();
  const first = new PairedDisplayStore(d.storage, sha256);
  await first.restore(A);
  first.chooseSource(A, { provider: "codex", external: true, mode: "project" });
  first.confirmAppearance(A, "shiro-sprite");
  await first.flush();

  const cold = new PairedDisplayStore(d.storage, sha256);
  expect(cold.get(A)).toEqual({
    source: { provider: "all", external: true },
    restored: false,
    appearanceReady: false,
  });
  await cold.restore(A);
  expect(cold.get(A)).toEqual({
    appearance: "shiro-sprite",
    source: { provider: "codex", external: true },
    restored: true,
    appearanceReady: true,
  });
  // Another computer, and a re-paired device on the same computer, start from defaults.
  for (const other of [B, A2]) {
    await cold.restore(other);
    expect(cold.get(other)).toEqual({
      source: { provider: "all", external: true },
      restored: true,
      appearanceReady: true,
    });
  }
  // Only enums under a digest reach disk: no address, environment, authority or mode.
  const text = d.text()!;
  for (const secret of ["192.0.2", "env-a", "auth-a", "direct", "project", "mode"])
    expect(text).not.toContain(secret);
  expect(d.stored()).toEqual([
    [
      await sha256(PAIRED_DISPLAY_KEY + "\n" + A),
      { appearance: "shiro-sprite", provider: "codex", external: true },
    ],
  ]);
  expect(Object.keys(JSON.parse(text))).toEqual(["v", "scopes"]);
});

test("turning external sessions off is remembered against the default", async () => {
  const d = disk();
  const first = new PairedDisplayStore(d.storage, sha256);
  await first.restore(A);
  first.chooseSource(A, { provider: "all", external: false });
  await first.flush();
  const cold = new PairedDisplayStore(d.storage, sha256);
  await cold.restore(A);
  expect(cold.get(A).source).toEqual({ provider: "all", external: false });
});

test("a slow read never undoes a tap or a Host answer, and each side keeps its own field", async () => {
  const d = disk();
  const seed = new PairedDisplayStore(d.storage, sha256);
  seed.chooseSource(A, { provider: "claude", external: true });
  seed.confirmAppearance(A, "maki-sprite");
  await seed.restore(A);
  await seed.flush();
  d.log.length = 0;

  const held = gate();
  d.io.readGate = held.promise;
  const store = new PairedDisplayStore(d.storage, sha256);
  const restoring = store.restore(A);
  store.chooseSource(A, { provider: "codeshell", external: false });
  expect(store.get(A).source).toEqual({ provider: "codeshell", external: false });
  held.open();
  await restoring;
  // The tap wins source; disk still supplies the appearance nobody answered yet.
  expect(store.get(A)).toMatchObject({
    appearance: "maki-sprite",
    source: { provider: "codeshell", external: false },
  });

  const later = gate();
  d.io.readGate = later.promise;
  const third = new PairedDisplayStore(d.storage, sha256);
  const pending = third.restore(A);
  third.beginAppearanceRead(A)("x-sprite");
  later.open();
  await pending;
  // The Host said "no known character": default portrait, disk value not resurrected.
  expect(third.get(A).appearance).toBeUndefined();
  expect(third.get(A).source).toEqual({ provider: "codeshell", external: false });
  await third.flush();
  expect(d.stored()[0][1]).toEqual({ provider: "codeshell", external: false });
});

test("rapid taps land in order and unchanged values are not written again", async () => {
  const d = disk();
  const store = new PairedDisplayStore(d.storage, sha256);
  await store.restore(A);
  const held = gate();
  d.io.writeGate = held.promise;
  store.chooseSource(A, { provider: "codex", external: true });
  await tick();
  store.chooseSource(A, { provider: "claude", external: true });
  store.chooseSource(A, { provider: "codeshell", external: true });
  store.chooseSource(A, { provider: "codeshell", external: false });
  held.open();
  await store.flush();
  expect(d.stored()[0][1]).toEqual({ provider: "codeshell", external: false });
  expect(d.log.filter((x) => x === "set").length).toBe(2);

  d.log.length = 0;
  store.chooseSource(A, { provider: "codeshell", external: false });
  store.confirmAppearance(A, "mimi-sprite");
  await store.flush();
  store.confirmAppearance(A, "mimi-sprite");
  store.beginAppearanceRead(A)("mimi-sprite");
  await store.restore(A);
  await store.flush();
  expect(d.log).toEqual(["set"]);
  // A fresh run that changes nothing reads once and writes nothing.
  d.log.length = 0;
  const again = new PairedDisplayStore(d.storage, sha256);
  await again.restore(A);
  again.chooseSource(A, { provider: "codeshell", external: false });
  await again.flush();
  expect(d.log).toEqual(["get"]);
});

test("settings confirmation outranks every read started before it, in any order", async () => {
  const store = new PairedDisplayStore(disk().storage, sha256);
  await store.restore(A);
  const previousVisit = store.beginAppearanceRead(A);
  const workbench = store.beginAppearanceRead(A);
  const settingsView = store.beginAppearanceRead(A);
  workbench("maki-sprite");
  previousVisit("mimi-sprite");
  expect(store.get(A).appearance).toBe("maki-sprite");
  store.confirmAppearance(A, "shiro-sprite");
  settingsView("maki-sprite");
  expect(store.get(A).appearance).toBe("shiro-sprite");
  const next = store.beginAppearanceRead(A);
  next("maki-sprite");
  expect(store.get(A).appearance).toBe("maki-sprite");
});

test("forgetting one identity or all of them is final, even with writes and reads in flight", async () => {
  const d = disk();
  const store = new PairedDisplayStore(d.storage, sha256);
  await Promise.all([store.restore(A), store.restore(B)]);
  store.chooseSource(B, { provider: "codex", external: true });
  await store.flush();
  const held = gate();
  d.io.writeGate = held.promise;
  store.chooseSource(A, { provider: "claude", external: true });
  const late = store.beginAppearanceRead(A);
  const forgetting = store.forget(A);
  late("maki-sprite");
  store.chooseSource(A, { provider: "all", external: true });
  expect(store.get(A)).toMatchObject({ source: { provider: "all", external: true } });
  held.open();
  await forgetting;
  await store.flush();
  // Only B remains; A's earlier write and the late read did not come back.
  expect(d.stored().map((x: unknown[]) => x[1])).toEqual([{ provider: "codex", external: true }]);
  const cold = new PairedDisplayStore(d.storage, sha256);
  await cold.restore(A);
  expect(cold.get(A).appearance).toBeUndefined();
  expect(cold.get(A).source.provider).toBe("all");

  // Forgetting an identity this run never showed still removes its entry.
  const fresh = new PairedDisplayStore(d.storage, sha256);
  await fresh.forget(B);
  expect(d.text()).toBeUndefined();

  // Sign-out while the first read is still pending: nothing read later is restored.
  const seeded = new PairedDisplayStore(d.storage, sha256);
  await seeded.restore(A);
  seeded.confirmAppearance(A, "shiro-sprite");
  await seeded.flush();
  const slow = gate();
  d.io.readGate = slow.promise;
  const out = new PairedDisplayStore(d.storage, sha256);
  const restoring = out.restore(A);
  const signingOut = out.forgetAll();
  slow.open();
  await Promise.all([restoring, signingOut]);
  expect(out.get(A).appearance).toBeUndefined();
  expect(d.text()).toBeUndefined();
  expect(d.log.at(-1)).toBe("remove");
});

test("only known enums are kept; damaged, foreign or unavailable storage degrades safely", async () => {
  for (const value of ["", "mimi", "__proto__", "constructor", " shiro-sprite", 1, null, {}])
    expect(pairedAppearance(value)).toBeUndefined();
  expect(drawerSource({ provider: "codex", external: false })).toEqual({
    provider: "all",
    external: false,
  });
  expect(drawerSource({ provider: "codeshell", external: false })).toEqual({
    provider: "codeshell",
    external: false,
  });
  for (const value of [
    { provider: "toString", external: true },
    { provider: "codex", external: "true" },
    { provider: "codex" },
    "codex",
    null,
  ])
    expect(drawerSource(value)).toBeUndefined();

  const digestA = await sha256(PAIRED_DISPLAY_KEY + "\n" + A);
  const damaged = JSON.stringify({
    v: 1,
    scopes: [
      ["not-a-digest", { appearance: "maki-sprite" }],
      [
        digestA,
        { appearance: "/fixture/evil.png", provider: "codex", external: false, path: "/x" },
      ],
    ],
  });
  for (const initial of ["{not json", "[]", '"x"', damaged]) {
    const d = disk(initial);
    const store = new PairedDisplayStore(d.storage, sha256);
    await store.restore(A);
    // The damaged entry still says external sessions were turned off.
    expect(store.get(A)).toEqual({
      source: { provider: "all", external: initial !== damaged },
      restored: true,
      appearanceReady: true,
    });
    store.chooseSource(A, { provider: "toString", external: true });
    store.confirmAppearance(A, "https://example.invalid/a.png");
    await store.flush();
    expect(d.text() === undefined || !d.text()!.includes("example")).toBe(true);
  }

  // A different version under this key is left untouched; this run still works in memory.
  const future = JSON.stringify({ v: 2, scopes: [] });
  const d2 = disk(future);
  const store2 = new PairedDisplayStore(d2.storage, sha256);
  await store2.restore(A);
  store2.chooseSource(A, { provider: "claude", external: true });
  await store2.flush();
  expect(d2.text()).toBe(future);
  expect(store2.get(A).source.provider).toBe("claude");

  // Unreadable storage, failing writes, a missing or malformed digest: memory only.
  const seeded = disk(JSON.stringify({ v: 1, scopes: [[digestA, { appearance: "maki-sprite" }]] }));
  seeded.io.failRead = true;
  const unreadable = new PairedDisplayStore(seeded.storage, sha256);
  await unreadable.restore(A);
  unreadable.chooseSource(A, { provider: "codex", external: true });
  await unreadable.flush();
  expect(seeded.log).toEqual(["get"]);
  expect(unreadable.get(A)).toMatchObject({ source: { provider: "codex" }, restored: true });

  const full = disk();
  full.io.failWrite = true;
  const failing = new PairedDisplayStore(full.storage, sha256);
  await failing.restore(A);
  failing.confirmAppearance(A, "shiro-sprite");
  await failing.flush();
  expect(failing.get(A).appearance).toBe("shiro-sprite");
  full.io.failWrite = false;
  failing.chooseSource(A, { provider: "codeshell", external: false });
  await failing.flush();
  expect(full.stored()[0][1]).toEqual({
    appearance: "shiro-sprite",
    provider: "codeshell",
    external: false,
  });

  for (const digest of [
    async () => Promise.reject(Error("insecure origin")),
    async () => "A".repeat(64),
    () => {
      throw Error("sync");
    },
  ] as Array<(text: string) => Promise<string>>) {
    const d = disk();
    const store = new PairedDisplayStore(d.storage, digest);
    await store.restore(A);
    store.confirmAppearance(A, "maki-sprite");
    await store.flush();
    expect(store.get(A).appearance).toBe("maki-sprite");
    expect(d.text()).toBeUndefined();
  }
});

test("at most eight identities are kept, most recently changed first", async () => {
  const d = disk();
  const store = new PairedDisplayStore(d.storage, sha256);
  const owners = Array.from({ length: 10 }, (_, i) => displayOwner("o", "direct", "e", "a" + i)!);
  for (const owner of owners) {
    await store.restore(owner);
    store.confirmAppearance(owner, "shiro-sprite");
  }
  await store.flush();
  const kept = d.stored().map((x: string[]) => x[0]);
  expect(kept.length).toBe(8);
  expect(kept[0]).toBe(await sha256(PAIRED_DISPLAY_KEY + "\n" + owners[9]));
  const cold = new PairedDisplayStore(d.storage, sha256);
  await cold.restore(owners[0]);
  await cold.restore(owners[2]);
  expect(cold.get(owners[0]).appearance).toBeUndefined();
  expect(cold.get(owners[2]).appearance).toBe("shiro-sprite");
});

test("the hook isolates identities at once, keeps stable callbacks and drops replies for others", async () => {
  ensureMiniDom();
  const d = disk();
  const seed = new PairedDisplayStore(d.storage, sha256);
  await seed.restore(A);
  seed.chooseSource(A, { provider: "codex", external: true });
  seed.confirmAppearance(A, "shiro-sprite");
  await seed.flush();
  d.log.length = 0;

  const store = new PairedDisplayStore(d.storage, sha256);
  let owner: string | undefined;
  const seen: Array<ReturnType<typeof usePairedDisplayStore>> = [];
  function Probe() {
    seen.push(usePairedDisplayStore(store, owner));
    return null;
  }
  const root = createRoot(document.createElement("div") as never);
  const render = () =>
    act(async () => {
      root.render(React.createElement(Probe));
      await tick();
    });
  await render();
  // Unverified: defaults, no disk access, choices ignored.
  expect(seen.at(-1)).toMatchObject({ source: { provider: "all" }, restored: false });
  seen.at(-1)!.chooseSource({ provider: "claude", external: true });
  expect(d.log).toEqual([]);

  owner = A;
  await render();
  const restored = seen.at(-1)!;
  expect(restored).toMatchObject({
    appearance: "shiro-sprite",
    source: { provider: "codex", external: true },
    restored: true,
  });
  const reply = restored.beginAppearanceRead();

  owner = undefined; // Disconnected: hidden immediately, disk untouched.
  await render();
  expect(seen.at(-1)!.appearance).toBeUndefined();
  owner = B;
  await render();
  expect(seen.at(-1)).toMatchObject({ source: { provider: "all" }, restored: true });
  reply("maki-sprite"); // Started under A, answered after the switch: ignored.
  await act(async () => seen.at(-1)!.chooseSource({ provider: "codeshell", external: false }));
  owner = A; // Same identity back: restored from memory at once.
  await render();
  expect(seen.at(-1)).toMatchObject({
    appearance: "shiro-sprite",
    source: { provider: "codex", external: true },
  });
  // A → B → A: the reply begun during the first showing of A is still void.
  await act(async () => reply("maki-sprite"));
  expect(seen.at(-1)!.appearance).toBe("shiro-sprite");
  for (const name of ["chooseSource", "beginAppearanceRead", "beginAppearanceWrite"] as const)
    expect(new Set(seen.map((value) => value[name])).size).toBe(1);

  const saved = seen.at(-1)!.beginAppearanceWrite();
  await act(async () => saved("maki-sprite"));
  expect(seen.at(-1)!.appearance).toBe("maki-sprite");
  await act(async () => root.unmount());
  await store.flush();
  const cold = new PairedDisplayStore(d.storage, sha256);
  await Promise.all([cold.restore(A), cold.restore(B)]);
  expect(cold.get(A).appearance).toBe("maki-sprite");
  expect(cold.get(B).source).toEqual({ provider: "codeshell", external: false });
});

test("a confirmed write outranks earlier reads but not a forget, and its identity is fixed at start", async () => {
  const d = disk();
  const store = new PairedDisplayStore(d.storage, sha256);
  await store.restore(A);
  const before = store.beginAppearanceRead(A);
  const write = store.beginAppearanceWrite(A);
  const during = store.beginAppearanceRead(A);
  during("shiro-sprite"); // A read begun while the PUT was in flight answers first.
  write("maki-sprite"); // The PUT's confirmation still wins over it.
  before("mimi-sprite");
  expect(store.get(A).appearance).toBe("maki-sprite");

  const lost = store.beginAppearanceWrite(A);
  await store.forget(A);
  lost("shiro-sprite"); // Answered after the identity was forgotten: void.
  await store.flush();
  expect(store.get(A).appearance).toBeUndefined();
  expect(d.text()).toBeUndefined();
});

test("the character is withheld until known, and a slow disk yields to the computer's answer", async () => {
  const d = disk();
  const seed = new PairedDisplayStore(d.storage, sha256);
  await seed.restore(A);
  seed.confirmAppearance(A, "shiro-sprite");
  await seed.flush();
  const held = gate();
  d.io.readGate = held.promise;
  const store = new PairedDisplayStore(d.storage, sha256);
  const restoring = store.restore(A);
  await tick();
  expect(store.get(A)).toMatchObject({ appearanceReady: false, restored: false });
  store.beginAppearanceRead(A)("maki-sprite");
  expect(store.get(A)).toMatchObject({ appearance: "maki-sprite", appearanceReady: true });
  held.open();
  await restoring;
  expect(store.get(A).appearance).toBe("maki-sprite");

  // A fresh identity with nothing stored is ready (default) once disk has answered.
  await store.restore(B);
  expect(store.get(B)).toMatchObject({ appearance: undefined, appearanceReady: true });
});

test("memory keeps a bounded number of identities without losing what disk holds", async () => {
  const d = disk();
  const store = new PairedDisplayStore(d.storage, sha256);
  const owners = Array.from({ length: 20 }, (_, i) => displayOwner("o", "direct", "e", "m" + i)!);
  for (const owner of owners) {
    await store.restore(owner);
    store.confirmAppearance(owner, "maki-sprite");
  }
  await store.flush();
  expect((store as unknown as { scopes: Map<string, unknown> }).scopes.size).toBe(8);
  // An evicted identity still on disk comes back; a late answer to its old scope is ignored.
  const evicted = owners[15];
  const late = store.beginAppearanceRead(owners[19]);
  for (const owner of owners.slice(0, 8)) await store.restore(owner);
  late("shiro-sprite");
  await store.restore(evicted);
  expect(store.get(evicted).appearance).toBe("maki-sprite");
  await store.restore(owners[19]);
  expect(store.get(owners[19]).appearance).toBe("maki-sprite");
});
