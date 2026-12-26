/** `launch_app` and `bring_to_front` as a person opens an application: in
 * front, with a window.
 *
 * The driver starts an application in the background and hands the focus back
 * at once. An editor that waits to be active before it offers its first window
 * then has none, and the driver brings nothing to the front that has no window.
 * Opening the running copy once more, as a click in the Dock does, gives it one.
 *
 * Only the driver's own `bring_to_front` may put it in front: for eight seconds
 * after some launches the driver pushes back an application anyone else raised. */
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { InputGateDecision, InputGateState } from "./input-gate-policy.js";

type JsonRecord = Record<string, unknown>;

export interface Launch {
  background: boolean;
  newInstance: boolean;
  /** Folders for Finder to show, which the driver was not asked for. */
  folders?: string[];
}

/** One row of the driver's `list_windows`. */
export interface AppWindow {
  pid: number;
  window_id: number;
  title?: string;
  layer?: number;
  /** Higher is nearer the front. */
  z_index?: number | null;
  is_on_screen?: boolean;
  on_current_space?: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
}

export interface AppHost {
  /** The user stopped the work, or switched computer control off. */
  stopped(): boolean;
  /** Where the application may go, once the user had a turn at the keyboard. */
  place(): Promise<"front" | "background" | undefined>;
  /** The executable of a running process. */
  executable(pid: number): Promise<string | undefined>;
  /** Runs `/usr/bin/open` with these arguments. */
  open(args: string[]): Promise<unknown>;
  /** The driver's `bring_to_front`; whether the window is in front now. */
  front(pid: number, windowId: number): Promise<boolean>;
  list(query: { pid?: number; app?: string }): Promise<AppWindow[] | undefined>;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

const WINDOW_WAIT_MS = 2_500;
const POLL_MS = 120;
const TYPING_PAUSE_MS = 1_500;
const FINDER = "com.apple.finder";
const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/;

const record = (value: unknown): JsonRecord | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

const usable = (window: AppWindow) =>
  (window.layer ?? 0) === 0 && window.is_on_screen !== false && window.on_current_space !== false;

/** Where an application may still go; nowhere once the work was stopped. */
export function launchPlace(decision: InputGateDecision): "front" | "background" | undefined {
  if (decision.allow) return "front";
  if (decision.reason === "user-active" || decision.reason === "chat-open") return "background";
}

/** A plain folder. An application or another package is a folder as well, and
 * Finder would start it, past the user's permission for that application. */
function folderPath(url: unknown): string | undefined {
  if (typeof url !== "string") return;
  try {
    const named = url.startsWith("file://") ? fileURLToPath(url) : url;
    if (!isAbsolute(named)) return;
    const path = realpathSync(named);
    if (extname(path) || existsSync(join(path, "Contents"))) return;
    return statSync(path).isDirectory() ? path : undefined;
  } catch {
    return;
  }
}

/** Takes CodeShell's own option out of the driver's arguments, and the folders
 * for Finder: the driver opens those on the main thread it parks when its own
 * cursor is off, and fails after ten seconds. */
export function launchRequest(args: JsonRecord): { args: JsonRecord; launch: Launch } {
  const { background, ...rest } = args;
  const launch: Launch = {
    background: background === true,
    newInstance: args.creates_new_application_instance === true,
  };
  if (args.bundle_id === FINDER && Array.isArray(args.urls) && args.urls.length) {
    const folders = args.urls.map(folderPath);
    if (folders.every((path) => path !== undefined)) {
      const { urls: _urls, ...others } = rest;
      return { args: others, launch: { ...launch, folders } };
    }
  }
  return { args: rest, launch };
}

export function launchSchema(schema: JsonRecord): JsonRecord {
  return {
    ...schema,
    properties: {
      ...record(schema.properties),
      background: {
        type: "boolean",
        description:
          "CodeShell opens the application in front, like a click in the Dock. True keeps it behind the user's windows: only when they asked for background work, or nobody is watching.",
      },
    },
  };
}

export interface TypingPauseOptions {
  gate(): InputGateState | Omit<InputGateState, "version"> | undefined;
  sessionIds: readonly string[];
  limitMs: number;
  /** Time since the last key on the user's keyboard; undefined when unknown. */
  keyIdleMs(): Promise<number | undefined>;
  notice(notice: { kind: "held" | "released" }): void;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

/** A window that comes to the front takes the keys the user is typing, so it
 * waits for a pause. A moving mouse loses nothing: they may well be watching.
 * Stop, cancel or a lost gate end the wait; the gate then decides as usual. */
export async function waitForTypingPause(options: TypingPauseOptions): Promise<boolean> {
  const now = options.now ?? Date.now;
  const deadline = now() + options.limitMs;
  let held = false;
  let paused: boolean;
  for (;;) {
    const gate = options.gate();
    paused =
      !gate?.userActive ||
      !!gate.holdAll ||
      options.sessionIds.some((id) => gate.cancelledSessions.includes(id)) ||
      ((await options.keyIdleMs()) ?? 0) >= TYPING_PAUSE_MS;
    if (paused || now() >= deadline) break;
    if (!held) options.notice({ kind: "held" });
    held = true;
    await (options.sleep ?? wait)(250);
  }
  if (held) options.notice({ kind: "released" });
  return paused;
}

/** The driver's answer about an application, with the window that is there now
 * and in front; undefined leaves the answer as it is. */
export async function showApp(
  response: JsonRecord,
  launch: Launch,
  host: AppHost,
): Promise<{ response: JsonRecord; window?: AppWindow; front: boolean } | undefined> {
  const result = record(response.result);
  const app = record(result?.structuredContent);
  if (!result || !app || typeof app.pid !== "number") return;
  // `bring_to_front` for an application that has no window yet.
  const windowless = app.code === "window_target_not_found";
  if (result.isError === true && !windowless) return;
  const pid = app.pid;
  let windows = (Array.isArray(app.windows) ? (app.windows as AppWindow[]) : []).filter(usable);
  if (launch.background && windows.length && !launch.folders) return;
  const executable = await host.executable(pid);
  const path = /^(\/.+?\.app)\/Contents\/MacOS\//.exec(executable ?? "")?.[1];
  const bundle = typeof app.bundle_id === "string" ? app.bundle_id : undefined;
  // The running copy itself: its identifier may be unknown to the system, or
  // name another installed version.
  const itself =
    bundle && launch.folders
      ? ["-b", bundle, ...launch.folders]
      : path
        ? [path]
        : bundle && BUNDLE_ID.test(bundle)
          ? ["-b", bundle]
          : undefined;
  if (!itself || host.stopped()) return;

  // Finder can report its old windows while it is still opening a folder.
  // Prefer a matching title, but allow localized titles at the deadline.
  const folders = new Set(launch.folders?.map((folder) => basename(folder).normalize()));
  const requestedFolder = (row: AppWindow) => folders.has(row.title?.normalize() ?? "");
  const now = host.now ?? Date.now;
  const appear = async (limitMs: number): Promise<AppWindow[]> => {
    const deadline = now() + limitMs;
    for (;;) {
      if (host.stopped()) return [];
      const own = ((await host.list({ pid })) ?? []).filter(usable);
      const found =
        own.length || !bundle || launch.newInstance
          ? own
          : ((await host.list({ app: bundle })) ?? []).filter(usable);
      if (now() >= deadline || (folders.size ? found.some(requestedFolder) : found.length))
        return found;
      await (host.sleep ?? wait)(POLL_MS);
    }
  };
  // `open` picks a running copy itself, so it cannot serve a second one.
  if (launch.newInstance) {
    if (!windows.length) windows = await appear(WINDOW_WAIT_MS);
  } else if (launch.folders || !windows.length) {
    await host.open(["-g", ...itself]);
    windows = await appear(launch.background ? 2 * WINDOW_WAIT_MS : WINDOW_WAIT_MS);
  }
  if (host.stopped()) return;
  let place = launch.background ? "background" : await host.place();
  if (!windows.length && place === "front" && !launch.newInstance) {
    // Some applications show nothing until they are the active one.
    await host.open(itself);
    windows = await appear(WINDOW_WAIT_MS - 2 * POLL_MS);
    if (host.stopped()) return;
    if (windows.length) place = await host.place();
  }
  windows.sort(
    (a, b) =>
      Number(requestedFolder(b)) - Number(requestedFolder(a)) ||
      (b.z_index ?? -1) - (a.z_index ?? -1),
  );
  const window = windows[0];
  const front = !!window && place === "front" && (await host.front(window.pid, window.window_id));

  const { self_activation_suppressed: _suppressed, ...facts } = app;
  const name =
    typeof app.name === "string"
      ? app.name
      : (path?.slice(path.lastIndexOf("/") + 1, -4) ?? bundle);
  const where = front
    ? "in front"
    : launch.background || place !== "background"
      ? "in the background"
      : "in the background, because the user is typing or chatting; go on there";
  const text = window
    ? [
        `${name} is open ${where} (pid ${window.pid}).`,
        ...windows.map((w) => `- "${w.title ?? ""}" [window_id: ${w.window_id}]`),
      ].join("\n")
    : launch.newInstance
      ? `A second ${name} is running (pid ${pid}) but shows no window. Call launch_app without creates_new_application_instance and use the window that is returned.`
      : `${name} is running (pid ${pid}) but shows no window. For a new document call hotkey with this pid and keys ["cmd", "n"], then list_windows.`;
  return {
    ...(window && { window }),
    front,
    response: {
      ...response,
      result: {
        content: [{ type: "text", text }],
        structuredContent: {
          ...(windowless ? {} : facts),
          pid: window?.pid ?? pid,
          windows,
          launch_state: { ...record(app.launch_state), window_ready: !!window },
          in_front: front,
        },
      },
    },
  };
}
