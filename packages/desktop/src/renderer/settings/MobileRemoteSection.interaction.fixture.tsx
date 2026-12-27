// A fresh process mounts the real dialog and toast providers, which other renderer suites replace.
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";

ensureMiniDom();
Object.defineProperty(HTMLElement.prototype, "isConnected", {
  configurable: true,
  get() {
    return document.body.contains(this);
  },
});
window.requestAnimationFrame = (callback) =>
  setTimeout(() => callback(performance.now()), 0) as unknown as number;
window.cancelAnimationFrame = (id) => clearTimeout(id);
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: () => "zh", setItem() {} },
});
const { MobileRemoteSection } = await import("./AdvancedSections");
const { DialogProvider } = await import("../ui/DialogProvider");
const { ToastProvider } = await import("../ui/ToastProvider");

const off = () => () => {};
let diskFull = true;
let devices: { id: string; name: string; createdAt: number; revokedAt?: number }[] = [
  { id: "phone", name: "Synthetic phone", createdAt: 1 },
];
const removed: string[] = [];
Object.defineProperty(window, "codeshell", {
  configurable: true,
  value: {
    cloudAccount: { status: async () => ({ state: "signed-out" }), onStatus: off },
    mobileRemote: {
      status: async () => ({ running: false }),
      relay: { status: async () => ({ state: "unregistered", registered: false }), onStatus: off },
      listDevices: async () => structuredClone(devices),
      passcodeStatus: async () => ({ isSet: true }),
      cloudflaredInstalled: async () => true,
      onlineDevices: async () => [],
      terminalAccess: async () => false,
      onDownloadProgress: off,
      onTunnelStatus: off,
      onOnlineChange: off,
      // The computer refuses the phone either way, and lists it until that is saved.
      async removeDevice(id: string) {
        removed.push(id);
        devices = diskFull ? devices.map((device) => ({ ...device, revokedAt: 2 })) : [];
        return { saved: !diskFull };
      },
    },
  },
});

function nodes(node: any): any[] {
  return [node, ...Array.from(node.childNodes ?? []).flatMap(nodes)];
}
function props(node: any): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? node[key] : {};
}
function textOf(node: any): string {
  const children = Array.from(node.childNodes ?? []);
  return children.length ? children.map(textOf).join("") : (node.data ?? node.textContent ?? "");
}
async function click(label: string, parent: any) {
  const found = nodes(parent).find((node) => node.tagName === "BUTTON" && textOf(node) === label);
  assert.ok(found, `Missing action: ${label}`);
  await act(async () => {
    props(found).onClick();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await flushMicrotasks();
  });
}
const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);
const page = () => textOf(document.body);
async function remove() {
  await click("删除", container);
  const dialog = nodes(document.body).find((node) => props(node).role === "dialog");
  assert.match(textOf(dialog), /「Synthetic phone」会立即断开它/);
  await click("删除", dialog);
}

await act(async () => {
  root.render(
    <DialogProvider>
      <ToastProvider>
        <MobileRemoteSection />
      </ToastProvider>
    </DialogProvider>,
  );
  await flushMicrotasks();
});
assert.doesNotMatch(page(), /已停用/);

await remove();
assert.match(page(), /已断开，但没有保存，请重试/);
assert.doesNotMatch(page(), /已删除设备/);
assert.match(textOf(container), /Synthetic phone已停用/);

diskFull = false;
await remove();
assert.match(page(), /已删除设备/);
assert.doesNotMatch(textOf(container), /Synthetic phone/);
assert.deepEqual(removed, ["phone", "phone"]);
await act(async () => root.unmount());
process.exit(0);
