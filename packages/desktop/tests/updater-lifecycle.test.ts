// Electron and updater mocks must stay isolated from other desktop suites.
import { expect, mock, spyOn, test } from "bun:test";
import type { UpdaterStatus } from "../src/main/updater.js";
import { EventEmitter } from "node:events";
import * as childProcess from "node:child_process";

const testIsolated = process.env.CODESHELL_UPDATER_FIXTURE === "1" ? test : test.skip;

testIsolated("async signature probes cannot overwrite newer updater states", async () => {
  const events = new EventEmitter();
  const broadcasts: UpdaterStatus[] = [];
  const logs: UpdaterStatus[] = [];
  let download = Promise.withResolvers<void>();
  const appEvents = new EventEmitter();
  const callbacks: Array<(error: null, stdout: string, stderr: string) => void> = [];
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const resources = Object.getOwnPropertyDescriptor(process, "resourcesPath");
  const previousForce = process.env.CODESHELL_FORCE_MAC_AUTO_UPDATE;
  delete process.env.CODESHELL_FORCE_MAC_AUTO_UPDATE;
  Object.defineProperty(process, "platform", { value: "darwin" });
  Object.defineProperty(process, "resourcesPath", {
    value: "/tmp/codeshell-updater-fixture",
    configurable: true,
  });
  const exec = spyOn(childProcess, "execFile").mockImplementation((...args: any[]) => {
    callbacks.push(args.at(-1));
    return {} as any;
  });
  mock.module("electron", () => ({
    BrowserWindow: {
      getAllWindows: () => [
        { isDestroyed: () => true },
        {
          isDestroyed: () => false,
          webContents: {
            send: (name: string, status: UpdaterStatus) => {
              expect(name).toBe("updater:status");
              broadcasts.push(status);
            },
          },
        },
      ],
    },
    app: Object.assign(appEvents, {
      isPackaged: true,
      getVersion: () => "1.0.0",
      getAppPath: () => "/Applications/CodeShell.app/Contents/Resources/app.asar",
      getPath: () => "/tmp/codeshell-updater-fixture/downloads",
    }),
  }));
  mock.module("electron-updater", () => ({
    autoUpdater: Object.assign(events, {
      setFeedURL: () => {},
      downloadUpdate: () => download.promise,
    }),
  }));
  mock.module("../src/main/desktop-logger.js", () => ({
    dlog: (_source: string, name: string, status: UpdaterStatus) => {
      if (name === "updater.status") logs.push(status);
    },
  }));
  try {
    const updater = await import("../src/main/updater.js");
    updater.initUpdater();
    events.emit("update-available", { version: "2.0.0" });
    expect(callbacks).toHaveLength(2);
    events.emit("error", new Error("newer update check failed"));
    for (const done of callbacks) done(null, "", "");
    await new Promise((resolve) => setImmediate(resolve));
    expect(updater.getLastStatus()).toMatchObject({
      kind: "error",
      message: "newer update check failed",
    });

    events.emit("update-available", { version: "3.0.0" });
    events.emit("checking-for-update");
    await new Promise((resolve) => setImmediate(resolve));
    expect(updater.getLastStatus()).toEqual({ kind: "checking" });

    events.emit("update-available", { version: "4.0.0" });
    events.emit("update-not-available", { version: "5.0.0" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(updater.getLastStatus()).toEqual({ kind: "not-available", version: "5.0.0" });

    events.emit("update-available", { version: "6.0.0" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(updater.getLastStatus()).toEqual({ kind: "available", version: "6.0.0" });

    logs.length = broadcasts.length = 0;
    function progress(percent: number, transferred: number) {
      events.emit("download-progress", { percent, transferred, total: 1000 });
    }
    const first = updater.downloadUpdate();
    for (let i = 1; i <= 1000; i++) progress(i / 10, i);
    for (let i = 0; i < 30; i++) progress(i % 2 ? 100 : 99, 1000);
    expect(broadcasts).toHaveLength(1031);
    expect(
      broadcasts
        .slice(1, 1001)
        .every(
          (status, index) =>
            status.kind === "downloading" &&
            status.percent === Math.round((index + 1) / 10) &&
            status.transferred === index + 1 &&
            status.total === 1000,
        ),
    ).toBe(true);
    expect(logs).toHaveLength(11);
    expect(logs.map((s) => s.kind === "downloading" && s.percent)).toEqual(
      Array.from({ length: 11 }, (_, index) => index * 10),
    );
    events.emit("error", new Error("connection lost"));
    expect(logs.at(-1)).toMatchObject({ kind: "error", message: "connection lost" });
    expect(broadcasts.at(-1)).toEqual(logs.at(-1));
    const prior = download;
    download = Promise.withResolvers<void>();
    events.emit("update-available", { version: "7.0.0" });
    await new Promise((resolve) => setImmediate(resolve));
    const next = updater.downloadUpdate();
    progress(13, 130);
    expect(logs.slice(-2)).toMatchObject([
      { kind: "downloading", percent: 0 },
      { kind: "downloading", percent: 13 },
    ]);
    prior.reject(Error("late rejection"));
    await first;
    expect(updater.getLastStatus()).toMatchObject({ kind: "downloading", percent: 13 });
    progress(13.4, 134);
    expect(updater.getLastStatus()).toMatchObject({ kind: "downloading", transferred: 134 });
    events.emit("update-downloaded", { version: "7.0.0" });
    download.resolve();
    await next;
    progress(15, 150);
    expect(logs.at(-1)).toEqual({ kind: "downloaded", version: "7.0.0" });
    expect(broadcasts.at(-1)).toEqual(logs.at(-1));
    expect(updater.getLastStatus()).toEqual(logs.at(-1));
  } finally {
    appEvents.emit("before-quit");
    exec.mockRestore();
    Object.defineProperty(process, "platform", platform);
    if (resources) Object.defineProperty(process, "resourcesPath", resources);
    else delete (process as any).resourcesPath;
    if (previousForce === undefined) delete process.env.CODESHELL_FORCE_MAC_AUTO_UPDATE;
    else process.env.CODESHELL_FORCE_MAC_AUTO_UPDATE = previousForce;
  }
});
