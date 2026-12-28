import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createComputerUsePreferences,
  parseComputerUsePreferences,
} from "./computer-use-preferences";
import {
  computerUseConsent,
  registerComputerUseSettingsIpc,
  type ComputerUseSettingsDependencies,
} from "./settings-ipc";

function harness() {
  const handlers = new Map<string, (event: any, value?: unknown) => any>();
  const effects: unknown[] = [];
  let enabled = false;
  let active = false;
  const permissions = {
    supported: true,
    accessibility: "denied" as const,
    screenRecording: "denied" as const,
    screenRequestAvailable: true,
    restartRequired: false,
  };
  const sender = { isDestroyed: () => false, mainFrame: {} };
  const event = { sender, senderFrame: sender.mainFrame };
  const deps: ComputerUseSettingsDependencies = {
    ipcMain: { handle: (channel, handler) => void handlers.set(channel, handler) },
    isMainWindow: (value) => value === (sender as any),
    readConsent: () => ({ enabled, needsUpgradeConsent: false }),
    saveEnabled: (next) => {
      effects.push(["save", next]);
      enabled = next;
    },
    isActive: () => active,
    driverAvailable: () => true,
    packaged: true,
    permissions: {
      status: async () => ({ ...permissions }),
      request: async (kind) => {
        effects.push(["request", kind]);
        return { ...permissions };
      },
      openSettings: async (kind) => {
        effects.push(["open", kind]);
      },
    },
    stop: async () => {
      effects.push("stop");
      active = false;
    },
    restart: () => {
      effects.push("restart");
    },
  };
  registerComputerUseSettingsIpc(deps);
  const invoke = (method: string, value?: unknown, caller = event) =>
    handlers.get(`computerUse:${method}`)!(caller, value);
  return {
    deps,
    effects,
    event,
    sender,
    invoke,
    setActive: () => {
      active = true;
    },
  };
}

test("only a previous per-app opt-in requires an upgrade choice", async () => {
  for (const [flags, enabled, needsUpgradeConsent] of [
    [{}, false, false],
    [{ computer_use_cua: false }, false, false],
    [{ computer_use_cua: true }, false, true],
    [{ computer_use_cua: true, computer_use_cua_global: true }, true, false],
    [{ computer_use_cua: true, computer_use_cua_global: false }, false, false],
  ] as const) {
    expect(computerUseConsent(flags)).toEqual({ enabled, needsUpgradeConsent });
  }
  const h = harness();
  let flags: Record<string, boolean> = { computer_use_cua: true };
  h.deps.readConsent = () => computerUseConsent(flags);
  h.deps.saveEnabled = (enabled) => {
    flags = { computer_use_cua_global: enabled };
  };
  expect(await h.invoke("status")).toMatchObject({ enabled: false, needsUpgradeConsent: true });
  expect(h.effects).toEqual([]);
  expect(await h.invoke("setEnabled", false)).toMatchObject({
    enabled: false,
    needsUpgradeConsent: false,
    restartRequired: false,
  });
  expect(flags).toEqual({ computer_use_cua_global: false });
  expect(h.effects).toEqual(["stop"]);
});

test("reading settings never prompts, saves, starts or restarts", async () => {
  const h = harness();
  expect(await h.invoke("status")).toMatchObject({
    enabled: false,
    active: false,
    restartRequired: false,
  });
  expect(h.effects).toEqual([]);
});

test("every setup method rejects guest frames and foreign or destroyed windows", async () => {
  for (const method of [
    "status",
    "setEnabled",
    "requestPermission",
    "openSettings",
    "restart",
    "setCompanion",
    "previewCompanion",
  ]) {
    for (const caller of ["guest", "foreign", "destroyed"]) {
      const h = harness();
      const event =
        caller === "guest"
          ? { ...h.event, senderFrame: {} }
          : caller === "foreign"
            ? {
                sender: { isDestroyed: () => false, mainFrame: h.sender.mainFrame },
                senderFrame: h.sender.mainFrame,
              }
            : { ...h.event };
      if (caller === "destroyed") h.sender.isDestroyed = () => true;
      expect(() => h.invoke(method, true, event)).toThrow("桌面主窗口");
      expect(h.effects).toEqual([]);
    }
  }
});

test("companion toggles and previews independently without starting CUA or requesting permissions", async () => {
  const h = harness();
  let enabled = false;
  let size = 320;
  let previews = 0;
  h.deps.companion = {
    status: () => ({ enabled, size, available: true, appearance: "mimi-sprite" }),
    update: async (value) => {
      enabled = value.enabled ?? enabled;
      size = value.size ?? size;
    },
    preview: async () => {
      previews++;
    },
  };
  expect(await h.invoke("setCompanion", { enabled: true, size: 400 })).toMatchObject({
    enabled: false,
    active: false,
    restartRequired: false,
    companion: { enabled: true, size: 400 },
  });
  await h.invoke("previewCompanion");
  await h.invoke("setCompanion", { enabled: false });
  expect(enabled).toBe(false);
  expect(previews).toBe(1);
  expect(h.effects).toEqual([]);
  // The moving-size range is 160–480 DIP (default 200).
  await h.invoke("setCompanion", { size: 160 });
  expect(size).toBe(160);
  await h.invoke("setCompanion", { size: 480 });
  expect(size).toBe(480);
  for (const invalid of [
    { size: NaN },
    { size: 10 },
    { size: 159 },
    { size: 481 },
    { enabled: "yes" },
    { modelPath: "/tmp/arbitrary" },
  ]) {
    expect(() => h.invoke("setCompanion", invalid)).toThrow("无效");
  }
});

test("enabling persists once and requires restart without implicitly requesting OS access", async () => {
  const h = harness();
  expect(await h.invoke("setEnabled", true)).toMatchObject({
    enabled: true,
    restartRequired: true,
  });
  await h.invoke("setEnabled", true);
  expect(h.effects).toEqual([["save", true]]);
  await h.invoke("requestPermission", "screenRecording");
  expect(h.effects).toEqual([
    ["save", true],
    ["request", "screenRecording"],
  ]);
});

test("disabling stops an active daemon before returning", async () => {
  const h = harness();
  await h.invoke("setEnabled", true);
  h.setActive();
  expect(await h.invoke("setEnabled", false)).toMatchObject({ enabled: false, active: false });
  expect(h.effects).toEqual([["save", true], "stop", ["save", false]]);
});

test("disabling that cannot be saved still stops the daemon, and says so until it is saved", async () => {
  const h = harness();
  await h.invoke("setEnabled", true);
  h.setActive();
  const { saveEnabled } = h.deps;
  h.deps.saveEnabled = () => {
    throw new Error("synthetic full disk");
  };
  // Still on where it is kept, so the next start of the app would bring it back.
  const unsaved = { enabled: true, active: false, offNotSaved: true };
  expect(await h.invoke("setEnabled", false)).toMatchObject(unsaved);
  expect(h.effects).toEqual([["save", true], "stop"]);
  expect(await h.invoke("status")).toMatchObject(unsaved);
  h.deps.saveEnabled = saveEnabled;
  const saved = await h.invoke("setEnabled", false);
  expect(saved.enabled).toBe(false);
  expect(saved.offNotSaved).toBeUndefined();
});

test("disabling revokes execution before a slow native permission probe", async () => {
  const h = harness();
  await h.invoke("setEnabled", true);
  h.setActive();
  const permissions = await h.deps.permissions.status();
  let finish!: (value: typeof permissions) => void;
  h.deps.permissions.status = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const pending = h.invoke("setEnabled", false);
  expect(h.deps.readConsent().enabled).toBe(false);
  expect(h.deps.isActive()).toBe(false);
  expect(h.effects).toEqual([["save", true], "stop", ["save", false]]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  finish(permissions);
  expect(await pending).toMatchObject({ enabled: false, active: false });
});

test("requests require enabled opt-in and accept only fixed permission names", async () => {
  const h = harness();
  await expect(h.invoke("requestPermission", "accessibility")).rejects.toThrow("先启用");
  expect(() => h.invoke("requestPermission", "/tmp/arbitrary-helper")).toThrow("未知");
  expect(() => h.invoke("openSettings", "https://example.com")).toThrow("未知");
  expect(() => h.invoke("setEnabled", "true")).toThrow("布尔值");
  expect(h.effects).toEqual([]);
});

test("missing platform or driver cannot enable the setting", async () => {
  const h = harness();
  h.deps.driverAvailable = () => false;
  await expect(h.invoke("setEnabled", true)).rejects.toThrow("驱动");
  h.deps.driverAvailable = () => true;
  h.deps.permissions.status = async () => ({
    supported: false,
    accessibility: "unsupported",
    screenRecording: "unsupported",
    screenRequestAvailable: false,
    restartRequired: false,
  });
  await expect(h.invoke("setEnabled", true)).rejects.toThrow("macOS");
  expect(h.effects).toEqual([]);
});

test("one pending permission request prevents duplicate prompts, writes and restart", async () => {
  const h = harness();
  await h.invoke("setEnabled", true);
  let finish!: (value: any) => void;
  h.deps.permissions.request = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const pending = h.invoke("requestPermission", "screenRecording");
  await expect(h.invoke("requestPermission", "screenRecording")).rejects.toThrow("稍候");
  await expect(h.invoke("setEnabled", true)).rejects.toThrow("稍候");
  expect(() => h.invoke("restart")).toThrow("等待");
  finish(await h.deps.permissions.status());
  await pending;
  h.invoke("restart");
  expect(h.effects).toEqual([["save", true], "restart"]);
});

test("disabling waits for no other operation, and an older request to enable cannot undo it", async () => {
  const h = harness();
  await h.invoke("setEnabled", true);
  h.setActive();
  const permissions = await h.deps.permissions.status();
  let answer!: (value: typeof permissions) => void;
  h.deps.permissions.request = () => new Promise((resolve) => (answer = resolve));
  const asking = h.invoke("requestPermission", "accessibility");
  expect(await h.invoke("setEnabled", false)).toMatchObject({ enabled: false, active: false });
  answer(permissions);
  expect(await asking).toMatchObject({ enabled: false });

  const { status } = h.deps.permissions;
  h.deps.permissions.status = () => new Promise((resolve) => (answer = resolve));
  const enabling = h.invoke("setEnabled", true);
  h.deps.permissions.status = status;
  await h.invoke("setEnabled", false);
  answer(permissions);
  expect(await enabling).toMatchObject({ enabled: false });
  expect(h.effects).toEqual([["save", true], "stop", ["save", false], "stop"]);
});

test("an owner closed during async status cannot persist a setting", async () => {
  const h = harness();
  let finish!: (value: any) => void;
  const original = await h.deps.permissions.status();
  h.deps.permissions.status = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const pending = h.invoke("setEnabled", true);
  h.sender.isDestroyed = () => true;
  finish(original);
  await expect(pending).rejects.toThrow("桌面主窗口");
  expect(h.effects).toEqual([]);
});

test("stop and resume reach the execution gate even while another operation is pending", async () => {
  const h = harness();
  let stopped = false;
  h.deps.input = {
    status: () => ({ stopped, foregroundHeld: false, userActive: false }),
    stop: () => {
      stopped = true;
    },
    resume: () => {
      stopped = false;
    },
  };
  let finish!: (value: any) => void;
  const original = await h.deps.permissions.status();
  h.deps.permissions.status = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const pending = h.invoke("setEnabled", true);
  h.deps.permissions.status = async () => original;
  expect((await h.invoke("input", "stop")).input).toEqual({
    stopped: true,
    foregroundHeld: false,
    userActive: false,
  });
  expect((await h.invoke("input", "resume")).input.stopped).toBe(false);
  finish(original);
  await pending;
});

test("force stop holds input first, then ends the shared driver", async () => {
  const h = harness();
  const order: string[] = [];
  h.deps.input = {
    status: () => ({ stopped: true, foregroundHeld: false, userActive: false }),
    stop: () => order.push("gate"),
    resume: () => {},
  };
  h.deps.stop = async () => {
    order.push("driver");
  };
  const result = await h.invoke("input", "forceStop");
  expect(order).toEqual(["gate", "driver"]);
  expect(result.restartRequired).toBe(true);
  await expect(h.invoke("input", "explode")).rejects.toThrow("未知");
  await expect(
    h.invoke("input", "stop", { ...h.event, sender: { ...h.sender } as never }),
  ).rejects.toThrow("桌面主窗口");
});

test("work preferences ride the companion channel, are validated and persisted", async () => {
  const folder = mkdtempSync(join(tmpdir(), "cu-prefs-"));
  try {
    const file = join(folder, "desktop", "computer-use-preferences.json");
    const store = createComputerUsePreferences(file);
    expect(store.get()).toEqual({
      highlights: true,
      motion: "standard",
      yieldToUser: true,
      allowedProtectedApps: [],
    });
    const seen: unknown[] = [];
    store.subscribe((next) => seen.push(next));
    const handlers = new Map<string, (event: any, value?: unknown) => any>();
    const sender = { isDestroyed: () => false, mainFrame: {} };
    const event = { sender, senderFrame: sender.mainFrame };
    registerComputerUseSettingsIpc({
      ipcMain: { handle: (channel, handler) => void handlers.set(channel, handler) },
      isMainWindow: (value) => value === (sender as any),
      readConsent: () => ({ enabled: true, needsUpgradeConsent: false }),
      saveEnabled: () => {},
      isActive: () => false,
      driverAvailable: () => true,
      packaged: true,
      permissions: {
        status: async () => ({
          supported: true,
          accessibility: "granted",
          screenRecording: "granted",
          screenRequestAvailable: false,
          restartRequired: false,
        }),
        request: async () => {
          throw new Error("never");
        },
        openSettings: async () => {},
      },
      stop: async () => {},
      restart: () => {},
      preferences: store,
    });
    const set = (value: unknown) => handlers.get("computerUse:setCompanion")!(event, value);
    const status = await set({ motion: "rich", yieldToUser: false });
    expect(status.preferences).toMatchObject({
      highlights: true,
      motion: "rich",
      yieldToUser: false,
    });
    expect(seen).toHaveLength(1);
    expect(JSON.parse(readFileSync(file, "utf8")).motion).toBe("rich");
    // Unknown values or keys mixed with preferences are refused, nothing saved.
    expect(() => set({ motion: "extreme" })).toThrow();
    expect(() => set({ highlights: false, size: 999 })).toThrow();
    expect(store.get().highlights).toBe(true);
    // A reopened store reads the file field by field; one bad field falls back alone.
    writeFileSync(
      file,
      JSON.stringify({
        highlights: false,
        motion: "loud",
        yieldToUser: false,
        allowedProtectedApps: ["codeshell", "com.example.unknown", 7],
      }),
    );
    expect(createComputerUsePreferences(file).get()).toEqual({
      highlights: false,
      motion: "standard",
      yieldToUser: false,
      allowedProtectedApps: ["codeshell"],
    });
    expect(parseComputerUsePreferences("nonsense").motion).toBe("standard");
    // Protected applications have their own channel, open to the main window only.
    expect(() => set({ allowedProtectedApps: ["codeshell"] })).toThrow();
    const allow = (value: unknown, from: unknown = event) =>
      handlers.get("computerUse:setProtectedApp")!(from, value);
    expect((await allow({ app: "codeshell", allowed: true })).preferences).toMatchObject({
      allowedProtectedApps: ["codeshell"],
    });
    await allow({ app: "com.apple.terminal", allowed: true });
    expect(createComputerUsePreferences(file).get().allowedProtectedApps).toEqual([
      "codeshell",
      "com.apple.terminal",
    ]);
    await allow({ app: "codeshell", allowed: false });
    expect(store.get().allowedProtectedApps).toEqual(["com.apple.terminal"]);
    expect(() => allow({ app: "com.example.app", allowed: true })).toThrow();
    expect(() => allow({ app: "codeshell", allowed: "yes" })).toThrow();
    expect(() =>
      allow(
        { app: "codeshell", allowed: true },
        { sender: { ...sender }, senderFrame: sender.mainFrame },
      ),
    ).toThrow("桌面主窗口");
    expect(store.get().allowedProtectedApps).toEqual(["com.apple.terminal"]);
    // Edited motion rules: a bounded JSON object, saved as text; "" restores defaults.
    const rules = JSON.stringify({ rules: [{ segment: "perform", use: ["stomp"] }] });
    expect((await set({ motionProfile: rules })).preferences.motionProfile).toBe(rules);
    expect(() => set({ motionProfile: "[1,2]" })).toThrow();
    expect(() => set({ motionProfile: "x".repeat(40_000) })).toThrow();
    expect((await set({ motionProfile: "" })).preferences.motionProfile).toBeUndefined();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a protected application opens only once saved, and closes even when saving fails", () => {
  const folder = mkdtempSync(join(tmpdir(), "cs-prefs-"));
  try {
    const parent = join(folder, "desktop");
    const store = createComputerUsePreferences(join(parent, "prefs.json"));
    store.update({ allowedProtectedApps: ["com.apple.terminal"] });
    const seen: unknown[] = [];
    store.subscribe((value) => seen.push(value.allowedProtectedApps));
    // The settings folder can no longer be written, as on a full disk.
    rmSync(parent, { recursive: true });
    writeFileSync(parent, "");
    expect(() =>
      store.update({ allowedProtectedApps: ["com.apple.terminal", "codeshell"] }),
    ).toThrow();
    expect(store.get().allowedProtectedApps).toEqual(["com.apple.terminal"]);
    expect(() => store.update({ allowedProtectedApps: [] })).toThrow();
    expect(store.get().allowedProtectedApps).toEqual([]);
    expect(seen.at(-1)).toEqual([]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
