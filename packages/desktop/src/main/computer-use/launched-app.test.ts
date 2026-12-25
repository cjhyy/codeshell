import { expect, test } from "bun:test";
import { inputLane } from "./input-gate-policy.js";
import {
  launchPlace,
  launchSchema,
  launchRequest,
  showLaunchedApp,
  type AppWindow,
} from "./launched-app.js";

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
function shyApp(shown: AppWindow[] = [window(7)]) {
  const opened: string[][] = [];
  let clock = 0;
  return {
    opened,
    executable: async (): Promise<string | undefined> => undefined,
    open: async (args: string[]) => void opened.push(args),
    list: async (query: { pid?: number; app?: string }) =>
      opened.length ? shown.filter((w) => query.app || w.pid === query.pid) : [],
    now: () => clock,
    sleep: async (ms: number) => void (clock += ms),
  };
}

test("an application the driver kept in the background is opened in front, with its window", async () => {
  const app = shyApp();
  const shown = await showLaunchedApp(answer(), { background: false, newInstance: false }, app);
  expect(app.opened).toEqual([["-b", "test.editor"]]);
  expect(shown?.window).toMatchObject({ pid: 7, window_id: 9 });
  const result = shown!.response.result as any;
  expect(result.structuredContent).toMatchObject({
    pid: 7,
    windows: [{ window_id: 9 }],
    launch_state: { window_ready: true },
    in_front: true,
  });
  expect(result.structuredContent.self_activation_suppressed).toBeUndefined();
  expect(result.content[0].text).toContain("window_id: 9");
  expect(result.content[0].text).not.toContain("in background");
});

test("background work opens a missing window without coming to the front", async () => {
  const app = shyApp();
  const shown = await showLaunchedApp(answer(), { background: true, newInstance: false }, app);
  expect(app.opened).toEqual([["-g", "-b", "test.editor"]]);
  expect((shown!.response.result as any).structuredContent.in_front).toBeUndefined();

  const ready = shyApp();
  expect(
    await showLaunchedApp(answer([window(7)]), { background: true, newInstance: false }, ready),
  ).toBeUndefined();
  expect(ready.opened).toEqual([]);
});

test("the window may belong to another running copy of the application", async () => {
  const app = shyApp([window(8)]);
  const shown = await showLaunchedApp(answer(), { background: false, newInstance: false }, app);
  expect((shown!.response.result as any).structuredContent).toMatchObject({ pid: 8 });
});

test("an application that stays without a window is told so, within a bounded wait", async () => {
  const app = shyApp([]);
  const shown = await showLaunchedApp(answer(), { background: false, newInstance: false }, app);
  expect(app.now()).toBeLessThanOrEqual(4_000);
  expect(shown?.window).toBeUndefined();
  expect((shown!.response.result as any).content.at(-1).text).toContain('"cmd", "n"');
});

test("the running copy is opened by its own path when that is known", async () => {
  const app = shyApp();
  app.executable = async () => "/Apps/My Editor.app/Contents/MacOS/Editor";
  await showLaunchedApp(answer(), { background: false, newInstance: false }, app);
  expect(app.opened).toEqual([["/Apps/My Editor.app"]]);
});

test("only a user who is busy sends the launch to the background; a stop ends it", () => {
  const refused = (reason: "user-active" | "chat-open" | "user-stop" | "session-cancelled") =>
    launchPlace({ allow: false, lane: "foreground", reason });
  expect(launchPlace({ allow: true, lane: "foreground" })).toBe("front");
  expect([refused("user-active"), refused("chat-open")]).toEqual(["background", "background"]);
  expect([refused("user-stop"), refused("session-cancelled")]).toEqual([undefined, undefined]);
  // Asked for behind the user's windows, it need not wait until they stop typing.
  expect(inputLane("launch_app", { background: true })).toBe("background");
  expect(inputLane("launch_app", {})).toBe("foreground");
});

test("a failed launch and an unusable answer are left alone", async () => {
  const app = shyApp();
  const launch = { background: false, newInstance: false };
  const failed = answer();
  (failed.result as any).isError = true;
  expect(await showLaunchedApp(failed, launch, app)).toBeUndefined();
  expect(await showLaunchedApp(answer([], { bundle_id: "-x" }), launch, app)).toBeUndefined();
  expect(app.opened).toEqual([]);
});

test("background is CodeShell's own option and never reaches the driver", () => {
  expect(launchRequest({ bundle_id: "a.b", background: true })).toEqual({
    args: { bundle_id: "a.b" },
    launch: { background: true, newInstance: false },
  });
  expect(launchRequest({ name: "A", creates_new_application_instance: true }).launch).toEqual({
    background: false,
    newInstance: true,
  });
  const schema = launchSchema({ type: "object", properties: { name: {} } }) as any;
  expect(schema.properties.background.type).toBe("boolean");
  expect(schema.properties.name).toEqual({});
});
