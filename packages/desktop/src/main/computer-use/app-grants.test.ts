import { expect, test } from "bun:test";
import { ApplicationGrants, parseApplicationIdentity } from "./app-grants.js";
import { applicationTarget } from "./input-gate-policy.js";

const target = { kind: "pid", value: "51" } as const;
function fixture(identify?: () => Promise<void>) {
  const app = {
    bundle: "com.apple.calculator",
    path: "/System/Applications/Calculator.app",
    requirement: "identifier Calculator and anchor apple",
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
  const general = (session: string) =>
    grants.authorize(undefined, session, "general", new AbortController().signal);
  return { app, grants, dispatch, general, block: (value: boolean) => void (selfBlocked = value) };
}

test("a live turn controls any application without a prompt, one operation per app at a time", async () => {
  const f = fixture();
  expect(await f.dispatch("a", "idle")).toBe("turn-ended");
  f.grants.begin("a");
  expect(await f.dispatch("a", "first")).toBe("allowed");
  expect(await f.dispatch("a", "overlap")).toBe("app-busy");
  f.grants.release("first");
  expect(await f.dispatch("a", "second")).toBe("allowed");
  f.grants.release("second");
  f.grants.endTurn("a");
  expect(await f.dispatch("a", "ended")).toBe("turn-ended");
  f.grants.begin("a");
  expect(await f.dispatch("a", "next")).toBe("allowed");
});

test("the stream acknowledges ingress without closing the turn", async () => {
  const f = fixture();
  f.grants.begin("a");
  expect(f.grants.streamStarted("a")).toBe(true);
  expect(await f.dispatch("a", "first")).toBe("allowed");
});

test("Stop before a streamed acknowledgement keeps input closed until a new run", async () => {
  const f = fixture();
  f.grants.begin("a");
  f.grants.cancel("a");
  expect(f.grants.streamStarted("a")).toBe(false);
  expect(await f.dispatch("a", "late")).toBe("turn-ended");
  f.grants.endTurn("a");
  expect(f.grants.streamStarted("a")).toBe(true);
  expect(await f.dispatch("a", "queued")).toBe("allowed");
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
    expect(await f.dispatch("a", "second", socket.signal)).toBe("app-busy");
    if (change === "stop") f.grants.endTurn("a");
    else socket.abort();
    resolved.resolve();
    expect(await first).toBe("turn-ended");
  }
});

test("protected applications and CodeShell's own pending approval are always refused", async () => {
  const f = fixture();
  f.grants.begin("a");
  for (const bundle of [
    "com.apple.Terminal",
    "com.googlecode.iterm2",
    "com.apple.loginwindow",
    "com.apple.SecurityAgent",
  ]) {
    f.app.bundle = bundle;
    expect(await f.dispatch("a", "denied")).toBe("app-protected");
  }
  f.app.bundle = "com.cjhyy.codeshell";
  f.block(true);
  expect(await f.dispatch("a", "approval")).toBe("approval-pending");
  f.block(false);
  expect(await f.dispatch("a", "self")).toBe("allowed");
});

test("password managers are ordinary applications", async () => {
  const f = fixture();
  f.grants.begin("a");
  for (const bundle of [
    "com.1password.1password",
    "com.agilebits.onepassword7",
    "com.bitwarden.desktop",
    "org.keepassxc.keepassxc",
    "com.apple.Passwords",
    "com.apple.keychainaccess",
  ]) {
    f.app.bundle = bundle;
    expect(await f.dispatch("a", bundle)).toBe("allowed");
  }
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

test("an application that cannot be identified is refused as such, not as a missing permission", async () => {
  const f = fixture(async () => {
    throw new Error("helper timed out");
  });
  f.grants.begin("a");
  expect(await f.dispatch("a", "first")).toBe("app-unidentified");
  // The failure leaves nothing behind that would refuse the retry as busy.
  expect(await f.dispatch("a", "retry")).toBe("app-unidentified");
});

test("a call that belongs to no application needs only a live turn", async () => {
  const f = fixture();
  expect(await f.general("a")).toBe("turn-ended");
  f.grants.begin("a");
  expect(await f.dispatch("a", "app")).toBe("allowed");
  expect(await f.general("a")).toBe("allowed");
  f.grants.cancel("a");
  expect(await f.general("a")).toBe("turn-ended");
});

test("an identity needs no launch date: Finder and command-line launches report none", () => {
  const identity = {
    bundle: "com.apple.finder",
    path: "/System/Library/CoreServices/Finder.app",
    requirement: "identifier finder",
  };
  expect(parseApplicationIdentity(target, JSON.stringify(identity))).toEqual(identity);
  expect(() =>
    parseApplicationIdentity(target, JSON.stringify({ ...identity, requirement: "" })),
  ).toThrow();
  expect(() =>
    parseApplicationIdentity({ kind: "bundle", value: "com.other" }, JSON.stringify(identity)),
  ).toThrow();
});

test("clipboard and desktop reads belong to no application; desktop input stays unbound", () => {
  for (const name of ["clipboard_read", "clipboard_write", "get_desktop_state"])
    expect(applicationTarget(name, {})).toBe("no-application");
  expect(applicationTarget("parse_visual_regions", { capture_id: "c1" })).toBe("no-application");
  expect(applicationTarget("click", { scope: "desktop", x: 1, y: 2 })).toBeUndefined();
  expect(applicationTarget("click", { element_token: "s00000001:1" })).toBeUndefined();
  expect(
    applicationTarget("run_steps", { pid: 51, steps: [{ clipboard_read: {} }] }),
  ).toBeUndefined();
});
