import { expect, test } from "bun:test";
import {
  ApplicationGrants,
  parseApplicationIdentity,
  type ProtectedAppAnswer,
  type ProtectedAppRequest,
} from "./app-grants.js";
import { PROTECTED_APPS, type ProtectedAppId } from "../../shared/protected-apps.js";
import { applicationTarget } from "./input-gate-policy.js";
import { protectedAppApprovalRequest } from "./protected-app-confirmation.js";

const target = { kind: "pid", value: "51" } as const;
function fixture(identify?: () => Promise<void>) {
  const app = {
    bundle: "com.apple.calculator",
    path: "/System/Applications/Calculator.app",
    requirement: "identifier Calculator and anchor apple",
  };
  const allowed = new Set<ProtectedAppId>();
  const asked: ProtectedAppRequest[] = [];
  let answer: (signal: AbortSignal) => Promise<ProtectedAppAnswer> = async () => "denied";
  const grants = new ApplicationGrants(
    async () => {
      await identify?.();
      return { ...app };
    },
    {
      allowed: (id) => allowed.has(id),
      confirm: (request, signal) => {
        asked.push(request);
        return answer(signal);
      },
    },
  );
  const dispatch = (session: string, operation: string, socket = new AbortController().signal) =>
    grants.authorize(target, session, operation, socket);
  const general = (session: string) =>
    grants.authorize(undefined, session, "general", new AbortController().signal);
  const answers = (next: typeof answer) => void (answer = next);
  return { app, grants, dispatch, general, allowed, asked, answers };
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

test("every protected application asks by default and stays closed without a yes", async () => {
  const f = fixture();
  f.grants.begin("a");
  for (const { id } of PROTECTED_APPS) {
    f.app.bundle = id;
    for (const [answer, refusal] of [
      ["denied", "protected-app-denied"],
      ["timed-out", "protected-app-timed-out"],
      ["unanswered", "protected-app-unanswered"],
    ] as const) {
      f.answers(async () => answer);
      expect(await f.dispatch("a", answer)).toBe(refusal);
    }
    f.answers(async () => {
      throw new Error("router gone");
    });
    expect(await f.dispatch("a", "broken")).toBe("protected-app-unanswered");
  }
  expect(new Set(f.asked.map(({ app }) => app))).toEqual(new Set(PROTECTED_APPS.map((p) => p.id)));
  // The real bundle ids are mixed case, and a development build runs as Electron.
  f.asked.length = 0;
  for (const bundle of ["com.apple.Terminal", "com.cjhyy.codeshell", "com.github.Electron"]) {
    f.app.bundle = bundle;
    await f.dispatch("a", bundle);
  }
  expect(f.asked.map(({ app }) => app)).toEqual(["com.apple.terminal", "codeshell", "codeshell"]);
});

test.each([
  ["com.cmuxterm.app", "cmux"],
  ["com.cmuxterm.app.debug", "cmux"],
  ["com.cmuxterm.app.nightly", "cmux"],
  ["com.cmuxterm.app.rc", "cmux"],
  ["com.github.wez.wezterm", "WezTerm"],
  ["co.zeit.hyper", "Hyper"],
  ["org.tabby", "Tabby"],
  ["com.raphaelamorim.rio", "Rio"],
  ["dev.commandline.waveterm", "Wave"],
  ["dev.warp.Warp-Preview", "Warp"],
  ["dev.warp.WarpOss", "Warp"],
  ["com.mitchellh.ghostty.debug", "Ghostty"],
  ["net.kovidgoyal.kitty-quick-access", "kitty"],
])("the terminal %s asks first, as %s", async (bundle, name) => {
  const f = fixture();
  f.app.bundle = bundle;
  f.grants.begin("a");
  expect(await f.dispatch("a", "1")).toBe("protected-app-denied");
  expect(protectedAppApprovalRequest(f.asked[0]!).toolName).toBe(`Computer use: ${name}`);
});

test("once allows exactly one call; a session answer lasts across turns and ends with the session", async () => {
  const f = fixture();
  f.app.bundle = "com.apple.Terminal";
  f.grants.begin("a");
  f.answers(async () => "once");
  expect(await f.dispatch("a", "1")).toBe("allowed");
  f.grants.release("1");
  f.answers(async () => "denied");
  expect(await f.dispatch("a", "2")).toBe("protected-app-denied");

  f.answers(async () => "session");
  expect(await f.dispatch("a", "3")).toBe("allowed");
  f.grants.release("3");
  f.answers(async () => "denied");
  f.grants.endTurn("a");
  expect(await f.dispatch("a", "ended")).toBe("turn-ended");
  f.grants.begin("a");
  const before = f.asked.length;
  expect(await f.dispatch("a", "4")).toBe("allowed");
  f.grants.release("4");
  expect(f.asked).toHaveLength(before);
  // It covers neither another protected application nor another session.
  f.app.bundle = "com.googlecode.iterm2";
  expect(await f.dispatch("a", "other app")).toBe("protected-app-denied");
  f.app.bundle = "com.apple.Terminal";
  f.grants.begin("b");
  expect(await f.dispatch("b", "other session")).toBe("protected-app-denied");

  for (const end of ["forget", "endSessionGrants"] as const) {
    f.answers(async () => "session");
    f.grants.begin("a");
    expect(await f.dispatch("a", `grant ${end}`)).toBe("allowed");
    f.grants.release(`grant ${end}`);
    f.answers(async () => "denied");
    f.grants[end]("a");
    f.grants.begin("a");
    expect(await f.dispatch("a", `after ${end}`)).toBe("protected-app-denied");
  }
});

test("a setting opens and closes one application at once, for running sessions too", async () => {
  const f = fixture();
  f.app.bundle = "com.apple.Terminal";
  f.grants.begin("a");
  f.allowed.add("com.apple.terminal");
  expect(await f.dispatch("a", "on")).toBe("allowed");
  f.grants.release("on");
  expect(f.asked).toEqual([]);
  f.app.bundle = "com.cjhyy.codeshell";
  expect(await f.dispatch("a", "self")).toBe("protected-app-denied");
  f.app.bundle = "com.apple.Terminal";
  f.allowed.clear();
  expect(await f.dispatch("a", "off")).toBe("protected-app-denied");
  f.answers(async () => "session");
  expect(await f.dispatch("a", "session")).toBe("allowed");
  f.grants.release("session");
  f.answers(async () => "denied");
  f.grants.revoke("com.apple.terminal");
  expect(await f.dispatch("a", "revoked")).toBe("protected-app-denied");
});

test("closing an application reaches the call under way in it, and no other", async () => {
  const f = fixture();
  f.app.bundle = "com.apple.Terminal";
  f.allowed.add("com.apple.terminal");
  f.grants.begin("a");
  const revoked: string[] = [];
  const onRevoked = () => void revoked.push("first");
  const { signal } = new AbortController();
  expect(await f.grants.authorize(target, "a", "first", signal, { onRevoked })).toBe("allowed");
  f.grants.revoke("codeshell");
  expect(revoked).toEqual([]);
  f.grants.revoke("com.apple.terminal");
  expect(revoked).toEqual(["first"]);
  f.grants.release("first");
  f.grants.revoke("com.apple.terminal");
  expect(revoked).toEqual(["first"]);
});

test("a stop, an ended turn or a gone caller withdraws the question, and a late yes does nothing", async () => {
  for (const change of ["cancel", "cancelPending", "endTurn", "forget", "disconnect"] as const) {
    const f = fixture();
    f.app.bundle = "com.apple.Terminal";
    f.grants.begin("a");
    const shown = Promise.withResolvers<AbortSignal>();
    const late = Promise.withResolvers<ProtectedAppAnswer>();
    f.answers((signal) => {
      shown.resolve(signal);
      return late.promise;
    });
    const socket = new AbortController();
    const waiting = f.dispatch("a", "wait", socket.signal);
    const signal = await shown.promise;
    if (change === "disconnect") socket.abort();
    else if (change === "cancelPending") f.grants.cancelPending();
    else f.grants[change]("a");
    expect(signal.aborted).toBe(true);
    late.resolve("session");
    expect(await waiting).toBe("turn-ended");
    f.answers(async () => "denied");
    f.grants.endTurn("a");
    f.grants.begin("a");
    expect(await f.dispatch("a", "again")).toBe("protected-app-denied");
  }
});

test("an answer is for the application that was asked about, not one that took its place", async () => {
  const f = fixture();
  f.app.bundle = "com.apple.Terminal";
  f.grants.begin("a");
  f.answers(async () => {
    f.app.bundle = "com.apple.SecurityAgent";
    return "session";
  });
  expect(await f.dispatch("a", "swap")).toBe("app-unidentified");
  f.app.bundle = "com.apple.Terminal";
  f.answers(async () => "denied");
  expect(await f.dispatch("a", "after")).toBe("protected-app-denied");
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
