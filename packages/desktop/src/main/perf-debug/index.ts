import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import {
  app,
  BrowserWindow,
  contentTracing,
  ipcMain,
  shell,
  type IpcMainInvokeEvent,
} from "electron";
import {
  PERF_DEBUG_CHANGED_CHANNEL,
  type PerfDebugRequest,
  type PerfDebugState,
  type PerfTraceResult,
} from "../../shared/perf-debug.js";
import { createMainLoopMonitor, instrumentIpcHandle } from "./ipc-timing.js";
import { perfLogDir, perfRecorder } from "./recorder-instance.js";

/**
 * Developer mode: hidden switch (triple-click the version in Settings) that
 * turns on performance instrumentation across Main, the agent worker and the
 * renderer, plus a HUD and Chrome trace capture.
 *
 * Importing this module installs the `ipcMain.handle` timing wrapper, so
 * `main/index.ts` imports it before anything registers a handler.
 */
instrumentIpcHandle(ipcMain as never, perfRecorder);

const mainLoop = createMainLoopMonitor(perfRecorder);
const TRACE_LIMIT_MS = 60_000;
const TRACE_CATEGORIES = [
  "toplevel",
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "disabled-by-default-devtools.timeline.stack",
  "disabled-by-default-v8.cpu_profiler",
  "v8.execute",
  "blink.user_timing",
  "latencyInfo",
  "loading",
  "ipc",
];

function settingsFile(): string {
  return join(
    process.env.CODE_SHELL_HOME || join(homedir(), ".code-shell"),
    "desktop-developer-mode.json",
  );
}

function readPersisted(): boolean {
  try {
    return (JSON.parse(readFileSync(settingsFile(), "utf8")) as PerfDebugState).enabled === true;
  } catch {
    return false;
  }
}

async function persist(enabled: boolean): Promise<void> {
  const file = settingsFile();
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({ enabled } satisfies PerfDebugState)}\n`, "utf8");
}

function applyEnabled(enabled: boolean): void {
  perfRecorder.setEnabled(enabled);
  if (enabled) mainLoop.start();
  else mainLoop.stop();
  for (const window of BrowserWindow.getAllWindows())
    if (!window.isDestroyed()) window.webContents.send(PERF_DEBUG_CHANGED_CHANNEL, { enabled });
}

function pageOf(event: IpcMainInvokeEvent): string | undefined {
  try {
    const url = new URL(event.sender.getURL());
    return `${url.pathname.split("/").pop() ?? ""}${url.hash}`.slice(0, 120) || undefined;
  } catch {
    return undefined;
  }
}

let traceTimer: ReturnType<typeof setTimeout> | null = null;

async function startTrace(): Promise<PerfTraceResult> {
  if (perfRecorder.tracing) return { ok: true };
  await contentTracing.startRecording({
    included_categories: TRACE_CATEGORIES,
    recording_mode: "record-until-full",
  });
  perfRecorder.tracing = true;
  // A forgotten recording must not grow until memory runs out.
  traceTimer = setTimeout(() => void stopTrace(), TRACE_LIMIT_MS);
  return { ok: true };
}

async function stopTrace(): Promise<PerfTraceResult> {
  if (!perfRecorder.tracing) return { ok: false, error: "not recording" };
  if (traceTimer) clearTimeout(traceTimer);
  traceTimer = null;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = join(perfLogDir(), "traces", `trace-${stamp}.json`);
  await mkdir(dirname(file), { recursive: true });
  try {
    const path = await contentTracing.stopRecording(file);
    shell.showItemInFolder(path);
    return { ok: true, path };
  } finally {
    perfRecorder.tracing = false;
  }
}

async function handle(event: IpcMainInvokeEvent, request: PerfDebugRequest): Promise<unknown> {
  // Only first-party app windows: webviews and panel guests have no BrowserWindow.
  if (!BrowserWindow.fromWebContents(event.sender)) throw new Error("debug:perf: untrusted sender");
  switch (request?.op) {
    case "state":
      return { enabled: perfRecorder.enabled } satisfies PerfDebugState;
    case "setEnabled": {
      const enabled = request.enabled === true;
      await persist(enabled);
      applyEnabled(enabled);
      return { enabled } satisfies PerfDebugState;
    }
    case "snapshot":
      return perfRecorder.snapshot();
    case "report":
      if (
        request.report &&
        Array.isArray(request.report.samples) &&
        Array.isArray(request.report.events)
      )
        perfRecorder.recordRenderer(request.report, pageOf(event));
      return null;
    case "openDevTools":
      event.sender.openDevTools({ mode: "detach" });
      return null;
    case "startTrace":
      return startTrace().catch((error) => ({ ok: false, error: String(error) }));
    case "stopTrace":
      return stopTrace().catch((error) => ({ ok: false, error: String(error) }));
    case "revealLogs":
      await perfRecorder.flush();
      shell.showItemInFolder(perfRecorder.logFile);
      return null;
    default:
      throw new Error("debug:perf: unknown op");
  }
}

export function registerPerfDebugIpc(): void {
  ipcMain.handle("debug:perf", handle);
  app.on("before-quit", () => {
    mainLoop.stop();
    void perfRecorder.flush();
  });
  if (readPersisted()) applyEnabled(true);
}
