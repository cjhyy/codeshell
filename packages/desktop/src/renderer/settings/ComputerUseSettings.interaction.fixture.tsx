import assert from "node:assert/strict";
import { mock } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ComputerUseSettingsStatus } from "../../shared/computer-use";
import { DEFAULT_COMPUTER_USE_PREFERENCES } from "../../shared/computer-use";
import { PROTECTED_APPS } from "../../shared/protected-apps";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";

ensureMiniDom();
const scenario = process.argv[2];
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: () => (scenario === "english" ? "en" : "zh"), setItem() {} },
});
let visibility = "visible";
Object.defineProperty(document, "visibilityState", { get: () => visibility });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
let current: ComputerUseSettingsStatus = {
  enabled: !["disabled", "driver-missing", "enable-retry", "stale-read", "read-retry"].includes(
    scenario,
  ),
  active: ["disable-active", "disable-unsaved", "driver-missing-enabled"].includes(scenario),
  driverAvailable: !scenario.startsWith("driver-missing"),
  packaged: true,
  restartRequired: false,
  permissions: {
    supported: scenario !== "unsupported",
    accessibility: "denied",
    screenRecording: "denied",
    screenRequestAvailable: scenario !== "screen-settings-fallback",
    restartRequired: false,
  },
};
if (scenario === "upgrade") {
  current.enabled = false;
  current.needsUpgradeConsent = true;
}
let reads = 0;
if (scenario === "shortcut-missing")
  current.input = {
    stopped: false,
    foregroundHeld: false,
    userActive: false,
    shortcutUnavailable: true,
  };
if (scenario === "companion") {
  current.enabled = false;
  current.companion = { enabled: false, size: 200, available: true, appearance: "mimi-sprite" };
}
if (scenario === "protected-apps")
  current.preferences = structuredClone(DEFAULT_COMPUTER_USE_PREFERENCES);
const protectedWrites: unknown[] = [];
const companionWrites: Array<{ enabled?: boolean; size?: number }> = [];
let companionPreviews = 0;
let mimiSettingsOpens = 0;
let writesFail = scenario === "enable-retry";
let readsFail = scenario === "read-retry";
const requests: string[] = [];
const settings: string[] = [];
const controls: string[] = [];
const writes: boolean[] = [];
let restarts = 0;
const pending = deferred<ComputerUseSettingsStatus>();
const slowRead = deferred<ComputerUseSettingsStatus>();
const unhandled: string[] = [];
process.on("unhandledRejection", (error) => unhandled.push(String(error)));
Object.assign(window, {
  codeshell: {
    computerUse: {
      status: async () => {
        reads += 1;
        if (readsFail) throw new Error("synthetic read failure");
        if (scenario === "unmount") return pending.promise;
        if (scenario.startsWith("stale-read") && reads === 2) return slowRead.promise;
        return structuredClone(current);
      },
      setEnabled: async (enabled: boolean) => {
        writes.push(enabled);
        if (writesFail) throw new Error("synthetic write failure");
        if (scenario === "disable-unsaved") {
          current = { ...current, active: false, offNotSaved: true };
          return structuredClone(current);
        }
        current = { ...current, enabled, active: enabled && current.active, restartRequired: true };
        return structuredClone(current);
      },
      requestPermission: async (kind: "accessibility" | "screenRecording") => {
        requests.push(kind);
        return pending.promise;
      },
      controlInput: async (action: string) => {
        controls.push(action);
        return structuredClone(current);
      },
      openSettings: async (kind: string) => {
        settings.push(kind);
      },
      restart: async () => {
        restarts += 1;
      },
      setCompanion: async (value: { enabled?: boolean; size?: number }) => {
        companionWrites.push(value);
        current.companion = { ...current.companion!, ...value };
        return structuredClone(current);
      },
      setProtectedApp: async (app: string, allowed: boolean) => {
        protectedWrites.push([app, allowed]);
        const rest = current.preferences!.allowedProtectedApps.filter((id) => id !== app);
        current.preferences!.allowedProtectedApps = (allowed ? [...rest, app] : rest) as never;
        return structuredClone(current);
      },
      previewCompanion: async () => {
        companionPreviews++;
        return structuredClone(current);
      },
    },
  },
});
const { ComputerUseSettings } = await import("./ComputerUseSettings");
const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);
let unmounted = false;
function nodes(node: any): any[] {
  return [node, ...Array.from(node.childNodes ?? []).flatMap(nodes)];
}
function props(node: any): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? node[key] : {};
}
function textOf(node: any): string {
  if (node.nodeType === 3) return node.data ?? node.textContent ?? "";
  const children = Array.from(node.childNodes ?? []);
  return children.length ? children.map(textOf).join("") : (node.textContent ?? "");
}
function button(label: string) {
  const node = nodes(container).find((n) => n.tagName === "BUTTON" && textOf(n) === label);
  assert.ok(node, `Missing action: ${label}`);
  return node;
}
function toggle() {
  const node = nodes(container).find((n) => props(n).role === "switch");
  assert.ok(node, "Feature switch should exist");
  return node;
}
async function update(action: () => void) {
  await act(async () => {
    action();
    await flushMicrotasks();
    await flushMicrotasks();
  });
}
async function click(label: string) {
  const node = button(label);
  assert.ok(!props(node).disabled, `Action is enabled: ${label}`);
  await update(() => props(node).onClick());
}
async function setEnabled() {
  await update(() => props(toggle()).onClick({ defaultPrevented: false, stopPropagation() {} }));
}
async function grant(kind: "accessibility" | "screenRecording") {
  current = {
    ...current,
    permissions: { ...current.permissions, [kind]: "granted", restartRequired: true },
  };
  await update(() => pending.resolve(structuredClone(current)));
}
try {
  await update(() =>
    root.render(<ComputerUseSettings onOpenMimiSettings={() => (mimiSettingsOpens += 1)} />),
  );
  assert.deepEqual(requests, [], "Rendering never requests OS permissions");
  assert.deepEqual(settings, [], "Rendering never opens System Settings");
  assert.equal(restarts, 0, "Rendering never restarts the app");
  if (scenario === "disabled") {
    assert.equal(props(toggle())["aria-checked"], false);
    assert.equal(props(toggle()).disabled, false, "An installed driver permits explicit opt-in");
    assert.equal(props(button("申请辅助功能权限")).disabled, true);
    assert.equal(props(button("申请屏幕录制权限")).disabled, true);
    assert.ok(textOf(container).includes("打开此页面不会自动弹出授权申请"));
    await click("打开辅助功能设置");
    await click("打开屏幕录制设置");
    assert.deepEqual(settings, ["accessibility", "screenRecording"]);
    assert.deepEqual(requests, [], "Opening System Settings does not request permission");
    assert.deepEqual(writes, [], "Opening System Settings does not enable computer use");
    assert.equal(restarts, 0);
  } else if (scenario === "protected-apps") {
    const switches = () => nodes(container).filter((n) => props(n)["data-protected-app"]);
    const one = (id: string) => switches().find((n) => props(n)["data-protected-app"] === id);
    assert.deepEqual(
      new Set(switches().map((n) => props(n)["data-protected-app"])),
      new Set(PROTECTED_APPS.map(({ id }) => id)),
      "Every protected application has its own switch",
    );
    for (const name of ["cmux", "WezTerm", "Hyper", "Tabby", "Rio", "Wave"])
      assert.ok(
        switches().some((n) => textOf(n.parentNode) === name),
        `${name} is listed`,
      );
    assert.ok(
      textOf(container).includes("只有下方列出的应用"),
      "The list is all that is protected",
    );
    assert.ok(
      switches().every((n) => props(n)["aria-checked"] === false),
      "All off by default",
    );
    const risks = nodes(container).filter((n) => props(n)["data-protected-risk"]);
    assert.deepEqual(
      risks.map((n) => props(n)["data-protected-risk"]),
      ["self", "system-auth", "terminal"],
    );
    assert.ok(textOf(risks[0]).includes("自己批准自己"));
    assert.ok(textOf(risks[1]).includes("密码、指纹"));
    const [self, auth, terminal] = risks.map((n) => String(props(n).className));
    assert.ok(self!.includes("border-status-err") && auth!.includes("border-status-err"));
    assert.ok(!terminal!.includes("border-status-err"), "Terminals stand out less");
    const flip = (id: string) =>
      update(() => props(one(id)).onClick({ defaultPrevented: false, stopPropagation() {} }));
    await flip("codeshell");
    assert.equal(props(one("codeshell"))["aria-checked"], true);
    assert.ok(textOf(container).includes("已允许 1 个"));
    await flip("codeshell");
    assert.deepEqual(protectedWrites, [
      ["codeshell", true],
      ["codeshell", false],
    ]);
    assert.deepEqual(companionWrites, [], "Never mixed with other preferences");
  } else if (scenario === "upgrade") {
    assert.equal(props(toggle())["aria-checked"], false);
    assert.ok(textOf(container).includes("你曾允许 CodeShell 操作个别应用"));
    assert.deepEqual(writes, []);
    await click("保持关闭");
    assert.deepEqual(writes, [false]);
    assert.equal(props(toggle())["aria-checked"], false);
    assert.deepEqual(requests, []);
    assert.equal(restarts, 0);
  } else if (scenario === "driver-missing") {
    assert.equal(props(toggle())["aria-checked"], false);
    assert.equal(props(toggle()).disabled, true, "A missing driver cannot be enabled");
    assert.ok(textOf(container).includes("请更新或重新安装 CodeShell"));
    assert.equal(props(button("申请辅助功能权限")).disabled, true);
    assert.equal(props(button("申请屏幕录制权限")).disabled, true);
    await click("打开辅助功能设置");
    await click("打开屏幕录制设置");
    assert.deepEqual(settings, ["accessibility", "screenRecording"]);
    assert.deepEqual(requests, []);
    assert.deepEqual(writes, []);
    assert.equal(restarts, 0);
  } else if (scenario === "driver-missing-enabled") {
    assert.equal(props(toggle())["aria-checked"], true);
    assert.equal(props(toggle()).disabled, false, "An enabled feature can always be disabled");
    await setEnabled();
    assert.deepEqual(writes, [false]);
    assert.equal(props(toggle())["aria-checked"], false);
    assert.equal(props(toggle()).disabled, true, "A missing driver cannot be re-enabled");
    assert.deepEqual(requests, []);
    assert.deepEqual(settings, []);
    assert.equal(restarts, 0);
  } else if (scenario === "disable-active") {
    assert.equal(props(toggle())["aria-checked"], true);
    assert.ok(textOf(container).includes("电脑操作服务正在运行。"));
    await setEnabled();
    assert.deepEqual(writes, [false], "The running switch sends an explicit disable request");
    assert.equal(props(toggle())["aria-checked"], false);
    assert.ok(textOf(container).includes("电脑操作服务尚未运行。"));
    assert.ok(!textOf(container).includes("电脑操作服务正在运行。"));
    assert.equal(props(button("申请辅助功能权限")).disabled, true);
    assert.equal(props(button("申请屏幕录制权限")).disabled, true);
    assert.deepEqual(requests, []);
    assert.deepEqual(settings, []);
    assert.equal(restarts, 0, "Disabling takes effect without automatically restarting");
  } else if (scenario === "disable-unsaved") {
    await setEnabled();
    assert.deepEqual(writes, [false]);
    const alert = nodes(container).find((n) => props(n).role === "alert");
    assert.ok(
      alert && textOf(alert).includes("电脑操作这次已经停止"),
      "The user hears that it has stopped",
    );
    assert.ok(textOf(alert).includes("重启 CodeShell 后可能又会打开"), "and that it may come back");
    assert.equal(props(toggle())["aria-checked"], true, "The saved setting is still on");
    await setEnabled();
    assert.deepEqual(writes, [false, false], "Turning it off can be tried again");
  } else if (scenario === "disable-while-asked") {
    current.input = { stopped: false, foregroundHeld: false, userActive: false };
    current.active = true;
    await update(() => window.dispatchEvent(new Event("focus")));
    await click("申请辅助功能权限");
    await click("强制停止输入驱动");
    assert.deepEqual(controls, ["forceStop"], "Neither does it hold up the emergency stop");
    await setEnabled();
    assert.deepEqual(writes, [false], "An open permission prompt does not hold it up");
    assert.equal(props(toggle())["aria-checked"], false);
    await grant("accessibility");
    assert.equal(props(toggle())["aria-checked"], false);
  } else if (scenario.startsWith("request-") || scenario === "busy-focus") {
    const kind = scenario === "request-screen" ? "screenRecording" : "accessibility";
    const label = kind === "accessibility" ? "申请辅助功能权限" : "申请屏幕录制权限";
    const handler = props(button(label)).onClick;
    await update(() => {
      handler();
      handler();
    });
    assert.deepEqual(requests, [kind], "Same-frame double-click sends one request");
    assert.equal(props(toggle()).disabled, false, "A prompt never keeps the feature on");
    if (scenario === "busy-focus") {
      await update(() => window.dispatchEvent(new Event("focus")));
      assert.equal(reads, 1, "Returning focus cannot race a pending permission request");
    }
    await grant(kind);
    assert.ok(textOf(container).includes("已授权"));
    assert.equal(restarts, 0, "An OS permission response never restarts automatically");
    assert.equal(props(toggle()).disabled, false);
    if (scenario === "busy-focus") assert.equal(reads, 2, "Recheck queued focus after request");
    await click("重启 CodeShell");
    assert.equal(restarts, 1);
  } else if (scenario === "screen-settings-fallback") {
    assert.ok(!textOf(container).includes("申请屏幕录制权限"));
    await click("打开屏幕录制设置");
    assert.deepEqual(settings, ["screenRecording"]);
    assert.deepEqual(requests, []);
  } else if (scenario === "enable-retry") {
    await setEnabled();
    assert.deepEqual(writes, [true]);
    assert.equal(props(toggle())["aria-checked"], false, "Failed persistence retains old state");
    assert.ok(nodes(container).some((n) => props(n).role === "alert"));
    writesFail = false;
    await setEnabled();
    assert.deepEqual(writes, [true, true]);
    assert.equal(props(toggle())["aria-checked"], true);
    assert.ok(textOf(container).includes("重启 CodeShell"));
    assert.deepEqual(requests, [], "Enabling never requests permissions automatically");
    assert.equal(restarts, 0);
  } else if (scenario.startsWith("stale-read")) {
    const stale = structuredClone(current);
    const saved = !stale.enabled;
    await update(() => window.dispatchEvent(new Event("focus")));
    assert.equal(reads, 2);
    await setEnabled();
    assert.equal(props(toggle())["aria-checked"], saved);
    await update(() => slowRead.resolve(stale));
    assert.equal(props(toggle())["aria-checked"], saved, "Old reads cannot undo a saved toggle");
    assert.ok(textOf(container).includes("重启 CodeShell"));
  } else if (scenario === "refresh-on-return") {
    assert.ok(
      textOf(container).includes("原有授权可能失效"),
      "A missing grant explains that an update can invalidate the earlier one",
    );
    current.permissions.screenRecording = "granted";
    await update(() => window.dispatchEvent(new Event("focus")));
    assert.equal(reads, 2);
    assert.ok(textOf(container).includes("已授权"));
    visibility = "hidden";
    await update(() => document.dispatchEvent(new Event("visibilitychange")));
    assert.equal(reads, 2, "Hiding the app does not recheck permissions");
    visibility = "visible";
    current.permissions.accessibility = "granted";
    await update(() => document.dispatchEvent(new Event("visibilitychange")));
    assert.equal(reads, 3);
    assert.ok(!textOf(container).includes("原有授权可能失效"), "Fully granted hides the hint");
  } else if (scenario === "unmount") {
    await update(() => root.unmount());
    unmounted = true;
    await update(() => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      pending.reject(new Error("synthetic late failure"));
    });
    assert.equal(reads, 1, "Unmount removes the permission recheck listeners");
  } else if (scenario === "unsupported") {
    assert.ok(textOf(container).includes("仅支持 macOS"));
    assert.ok(!nodes(container).some((n) => props(n).role === "switch"));
    assert.ok(!textOf(container).includes("申请辅助功能权限"));
  } else if (scenario === "read-retry") {
    assert.ok(nodes(container).some((n) => props(n).role === "alert"));
    readsFail = false;
    await click("重新检查");
    assert.equal(props(toggle())["aria-checked"], false);
    assert.ok(!nodes(container).some((n) => props(n).role === "alert"));
  } else if (scenario === "english") {
    assert.ok(textOf(container).includes("Computer use (preview)"));
    assert.ok(textOf(container).includes("Screen recording"));
    assert.ok(textOf(container).includes("Not granted"));
    assert.ok(!textOf(container).includes("settingsX.computerUse"));
  } else if (scenario === "companion") {
    // Mimi has one switch: this page no longer owns a second companion switch,
    // size control or preview; it links to the single Mimi setting instead.
    assert.equal(
      nodes(container).filter((n) => props(n).role === "switch").length,
      1,
      "Only the computer-use feature switch remains on this page",
    );
    assert.ok(!textOf(container).includes("预览动作"));
    assert.ok(!nodes(container).some((n) => n.tagName === "SELECT"));
    assert.ok(textOf(container).includes("Mimi 只有一个开关"));
    assert.ok(textOf(container).includes("当前：未使用移动模式。"));
    await click("打开 Mimi 设置");
    assert.equal(mimiSettingsOpens, 1);
    assert.deepEqual(companionWrites, [], "The link never toggles Mimi by itself");
    assert.equal(companionPreviews, 0);
    assert.deepEqual(writes, [], "Companion never enables computer use");
    assert.deepEqual(requests, [], "Companion never requests OS permissions");
    assert.equal(restarts, 0);
  } else if (scenario === "shortcut-missing") {
    // A refused ⌘⇧Esc registration replaces the "press it any time" promise.
    assert.ok(textOf(container).includes("⌘⇧Esc 快捷键注册失败"));
    assert.ok(!textOf(container).includes("随时可按 ⌘⇧Esc 停止"));
    current = { ...current, input: { ...current.input!, shortcutUnavailable: false } };
    await update(() => window.dispatchEvent(new Event("focus")));
    assert.ok(textOf(container).includes("随时可按 ⌘⇧Esc 停止"));
    assert.ok(!textOf(container).includes("快捷键注册失败"));
  } else if (scenario === "scope") {
    // General settings must never mount the separate computer-use module.
    mock.module("./PermissionSection", () => ({ PermissionSection: () => null }));
    mock.module("./CloudAccountSettings", () => ({ CloudAccountSettings: () => null }));
    mock.module("../updater/UpdaterBanner", () => ({ UpdaterSettingsRow: () => null }));
    const { GeneralSection } = await import("./GeneralSection");
    await update(() =>
      root.render(<GeneralSection scope="project" activeProjectPath="/fixture" />),
    );
    assert.ok(!textOf(container).includes("电脑操作（试用）"));
    const previousReads = reads;
    await update(() => root.render(<GeneralSection scope="user" activeProjectPath={null} />));
    assert.ok(!textOf(container).includes("电脑操作（试用）"));
    assert.equal(reads, previousReads);
  } else throw new Error(`Unknown scenario: ${scenario}`);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(unhandled, [], "All asynchronous bridge failures are handled");
} finally {
  if (!unmounted) await update(() => root.unmount());
  document.body.removeChild(container);
}
