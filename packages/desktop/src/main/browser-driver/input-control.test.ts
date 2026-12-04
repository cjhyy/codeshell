import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { createDesktopInputControl } from "../computer-use/computer-use-control.js";
import {
  browserInputSignal,
  installBrowserInputControl,
  runBrowserInput,
  waitForBrowserInput,
} from "./input-control.js";

afterEach(() => installBrowserInputControl(undefined));

test("the focused panel yields to the user; a hidden page and observations remain independent", async () => {
  let idle = 0;
  const control = createDesktopInputControl({ idleSeconds: () => idle, log() {} });
  installBrowserInputControl(control);
  const activity = spyOn(control.bus, "publish");
  const order: string[] = [];
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => (started = resolve));
  const focused = runBrowserInput("panel", "type", async () => {
    started();
    await waitForBrowserInput(() => true, browserInputSignal()!);
    order.push("panel");
    return '{"ok":true}';
  });
  await waiting;
  await runBrowserInput("hidden", "click", async () => {
    await waitForBrowserInput(() => false, browserInputSignal()!);
    order.push("hidden");
    return '{"ok":true}';
  });
  expect(order).toEqual(["hidden"]);
  idle = 3;
  await focused;
  expect(order).toEqual(["hidden", "panel"]);
  expect(
    activity.mock.calls.map(([event]) => [event.sessionId, event.action, event.phase]),
  ).toEqual([
    ["panel", "type", "start"],
    ["hidden", "click", "start"],
    ["hidden", "click", "end"],
    ["panel", "type", "end"],
  ]);
  expect(activity.mock.calls[0]![0].id).toBe(activity.mock.calls[3]![0].id);
  await control.close();
});

test("the shortcut holds all browser callers and a resumed gate never releases their old inputs", async () => {
  let shortcut!: () => void;
  const unregister = mock(() => {});
  const control = createDesktopInputControl({
    idleSeconds: () => 0,
    log() {},
    shortcut: {
      register(_key, fn) {
        shortcut = fn;
        return true;
      },
      unregister,
    },
  });
  installBrowserInputControl(control);
  control.setProxyLive(true);
  const writes = mock(() => '{"ok":true}');
  const pending = ["first", "second"].map((id) =>
    runBrowserInput(id, "click", async () => {
      await waitForBrowserInput(() => true, browserInputSignal()!);
      return writes();
    }),
  );
  control.setProxyLive(false);
  expect(unregister).not.toHaveBeenCalled();
  shortcut();
  expect(JSON.parse(await runBrowserInput("later", "click", async () => writes())).code).toBe(
    "BLOCKED",
  );
  expect(await runBrowserInput("read", "snapshot", async () => "snapshot")).toBe("snapshot");
  control.resumeInput("user");
  for (const result of await Promise.all(pending)) expect(JSON.parse(result).code).toBe("BLOCKED");
  expect(writes).not.toHaveBeenCalled();
  await runBrowserInput("new", "click", async () => writes());
  expect(writes).toHaveBeenCalledTimes(1);
  await control.close();
});
