/** What opening an application needs from macOS and from the driver. */
import { execFile } from "node:child_process";
import { callDriverSide } from "./companion-window-tracker.js";
import type { AppHost, AppWindow } from "./launched-app.js";

function run(file: string, args: string[], timeout: number): Promise<string | undefined> {
  if (process.platform !== "darwin") return Promise.resolve(undefined);
  return new Promise((done) =>
    execFile(file, args, { timeout }, (error, out) => done(error ? undefined : out.trim())),
  );
}

/** Milliseconds since the last key on the keyboard. The host's activity signal
 * counts the mouse too. Reading the clock needs no permission and sees no key. */
export async function keyIdleMs(): Promise<number | undefined> {
  const script =
    'ObjC.import("CoreGraphics"); $.CGEventSourceSecondsSinceLastEventType($.kCGEventSourceStateHIDSystemState, $.kCGEventKeyDown)';
  const out = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], 2_000);
  const seconds = out ? Number(out) : NaN;
  return Number.isFinite(seconds) ? seconds * 1_000 : undefined;
}

export function appHost(
  socket: string,
  session: () => string | undefined,
): Pick<AppHost, "executable" | "open" | "front" | "list"> {
  const driver = async (name: string, args: Record<string, unknown>, timeoutMs?: number) =>
    (await callDriverSide(socket, session(), name, args, timeoutMs)) as
      | Record<string, unknown>
      | undefined;
  return {
    executable: async (pid) =>
      (await run("/bin/ps", ["-o", "comm=", "-p", String(pid)], 2_000)) || undefined,
    open: (args) => run("/usr/bin/open", args, 5_000),
    front: async (pid, windowId) =>
      (await driver("bring_to_front", { pid, window_id: windowId }, 3_000))?.activated === true,
    list: async (query) => {
      const rows = (await driver("list_windows", query))?.windows;
      return Array.isArray(rows) ? (rows as AppWindow[]) : undefined;
    },
  };
}
