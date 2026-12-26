import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inputLane } from "./input-gate-policy.js";
import {
  launchPlace,
  launchRequest,
  launchSchema,
  showApp,
  waitForTypingPause,
  type AppWindow,
  type Launch,
} from "./launched-app.js";

const FRONT: Launch = { background: false, newInstance: false };
const BEHIND: Launch = { background: true, newInstance: false };
const window = (pid: number, extra: Partial<AppWindow> = {}): AppWindow => ({
  pid,
  window_id: 9,
  title: "Open",
  layer: 0,
  is_on_screen: true,
  on_current_space: true,
  bounds: { x: 10, y: 20, width: 300, height: 200 },
  ...extra,
});
const answer = (windows: AppWindow[] = [], extra: object = {}) => ({
  jsonrpc: "2.0",
  id: 1,
  result: {
    content: [{ type: "text", text: "Launched Editor (pid 7) in background." }],
    structuredContent: {
      bundle_id: "test.editor",
      name: "Editor",
      pid: 7,
      windows,
      launch_state: { process_running: true, requested: true, window_ready: !!windows.length },
      self_activation_suppressed: true,
      ...extra,
    },
  },
});

/** An application that shows its window only once somebody opens it. */
function shyApp(shown: AppWindow[] = [window(7)], needsFront = false) {
  const opened: string[][] = [];
  const fronted: number[][] = [];
  let clock = 0;
  const there = () => opened.some((args) => !needsFront || args[0] !== "-g");
  return {
    opened,
    fronted,
    stopped: () => false,
    place: async (): Promise<"front" | "background" | undefined> => "front",
    executable: async (): Promise<string | undefined> => undefined,
    open: async (args: string[]) => void opened.push(args),
    front: async (pid: number, id: number) => {
      fronted.push([pid, id]);
      return true;
    },
    list: async (query: { pid?: number; app?: string }) =>
      there() ? shown.filter((w) => query.app || w.pid === query.pid) : [],
    now: () => clock,
    sleep: async (ms: number) => void (clock += ms),
  };
}
const facts = (shown: { response: object } | undefined) =>
  (shown as any).response.result.structuredContent;
const text = (shown: { response: object } | undefined) =>
  (shown as any).response.result.content[0].text as string;

test("an application without a window gets one, and the driver itself brings it to the front", async () => {
  const app = shyApp();
  const shown = await showApp(answer(), FRONT, app);
  // The driver pushes back an application that somebody else put in front.
  expect(app.opened).toEqual([["-g", "-b", "test.editor"]]);
  expect(app.fronted).toEqual([[7, 9]]);
  expect(shown).toMatchObject({ window: { pid: 7, window_id: 9 }, front: true });
  expect(facts(shown)).toMatchObject({
    pid: 7,
    windows: [{ window_id: 9 }],
    launch_state: { window_ready: true },
    in_front: true,
  });
  expect(facts(shown).self_activation_suppressed).toBeUndefined();
  expect(text(shown)).toContain("window_id: 9");
  expect(text(shown)).not.toContain("in background");
});

test("a window that is there already is only brought to the front, the nearest one first", async () => {
  const app = shyApp();
  const there = [window(7, { window_id: 1, z_index: 3 }), window(7, { window_id: 2, z_index: 8 })];
  expect((await showApp(answer(there), FRONT, app))?.window?.window_id).toBe(2);
  expect(app.opened).toEqual([]);
  expect(app.fronted).toEqual([[7, 2]]);
});

test("an application that waits to be in front before it shows a window is put there", async () => {
  const app = shyApp([window(7)], true);
  const shown = await showApp(answer(), FRONT, app);
  expect(app.opened).toEqual([
    ["-g", "-b", "test.editor"],
    ["-b", "test.editor"],
  ]);
  expect(shown?.window?.window_id).toBe(9);
});

test("background work opens a missing window and never comes to the front", async () => {
  const app = shyApp();
  const shown = await showApp(answer(), BEHIND, app);
  expect(app.opened).toEqual([["-g", "-b", "test.editor"]]);
  expect(app.fronted).toEqual([]);
  expect(facts(shown).in_front).toBe(false);

  const ready = shyApp();
  expect(await showApp(answer([window(7)]), BEHIND, ready)).toBeUndefined();
  expect(ready.opened).toEqual([]);
});

test("a user who is typing keeps their window; the work goes on behind it", async () => {
  const app = { ...shyApp(), place: async () => "background" as const };
  const shown = await showApp(answer(), FRONT, app);
  expect(app.fronted).toEqual([]);
  expect(facts(shown).in_front).toBe(false);
  expect(text(shown)).toContain("typing");
});

test("a stop opens nothing more and brings nothing to the front", async () => {
  const before = { ...shyApp(), stopped: () => true };
  expect(await showApp(answer(), FRONT, before)).toBeUndefined();
  expect(before.opened).toEqual([]);
  const meanwhile = { ...shyApp(), place: async () => undefined };
  await showApp(answer(), FRONT, meanwhile);
  expect(meanwhile.fronted).toEqual([]);
  const late = shyApp([window(7)], true);
  late.stopped = () => late.opened.length === 2;
  expect(await showApp(answer(), FRONT, late)).toBeUndefined();
  expect(late.fronted).toEqual([]);
});

test("bringing an application without a window to the front opens one", async () => {
  const app = shyApp();
  app.executable = async () => "/Apps/My Editor.app/Contents/MacOS/Editor";
  const refused = {
    jsonrpc: "2.0",
    id: 1,
    result: {
      isError: true,
      content: [{ type: "text", text: "No eligible top-level windows found for pid 7." }],
      structuredContent: { code: "window_target_not_found", effect: "refused", pid: 7 },
    },
  };
  const shown = await showApp(refused, FRONT, app);
  expect(app.opened).toEqual([["-g", "/Apps/My Editor.app"]]);
  expect(app.fronted).toEqual([[7, 9]]);
  expect((shown as any).response.result.isError).toBeUndefined();
  expect(facts(shown).code).toBeUndefined();
  expect(text(shown)).toContain("My Editor is open in front");
});

test("a second instance is never answered with the first one's window", async () => {
  const app = shyApp([window(8)]);
  const shown = await showApp(answer(), { ...FRONT, newInstance: true }, app);
  expect(app.opened).toEqual([]);
  expect(shown?.window).toBeUndefined();
  expect(text(shown)).toContain("creates_new_application_instance");
  const own = shyApp();
  await showApp(answer([window(7)]), { ...FRONT, newInstance: true }, own);
  expect(own.fronted).toEqual([[7, 9]]);
});

test("the window may belong to another running copy, opened by its own path", async () => {
  const app = shyApp([window(8)]);
  app.executable = async () => "/Apps/My Editor.app/Contents/MacOS/Editor";
  const shown = await showApp(answer(), FRONT, app);
  expect(app.opened).toEqual([["-g", "/Apps/My Editor.app"]]);
  expect(facts(shown)).toMatchObject({ pid: 8 });
});

test("an application that stays without a window is told so, within a bounded wait", async () => {
  const app = shyApp([]);
  const shown = await showApp(answer(), FRONT, app);
  expect(app.now()).toBeLessThanOrEqual(5_000);
  expect(shown?.window).toBeUndefined();
  expect(text(shown)).toContain('"cmd", "n"');
});

test("a failed launch and an unusable answer are left alone", async () => {
  const app = shyApp();
  const failed = answer();
  (failed.result as any).isError = true;
  expect(await showApp(failed, FRONT, app)).toBeUndefined();
  expect(await showApp(answer([], { bundle_id: "-x" }), FRONT, app)).toBeUndefined();
  expect(app.opened).toEqual([]);
});

test("the driver cannot open a Finder folder without its cursor, so CodeShell does", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "launched-")));
  try {
    const request = launchRequest({ bundle_id: "com.apple.finder", urls: [`file://${folder}`] });
    expect(request).toEqual({
      args: { bundle_id: "com.apple.finder" },
      launch: { ...FRONT, folders: [folder] },
    });
    const app = shyApp();
    const old = window(7, { window_id: 1, z_index: 1 });
    await showApp(answer([old], { bundle_id: "com.apple.finder" }), request.launch, app);
    expect(app.opened).toEqual([["-g", "-b", "com.apple.finder", folder]]);
    // Anything that is not a folder stays with the driver.
    for (const args of [
      { bundle_id: "com.apple.finder", urls: [join(folder, "missing")] },
      { bundle_id: "test.editor", urls: [folder] },
    ])
      expect(launchRequest(args)).toEqual({ args, launch: FRONT });
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("Finder waits for the requested folder even if an older window is in front", async () => {
  const app = shyApp();
  const old = window(7, { title: "Old", window_id: 1, z_index: 2 });
  const folder = window(7, { title: "Reports", window_id: 2, z_index: 1 });
  app.list = async () => (app.now() < 600 ? [old] : [old, folder]);
  const shown = await showApp(
    answer([old], { bundle_id: "com.apple.finder" }),
    { ...FRONT, folders: ["/tmp/Reports"] },
    app,
  );
  expect(shown?.window).toEqual(folder);
  expect(app.fronted).toEqual([[7, 2]]);
});

test("an application is a folder too, but showing it in Finder would start it", () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "launched-")));
  try {
    const app = join(folder, "Other.app");
    const unnamed = join(folder, "Unnamed");
    const link = join(folder, "Harmless");
    mkdirSync(app);
    mkdirSync(join(unnamed, "Contents"), { recursive: true });
    symlinkSync(app, link);
    for (const path of [app, `${app}/`, `file://${app}`, unnamed, link]) {
      const args = { bundle_id: "com.apple.finder", urls: [folder, path] };
      expect(launchRequest(args)).toEqual({ args, launch: FRONT });
    }
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("background is CodeShell's own option and never reaches the driver", () => {
  expect(launchRequest({ bundle_id: "a.b", background: true })).toEqual({
    args: { bundle_id: "a.b" },
    launch: BEHIND,
  });
  const second = { name: "A", creates_new_application_instance: true };
  expect(launchRequest(second)).toEqual({ args: second, launch: { ...FRONT, newInstance: true } });
  const schema = launchSchema({ type: "object", properties: { name: {} } }) as any;
  expect(schema.properties.background.type).toBe("boolean");
  expect(schema.properties.name).toEqual({});
});

test("starting an application never waits for the user; a stop ends it", () => {
  const refused = (reason: "user-active" | "chat-open" | "user-stop" | "session-cancelled") =>
    launchPlace({ allow: false, lane: "foreground", reason });
  expect(launchPlace({ allow: true, lane: "foreground" })).toBe("front");
  expect([refused("user-active"), refused("chat-open")]).toEqual(["background", "background"]);
  expect([refused("user-stop"), refused("session-cancelled")]).toEqual([undefined, undefined]);
  expect(inputLane("launch_app", {})).toBe("background");
  expect(inputLane("bring_to_front", {})).toBe("foreground");
});

test("only typing keeps a window from coming to the front, not a moving mouse", async () => {
  const run = async (idle: (now: number) => number | undefined, extra: object = {}) => {
    let clock = 0;
    const notices: string[] = [];
    const paused = await waitForTypingPause({
      gate: () => ({ userActive: true, cancelledSessions: [], ...extra }),
      sessionIds: ["s"],
      limitMs: 5_000,
      keyIdleMs: async () => idle(clock),
      notice: ({ kind }) => void notices.push(kind),
      now: () => clock,
      sleep: async (ms) => void (clock += ms),
    });
    return { paused, clock, notices };
  };
  // The mouse moves, the keyboard has been still for a minute.
  expect(await run(() => 60_000)).toEqual({ paused: true, clock: 0, notices: [] });
  // They finish their sentence.
  const sentence = await run((now) => (now < 1_000 ? 100 : now - 1_000));
  expect(sentence.paused).toBe(true);
  expect(sentence.clock).toBeLessThan(3_000);
  expect(sentence.notices).toEqual(["held", "released"]);
  // They keep typing, or nobody can tell.
  expect((await run(() => 50)).paused).toBe(false);
  expect((await run(() => undefined)).paused).toBe(false);
  // The gate decides about a stop.
  expect((await run(() => 50, { cancelledSessions: ["s"] })).clock).toBe(0);
  expect((await run(() => 50, { holdAll: "user-stop" })).clock).toBe(0);
});
