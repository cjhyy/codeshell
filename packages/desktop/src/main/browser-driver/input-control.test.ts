import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { createDesktopInputControl } from "../computer-use/computer-use-control.js";
import {
  browserInputSignal,
  installBrowserInputControl,
  publishBrowserPanelPointer,
  runBrowserInput,
  waitForBrowserInput,
  type BrowserRequestLifetime,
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

test("panel pointers follow the input owner and disappear when the user takes priority", async () => {
  const control = createDesktopInputControl({ idleSeconds: () => 4, log() {} });
  installBrowserInputControl(control);
  const present = mock(() => {});
  const unsubscribe = control.bus.observePanelPointer(present);
  const click = { guestId: 12, action: "click", x: 5, y: 5 } as const;
  try {
    publishBrowserPanelPointer(click);
    expect(present).not.toHaveBeenCalled();
    await runBrowserInput("owner", "click", async () => {
      publishBrowserPanelPointer(click);
      return '{"ok":true}';
    });
    expect(present).toHaveBeenLastCalledWith(click, "owner");
    control.bus.publishNotice({ kind: "held", reason: "user-in-target", sessionId: "owner" });
    expect(present).toHaveBeenLastCalledWith(undefined, "owner");
    control.stopInput("user");
    expect(present).toHaveBeenLastCalledWith(undefined, undefined);
  } finally {
    unsubscribe();
    await control.close();
  }
});

test("input held back for the user is dropped as soon as nobody awaits it", async () => {
  let idle = 0;
  const control = createDesktopInputControl({ idleSeconds: () => idle, log() {} });
  installBrowserInputControl(control);
  const writes = mock(() => '{"ok":true}');
  const click = async (request: BrowserRequestLifetime) =>
    JSON.parse(
      await runBrowserInput(
        "panel",
        "click",
        async () => {
          await waitForBrowserInput(() => true, browserInputSignal()!);
          return writes();
        },
        request,
      ),
    );
  const call = new AbortController();
  const held = [click({ signal: call.signal }), click({ expiresAt: Date.now() + 30 })];
  call.abort();
  const ended = { ok: false, code: "TIMEOUT", retryable: false };
  for (const result of held) expect(await result).toMatchObject(ended);
  idle = 10;
  expect(await click({ signal: AbortSignal.abort() })).toMatchObject(ended);
  expect(await click({ expiresAt: Date.now() })).toMatchObject(ended);
  expect(writes).not.toHaveBeenCalled();
  const open = { signal: new AbortController().signal, expiresAt: Date.now() + 60_000 };
  expect(await click(open)).toEqual({ ok: true });
  await control.close();
});

test("a request also ends without an installed control, and when it only observes", async () => {
  for (const action of ["click", "snapshot"] as const) {
    const call = new AbortController();
    const result = await runBrowserInput(
      "plain",
      action,
      async (signal) => {
        expect(browserInputSignal()).toBe(signal);
        call.abort();
        await waitForBrowserInput(() => false, signal);
        throw new Error("The action must not continue");
      },
      { signal: call.signal },
    );
    expect(JSON.parse(result).code).toBe("TIMEOUT");
  }
});

test("a deadline that passed while the computer slept holds before its timer has run", async () => {
  const start = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  const writes = mock(() => '{"ok":true}');
  try {
    const result = await runBrowserInput(
      "asleep",
      "click",
      async (signal) => {
        clock.mockReturnValue(start + 3_600_000);
        await waitForBrowserInput(() => false, signal);
        return writes();
      },
      { expiresAt: start + 60_000 },
    );
    expect(JSON.parse(result).code).toBe("TIMEOUT");
    expect(writes).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});
