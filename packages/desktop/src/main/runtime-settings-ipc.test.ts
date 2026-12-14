import { expect, test } from "bun:test";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { registerRuntimeSettingsIpc } from "./runtime-settings-ipc.js";
import {
  createRuntimeSettingsApi,
  subscribeRuntimeCatalog,
} from "../preload/runtime-settings-api.js";
import { RUNTIME_SETTINGS_CHANGED, RUNTIME_SETTINGS_IPC } from "../shared/runtime-settings.js";

function fixture() {
  const frame = {};
  const emitted: string[] = [];
  const sender = {
    mainFrame: frame,
    isDestroyed: () => false,
    send: (channel: string) => emitted.push(channel),
  };
  const signal = new AbortController();
  const calls: unknown[][] = [];
  let handler!: (event: IpcMainInvokeEvent, data: unknown) => Promise<unknown>;
  let trusted = true;
  registerRuntimeSettingsIpc(
    {
      handle(channel, handle) {
        expect(channel).toBe(RUNTIME_SETTINGS_IPC);
        handler = handle;
      },
    },
    new Set([{ isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow]),
    () => {
      if (!trusted) throw Error("Untrusted document");
    },
    {
      documentSignal: () => signal.signal,
      async callBusiness(method, data, document) {
        calls.push([method, data, document]);
        return { rows: [] } as never;
      },
    },
  );
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  return {
    handler,
    event,
    signal,
    emitted,
    calls,
    untrust: () => {
      trusted = false;
    },
  };
}

test("the privileged settings invoke accepts only a current workbench main document", async () => {
  const f = fixture();
  for (const event of [
    { ...f.event, senderFrame: {} },
    { ...f.event, sender: { ...f.event.sender } },
  ])
    await expect(f.handler(event as IpcMainInvokeEvent, { action: "list" })).rejects.toThrow();
  f.untrust();
  await expect(f.handler(f.event, { action: "list" })).rejects.toThrow("Untrusted document");
  expect(f.calls).toEqual([]);
});

test("a bounded request is validated before private Host dispatch and local catalogue notification", async () => {
  const f = fixture();
  for (const value of [
    null,
    { action: "list", json: "{}" },
    { action: "test", cwd: "/tmp" },
    { action: "test", token: "a".repeat(64), command: "some-command" },
    { action: "revoke", token: "a".repeat(65) },
    { action: "probe" },
  ])
    await expect(f.handler(f.event, value)).rejects.toThrow(
      "Invalid external runtime settings request",
    );
  expect(f.calls).toEqual([]);
  await expect(f.handler(f.event, { action: "list" })).resolves.toEqual({ rows: [] });
  expect(f.emitted).toEqual([]);
  const token = "a".repeat(64);
  await f.handler(f.event, { action: "revoke", token });
  expect(f.calls).toEqual([
    ["external-runtime/settings", { action: "list" }, f.signal.signal],
    ["external-runtime/settings", { action: "revoke", token }, f.signal.signal],
  ]);
  expect(f.emitted).toEqual([RUNTIME_SETTINGS_CHANGED]);
  f.signal.abort();
  await expect(f.handler(f.event, { action: "list" })).rejects.toThrow();
});

test("preload exposes fixed operation shapes and an argument-free catalogue event", async () => {
  const requests: unknown[][] = [];
  const api = createRuntimeSettingsApi({
    async invoke(...args) {
      requests.push(args);
      return { rows: [] };
    },
  });
  await api.list();
  await api.refresh();
  await api.approve("first");
  await api.test("second");
  await api.revoke("third");
  expect(requests).toEqual([
    [RUNTIME_SETTINGS_IPC, { action: "list" }],
    [RUNTIME_SETTINGS_IPC, { action: "refresh" }],
    [RUNTIME_SETTINGS_IPC, { action: "approve", token: "first" }],
    [RUNTIME_SETTINGS_IPC, { action: "test", token: "second" }],
    [RUNTIME_SETTINGS_IPC, { action: "revoke", token: "third" }],
  ]);
  let listener: (...args: unknown[]) => void = () => {};
  let args: unknown[] = ["not called"];
  const unsubscribe = subscribeRuntimeCatalog(
    {
      on(channel, callback) {
        expect(channel).toBe(RUNTIME_SETTINGS_CHANGED);
        listener = callback;
      },
      removeListener(channel, callback) {
        expect([channel, callback]).toEqual([RUNTIME_SETTINGS_CHANGED, listener]);
      },
    } as never,
    (...event) => {
      args = event;
    },
  );
  listener({ hidden: true }, { hidden: true });
  expect(args).toEqual([]);
  unsubscribe();
});
