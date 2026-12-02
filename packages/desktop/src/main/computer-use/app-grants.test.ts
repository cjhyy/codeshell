import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApplicationGrants, type GrantScope } from "./app-grants.js";
import { applicationTarget } from "./input-gate-policy.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const target = { kind: "pid", value: "51" } as const;
function fixture(scope: GrantScope) {
  const dir = mkdtempSync(join(tmpdir(), "cs-app-grants-"));
  dirs.push(dir);
  const app = {
    bundle: "com.apple.calculator",
    path: "/System/Applications/Calculator.app",
    requirement: "identifier Calculator and anchor apple",
    launch: 1,
  };
  let calls = 0;
  const create = (choose = async () => scope as GrantScope | undefined) =>
    new ApplicationGrants(
      dir,
      async () => ({ ...app }),
      async () => {
        calls++;
        return choose();
      },
      async () => false,
    );
  const grants = create();
  const dispatch = (session: string, operation: string, socket = new AbortController().signal) =>
    grants.authorize(target, session, operation, socket);
  return { app, grants, dispatch, create, calls: () => calls };
}

test("the stream acknowledges ingress without cancelling its in-flight application grant", async () => {
  const f = fixture("turn");
  const entered = Promise.withResolvers<void>();
  const choice = Promise.withResolvers<GrantScope>();
  const grants = f.create(async () => {
    entered.resolve();
    return choice.promise;
  });
  grants.begin("a");
  const pending = grants.authorize(target, "a", "first", new AbortController().signal);
  await entered.promise;
  expect(grants.streamStarted("a")).toBe(true);
  choice.resolve("turn");
  expect(await pending).toBe(true);
  grants.release("first");
  expect(grants.list()).toHaveLength(1);
  grants.endTurn("a");
  expect(grants.list()).toHaveLength(0);
});

test("Stop before a streamed acknowledgement keeps input closed until a new run", async () => {
  const f = fixture("turn");
  f.grants.begin("a");
  f.grants.cancel("a");
  expect(f.grants.streamStarted("a")).toBe(false);
  expect(await f.dispatch("a", "late")).toBe(false);
  expect(f.calls()).toBe(0);
  f.grants.endTurn("a");
  expect(f.grants.streamStarted("a")).toBe(true);
  expect(await f.dispatch("a", "queued")).toBe(true);
});

for (const scope of ["turn", "session", "always"] as const) {
  test(scope + " grant has the selected lifetime and settings revocation applies", async () => {
    const f = fixture(scope);
    f.grants.begin("a");
    expect(await f.dispatch("a", "first")).toBe(true);
    expect(f.calls()).toBe(1);
    f.grants.release("first");
    expect(await f.dispatch("a", "second")).toBe(true);
    expect(f.calls()).toBe(1);
    f.grants.release("second");
    f.grants.endTurn("a");
    expect(await f.dispatch("a", "ended")).toBe(false);
    f.grants.begin("a");
    expect(await f.dispatch("a", "next")).toBe(true);
    expect(f.calls()).toBe(scope === "turn" ? 2 : 1);
    f.grants.release("next");
    const reopened = f.create(async () => undefined);
    reopened.begin("b");
    expect(await reopened.authorize(target, "b", "restart", new AbortController().signal)).toBe(
      scope === "always",
    );
    const [grant] = f.grants.list();
    f.grants.revoke(grant!.id);
    expect(f.grants.list()).toEqual([]);
    expect(reopened.list()).toEqual([]);
  });
}

test("a stopped grant prompt, disconnected proxy, or replaced process cannot submit input", async () => {
  for (const change of ["stop", "disconnect", "relaunch"]) {
    const f = fixture("always");
    const entered = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<GrantScope>();
    const grants = f.create(async () => {
      entered.resolve();
      return answer.promise;
    });
    grants.begin("a");
    grants.begin("b");
    const socket = new AbortController();
    const first = grants.authorize(target, "a", "first", socket.signal);
    await entered.promise;
    expect(await grants.authorize(target, "b", "second", socket.signal)).toBe(false);
    if (change === "stop") grants.endTurn("a");
    else if (change === "disconnect") socket.abort();
    else f.app.launch++;
    answer.resolve("always");
    expect(await first).toBe(false);
    expect(grants.list()).toEqual([]);
  }
});

test("protected applications never prompt or retain a grant", async () => {
  const f = fixture("always");
  f.grants.begin("a");
  for (const bundle of [
    "com.apple.Terminal",
    "com.agilebits.onepassword7",
    "com.apple.SecurityAgent",
  ]) {
    f.app.bundle = bundle;
    expect(await f.dispatch("a", "denied")).toBe(false);
  }
  expect(f.calls()).toBe(0);
});

test("batch authorization requires one app for all reads and writes", () => {
  const steps = [{ click: { element_token: "s1:1" } }, { get_window_state: { pid: 51 } }];
  expect(applicationTarget("run_steps", { pid: 51, steps })).toEqual(target);
  expect(applicationTarget("run_steps", { pid: 50, steps })).toBeUndefined();
  expect(applicationTarget("run_steps", { steps: [{ click: { pid: 51 } }] })).toEqual(target);
  expect(applicationTarget("run_steps", { pid: 51, steps, observe: { pid: 52 } })).toBeUndefined();
  expect(
    applicationTarget("run_steps", { pid: 51, steps: [{ ...steps[0], expect: { pid: 9 } }] }),
  ).toBeUndefined();
  expect(
    applicationTarget("click", { target: { kind: "window", pid: 51 }, pid: 52 }),
  ).toBeUndefined();
  expect(applicationTarget("click", { scope: "desktop", pid: 51 })).toBeUndefined();
});
