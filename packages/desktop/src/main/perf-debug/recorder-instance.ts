import { isWorkerPerfSample } from "../../shared/perf-debug.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { PerfRecorder } from "./perf-recorder.js";

/**
 * Same directory as `desktopLogDir()`; inlined because bridge tests replace
 * the desktop-logger module with a `dlog`-only mock.
 */
export function perfLogDir(): string {
  return join(process.env.CODE_SHELL_HOME || join(homedir(), ".code-shell"), "logs", "desktop");
}

/** Process-wide developer-mode recorder; free of Electron imports so bridges and tests can use it. */
export const perfRecorder = new PerfRecorder({ logDir: perfLogDir() });

/**
 * Count one worker stdout line and consume the worker's `host/perfSample`
 * notification so it never reaches renderers. Returns true when consumed.
 */
export function consumeWorkerPerfLine(
  message: { method?: unknown; params?: unknown; id?: unknown } | undefined,
  recorder: PerfRecorder = perfRecorder,
): boolean {
  recorder.noteWorkerLine();
  if (message?.method !== "host/perfSample") return false;
  if (message.id === undefined && isWorkerPerfSample(message.params))
    recorder.recordWorker(message.params);
  return true;
}
