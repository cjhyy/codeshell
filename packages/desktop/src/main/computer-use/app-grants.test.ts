import { expect, test } from "bun:test";
import { ApplicationGrants } from "./app-grants.js";
import { applicationTarget } from "./input-gate-policy.js";

const target = { kind: "pid", value: "51" } as const;
function fixture(identify?: () => Promise<void>) {
  const app = {
    bundle: "com.apple.calculator",
    path: "/System/Applications/Calculator.app",
    requirement: "identifier Calculator and anchor apple",
    launch: 1,
  };
  let selfBlocked = false;
  const grants = new ApplicationGrants(
    async () => {
      await identify?.();
      return { ...app };
    },
    async () => selfBlocked,
  );
  const dispatch = (session: string, operation: string, socket = new AbortController().signal) =>
    grants.authorize(target, session, operation, socket);
  return { app, grants, dispatch, block: (value: boolean) => void (selfBlocked = value) };
}

test("a live turn controls any application without a prompt, one operation per app at a time", async () => {
  const f = fixture();
  expect(await f.dispatch("a", "idle")).toBe(false);
  f.grants.begin("a");
  expect(await f.dispatch("a", "first")).toBe(true);
  expect(await f.dispatch("a", "overlap")).toBe(false);
  f.grants.release("first");
  expect(await f.dispatch("a", "second")).toBe(true);
  f.grants.release("second");
  f.grants.endTurn("a");
  expect(await f.dispatch("a", "ended")).toBe(false);
  f.grants.begin("a");
  expect(await f.dispatch("a", "next")).toBe(true);
});

test("the stream acknowledges ingress without closing the turn", async () => {
  const f = fixture();
  f.grants.begin("a");
  expect(f.grants.streamStarted("a")).toBe(true);
  expect(await f.dispatch("a", "first")).toBe(true);
});

test("Stop before a streamed acknowledgement keeps input closed until a new run", async () => {
  const f = fixture();
  f.grants.begin("a");
  f.grants.cancel("a");
  expect(f.grants.streamStarted("a")).toBe(false);
  expect(await f.dispatch("a", "late")).toBe(false);
  f.grants.endTurn("a");
  expect(f.grants.streamStarted("a")).toBe(true);
  expect(await f.dispatch("a", "queued")).toBe(true);
});

test("a stopped turn or disconnected proxy cannot submit input resolved in flight", async () => {
  for (const change of ["stop", "disconnect"]) {
    const entered = Promise.withResolvers<void>();
    const resolved = Promise.withResolvers<void>();
    const f = fixture(async () => {
      entered.resolve();
      await resolved.promise;
    });
    f.grants.begin("a");
    const socket = new AbortController();
    const first = f.dispatch("a", "first", socket.signal);
    await entered.promise;
    // One request per session at a time.
    expect(await f.dispatch("a", "second", socket.signal)).toBe(false);
    if (change === "stop") f.grants.endTurn("a");
    else socket.abort();
    resolved.resolve();
    expect(await first).toBe(false);
  }
});

test("protected applications and CodeShell's own pending approval are always refused", async () => {
  const f = fixture();
  f.grants.begin("a");
  for (const bundle of [
    "com.apple.Terminal",
    "com.agilebits.onepassword7",
    "com.apple.SecurityAgent",
  ]) {
    f.app.bundle = bundle;
    expect(await f.dispatch("a", "denied")).toBe(false);
  }
  f.app.bundle = "com.cjhyy.codeshell";
  f.block(true);
  expect(await f.dispatch("a", "approval")).toBe(false);
  f.block(false);
  expect(await f.dispatch("a", "self")).toBe(true);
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
