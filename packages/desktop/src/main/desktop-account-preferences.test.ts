import { expect, test } from "bun:test";
import type { NativeContextRequest, NativeContextResult } from "@cjhyy/code-shell-server/account";
import type { AccountPreferences, PreferenceModule } from "@cjhyy/code-shell-web/account";
import { DesktopAccountPreferences } from "./desktop-account-preferences.js";

const subject = {
  accountOrigin: "https://account.example",
  accountId: "11111111-1111-4111-8111-111111111111",
};
const identity = { origin: subject.accountOrigin, accountId: subject.accountId };
const root = "22222222-2222-4222-8222-222222222222";
function fixture() {
  let signed = true,
    generation = 1,
    available = true,
    revision = 0,
    delayRead: Promise<void> | undefined;
  let data: AccountPreferences = { themeMode: "dark" };
  const calls: NativeContextRequest[] = [];
  const module = (): PreferenceModule => ({
    status: "ready",
    revision: String(revision),
    data: { ...data },
  });
  const service = new DesktopAccountPreferences(
    {
      preferenceAuthority: () => (signed ? { subject, root, generation } : undefined),
      context: async (input): Promise<NativeContextResult> => {
        calls.push(input);
        if (input.op === "read") {
          const value = {
            op: "read" as const,
            subject,
            root,
            revision: String(revision),
            preferences: module(),
          };
          await delayRead;
          return value;
        }
        if (input.revision !== String(revision))
          return { op: "patch", root, subject, conflict: true, module: module() };
        data = Object.fromEntries(
          Object.entries({ ...data, ...input.patch }).filter(([, v]) => v !== null),
        );
        ++revision;
        return { op: "patch", root, subject, conflict: false, module: module() };
      },
    },
    () => available,
    () => {},
  );
  return {
    service,
    calls,
    signOut() {
      signed = false;
      ++generation;
      service.reconcile();
    },
    availability(ready: boolean) {
      available = ready;
      service.availability(ready ? "ready" : "hidden");
    },
    slow(read: Promise<void>) {
      delayRead = read;
    },
  };
}
async function ready(f: ReturnType<typeof fixture>) {
  const binding = f.service.snapshot().binding!;
  return f.service.request({ op: "refresh", binding });
}
test("local status and entitlement alone do not start network reads; explicit resume enables an account", async () => {
  const f = fixture();
  await f.service.request({ op: "snapshot" });
  f.availability(true);
  expect(f.calls).toHaveLength(0);
  f.availability(false);
  f.service.activate(identity);
  expect(f.calls).toHaveLength(0);
  f.availability(true);
  const first = await ready(f);
  expect(first.module?.status).toBe("ready");
  expect(f.calls).toHaveLength(1);
  f.availability(false);
  expect(f.service.snapshot().module).toBeUndefined();
  f.availability(true);
  await ready(f);
  expect(f.service.snapshot().binding).not.toBe(first.binding);
  f.signOut();
  f.availability(true);
  expect(f.service.snapshot().binding).toBeUndefined();
  await expect(f.service.request({ op: "refresh", binding: first.binding! })).rejects.toThrow();
});
test("a stale second window retains the remote value until an explicit edit on the current revision", async () => {
  const f = fixture();
  f.service.activate(identity);
  const first = await ready(f);
  const save = {
    op: "save" as const,
    binding: first.binding!,
    revision: first.module!.revision,
    patch: { uiLanguage: "en" as const },
  };
  const second = await f.service.request(save);
  await expect(f.service.request({ ...save, patch: { uiLanguage: "zh" } })).rejects.toThrow();
  await expect(
    f.service.request({ op: "keep", binding: first.binding!, revision: first.module!.revision }),
  ).rejects.toThrow();
  expect(f.service.display()).toEqual({
    sequence: second.sequence,
    themeMode: "dark",
    uiLanguage: "en",
  });
  expect(f.calls.filter((x) => x.op === "patch")).toHaveLength(1);
  const third = await f.service.request({
    ...save,
    revision: second.module!.revision,
    patch: { uiLanguage: "zh" },
  });
  expect(third.module).toMatchObject({ data: { themeMode: "dark", uiLanguage: "zh" } });
});
test("logout fences a late read and old window writes", async () => {
  const f = fixture();
  let resolve!: () => void;
  f.slow(new Promise((r) => (resolve = r)));
  f.service.activate(identity);
  const binding = f.service.snapshot().binding!;
  const loading = ready(f);
  f.signOut();
  resolve();
  await loading;
  expect(f.service.snapshot().module).toBeUndefined();
  await expect(
    f.service.request({ op: "save", binding, revision: "0", patch: { themeMode: "dark" } }),
  ).rejects.toThrow();
  expect(f.calls.some((c) => c.op === "patch")).toBe(false);
});
