import { expect, test } from "bun:test";
import { AccountPreferencesController } from "./useAccountPreferences.js";
import {
  parseAccountContext,
  readAccountContextJson,
  type PreferenceModule,
  type AccountPreferences,
} from "../src/account/context.js";

const a = {
  accountOrigin: "https://account.example",
  accountId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
};
const b = { ...a, accountId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" };
const ready = (revision: string, data: AccountPreferences): PreferenceModule => ({
  revision,
  status: "ready",
  data,
});
const snapshot = (preferences: PreferenceModule) => ({
  revision: preferences.revision,
  preferences,
});
function defer<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("a late response for A cannot apply after switching A to B and back to A", async () => {
  const reads: ReturnType<typeof defer<ReturnType<typeof snapshot>>>[] = [];
  const changes: Array<string | undefined> = [];
  const view = new AccountPreferencesController(
    {
      readContext: async () => {
        const d = defer<ReturnType<typeof snapshot>>();
        reads.push(d);
        return d.promise;
      },
      patchPreferences: async () => {
        throw Error("unused");
      },
    },
    (t) => changes.push(t),
  );
  view.bind(a, "first");
  const first = view.refresh();
  view.bind(b, "second");
  const second = view.refresh();
  view.bind(a, "third");
  const third = view.refresh();
  expect(reads.length).toBe(3);
  reads[2]!.resolve(snapshot(ready("three", { themeMode: "light" })));
  await third;
  reads[0]!.resolve(snapshot(ready("one", { themeMode: "dark" })));
  await first;
  reads[1]!.resolve(snapshot(ready("two", { themeMode: "system" })));
  await second;
  expect(view.snapshot().module?.revision).toBe("three");
  expect(changes.at(-1)).toBe("light");
  view.bind();
  expect(view.snapshot().module).toBeUndefined();
  expect(changes.at(-1)).toBeUndefined();
});

test("a late write after logout cannot apply its result or retry for another session", async () => {
  const pending = defer<{ conflict: boolean; module: PreferenceModule }>();
  let writes = 0;
  const controller = new AccountPreferencesController(
    {
      readContext: async (subject) =>
        snapshot(
          ready(subject.accountId, subject.accountId === b.accountId ? { themeMode: "light" } : {}),
        ),
      patchPreferences: async () => {
        writes++;
        return pending.promise;
      },
    },
    () => {},
  );
  controller.bind(a, "old");
  await controller.refresh();
  const saving = controller.save({ themeMode: "dark" });
  controller.bind();
  controller.bind(b, "new");
  await controller.refresh();
  pending.resolve({ conflict: true, module: ready("unrelated", {}) });
  await saving;
  expect(writes).toBe(1);
  expect(controller.snapshot().module).toEqual(ready(b.accountId, { themeMode: "light" }));
  expect(controller.snapshot().conflict).toBeUndefined();
});

test("disjoint fields merge once while changing the same field preserves the local choice", async () => {
  let remote = ready("old", { themeMode: "system" }),
    calls = 0;
  const view = new AccountPreferencesController(
    {
      readContext: async () => snapshot(remote),
      patchPreferences: async (_subject, _root, revision, _id, patch) => {
        calls++;
        if (revision !== remote.revision) return { conflict: true, module: remote };
        remote = ready("saved", { themeMode: "dark", uiLanguage: patch.uiLanguage ?? undefined });
        return { conflict: false, module: remote };
      },
    },
    () => {},
  );
  view.bind(a, "root");
  await view.refresh();
  remote = ready("new", { themeMode: "dark" });
  await view.save({ uiLanguage: "zh" });
  expect(calls).toBe(2);
  expect(view.snapshot().module).toEqual(ready("saved", { themeMode: "dark", uiLanguage: "zh" }));
  remote = ready("other", { themeMode: "system", uiLanguage: "zh" });
  await view.save({ themeMode: "light" });
  expect(calls).toBe(3);
  expect(view.snapshot().conflict).toEqual({ themeMode: "light" });
  view.keepRemote();
  expect(view.snapshot().conflict).toBeUndefined();
});

test("a lost write acknowledgement reconciles without a second write", async () => {
  let remote = ready("old", {}),
    offline = false,
    writes = 0;
  const view = new AccountPreferencesController(
    {
      readContext: async () => {
        if (offline) throw Error("offline");
        return snapshot(remote);
      },
      patchPreferences: async () => {
        writes++;
        remote = ready("saved", { themeMode: "dark" });
        offline = true;
        throw Error("lost");
      },
    },
    () => {},
  );
  view.bind(a, "root");
  await view.refresh();
  await view.save({ themeMode: "dark" });
  expect(view.snapshot().uncertain).toEqual({ themeMode: "dark" });
  await view.save({ themeMode: "light" });
  expect(writes).toBe(1);
  offline = false;
  await view.refresh();
  expect(view.snapshot().uncertain).toBeUndefined();
  expect(view.snapshot().conflict).toBeUndefined();
  expect(view.snapshot().module).toEqual(remote);
  expect(writes).toBe(1);
});

test("context origin, module version and streamed response size are checked independently", async () => {
  const raw = {
    version: 1,
    contextRevision: "snapshot",
    subject: a,
    modules: {
      "future-module": { schemaVersion: 9 },
      "codeshell.ui.preferences": {
        schemaVersion: 9,
        scope: { kind: "account" },
        status: "ready",
        revision: "future",
        data: { themeMode: "dark" },
      },
    },
  };
  expect(parseAccountContext(raw, a).preferences).toBeUndefined();
  expect(() =>
    parseAccountContext(raw, { ...a, accountOrigin: "https://another.example" }),
  ).toThrow();
  expect(() => parseAccountContext(raw, b)).toThrow();
  await expect(readAccountContextJson(new Response("x".repeat(128 * 1024 + 1)))).rejects.toThrow();
  expect(await readAccountContextJson(new Response(JSON.stringify(raw)))).toEqual(raw);
});
