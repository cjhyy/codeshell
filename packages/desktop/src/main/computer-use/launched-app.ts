/** `launch_app` as a person opens an application: in front, with a window.
 *
 * The driver starts an application in the background and hands the focus back
 * at once. An editor that waits to be active before it offers its first window
 * then has none, or one below everything else. Opening the application once
 * more, as a click in the Dock does, brings both. */
import type { InputGateDecision } from "./input-gate-policy.js";

type JsonRecord = Record<string, unknown>;

export interface Launch {
  background: boolean;
  newInstance: boolean;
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

export interface LaunchHost {
  /** The executable of a running process. */
  executable(pid: number): Promise<string | undefined>;
  /** Runs `/usr/bin/open` with these arguments. */
  open(args: string[]): Promise<unknown>;
  list(query: { pid?: number; app?: string }): Promise<AppWindow[] | undefined>;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

const WINDOW_WAIT_MS = 3_000;
const POLL_MS = 120;
const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/;

const record = (value: unknown): JsonRecord | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;

const usable = (window: AppWindow) =>
  (window.layer ?? 0) === 0 && window.is_on_screen !== false && window.on_current_space !== false;

/** Where the application may still open after the user had a turn at the
 * keyboard; nowhere once the work was stopped. */
export function launchPlace(decision: InputGateDecision): "front" | "background" | undefined {
  if (decision.allow) return "front";
  if (decision.reason === "user-active" || decision.reason === "chat-open") return "background";
}

/** Takes CodeShell's own option out of the driver's arguments. */
export function launchRequest(args: JsonRecord): { args: JsonRecord; launch: Launch } {
  const { background, ...rest } = args;
  return {
    args: rest,
    launch: {
      background: background === true,
      newInstance: args.creates_new_application_instance === true,
    },
  };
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

/** The driver's answer with the window that is there now, or undefined to
 * leave it as it is. */
export async function showLaunchedApp(
  response: JsonRecord,
  launch: Launch,
  host: LaunchHost,
): Promise<{ response: JsonRecord; window?: AppWindow } | undefined> {
  const result = record(response.result);
  const app = record(result?.structuredContent);
  if (!result || !app || result.isError === true || typeof app.pid !== "number") return;
  const pid = app.pid;
  const known = Array.isArray(app.windows) ? (app.windows as AppWindow[]) : [];
  // `open -b` picks a running copy itself, so it cannot serve a second one.
  if (launch.newInstance || (launch.background && known.some(usable))) return;
  const bundle = app.bundle_id;
  if (typeof bundle !== "string" || !BUNDLE_ID.test(bundle)) return;
  // The running copy itself: its identifier may be unknown to the system, or
  // name another installed version.
  const path = /^(\/.+?\.app)\/Contents\/MacOS\//.exec((await host.executable(pid)) ?? "")?.[1];
  await host.open([...(launch.background ? ["-g"] : []), ...(path ? [path] : ["-b", bundle])]);

  const now = host.now ?? Date.now;
  const sleep = host.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const deadline = now() + WINDOW_WAIT_MS;
  let windows: AppWindow[];
  for (;;) {
    const own = ((await host.list({ pid })) ?? []).filter(usable);
    windows = own.length ? own : ((await host.list({ app: bundle })) ?? []).filter(usable);
    if (windows.length || now() >= deadline) break;
    await sleep(POLL_MS);
  }
  windows.sort((a, b) => (b.z_index ?? -1) - (a.z_index ?? -1));
  const window = windows[0];
  const { self_activation_suppressed: _suppressed, ...facts } = app;
  const name = typeof app.name === "string" ? app.name : bundle;
  const text = window
    ? [
        `${name} is open${launch.background ? " in the background" : " in front"} (pid ${window.pid}).`,
        ...windows.map((w) => `- "${w.title ?? ""}" [window_id: ${w.window_id}]`),
      ].join("\n")
    : `${name} is running (pid ${pid}) but shows no window. For a new document call hotkey with this pid and keys ["cmd", "n"], then list_windows.`;
  return {
    ...(window && { window }),
    response: {
      ...response,
      result: {
        ...result,
        content: [{ type: "text", text }],
        structuredContent: {
          ...facts,
          pid: window?.pid ?? pid,
          windows,
          launch_state: { ...record(app.launch_state), window_ready: !!window },
          ...(window && !launch.background && { in_front: true }),
        },
      },
    },
  };
}
