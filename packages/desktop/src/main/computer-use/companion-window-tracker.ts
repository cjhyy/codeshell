/** Where the windows Mimi works in are, from the driver's read-only
 * `list_windows`: visible, moved, covered/minimized/elsewhere, or closed, and
 * which window is in front. Geometry and identities only, never titles.
 * Runs in the CUA proxy while input is flowing; idle otherwise. */
import { createConnection } from "node:net";
import type { InputGateState } from "./input-gate-policy.js";

export interface TrackerRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DriverWindow {
  pid: number;
  windowId: number;
  bounds: TrackerRect;
  /** Higher is nearer the front; undefined when the driver cannot tell. */
  z?: number;
  onScreen: boolean;
  onCurrentSpace: boolean;
}

export type WindowVisibility = "visible" | "moved" | "hidden" | "closed";

export interface WindowTarget {
  pid: number;
  windowId?: number;
}

/** A window this much covered by windows in front of it counts as hidden. */
export const HIDDEN_COVERAGE = 0.6;
const MAX_WINDOWS = 512;

type JsonRecord = Record<string, unknown>;
const record = (value: unknown): JsonRecord | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 100_000;
const id = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

/** Layer-0 windows from a `list_windows` result; malformed rows are skipped. */
export function parseDriverWindows(structured: unknown): DriverWindow[] | undefined {
  const value = record(structured);
  const rows = Array.isArray(structured) ? structured : value?.windows;
  if (!Array.isArray(rows)) return undefined;
  const windows: DriverWindow[] = [];
  for (const raw of rows.slice(0, MAX_WINDOWS)) {
    const row = record(raw);
    const bounds = record(row?.bounds);
    const pid = id(row?.pid);
    const windowId = id(row?.window_id);
    if (!row || !bounds || !pid || !windowId) continue;
    if (row.layer !== undefined && row.layer !== 0) continue;
    const { x, y, width, height } = bounds;
    if (!finite(x) || !finite(y) || !finite(width) || !finite(height)) continue;
    if (width <= 0 || height <= 0) continue;
    windows.push({
      pid,
      windowId,
      bounds: { x, y, width, height },
      ...(finite(row.z_index) ? { z: row.z_index } : {}),
      onScreen: row.is_on_screen !== false,
      onCurrentSpace: row.on_current_space !== false,
    });
  }
  return windows;
}

const shown = (window: DriverWindow) => window.onScreen && window.onCurrentSpace;

/** The frontmost window on the current Space, by the driver's stacking order. */
export function frontWindow(windows: readonly DriverWindow[]): DriverWindow | undefined {
  let front: DriverWindow | undefined;
  for (const window of windows) {
    if (!shown(window) || window.z === undefined) continue;
    if (!front || window.z > front.z!) front = window;
  }
  return front;
}

/** True when the frontmost window belongs to `target` (its window, when named). */
function matchesTarget(front: DriverWindow, target: WindowTarget): boolean {
  return (
    front.pid === target.pid &&
    (target.windowId === undefined || front.windowId === target.windowId)
  );
}

export function targetInFront(windows: readonly DriverWindow[], target: WindowTarget): boolean {
  const front = frontWindow(windows);
  return !!front && matchesTarget(front, target);
}

function overlap(a: TrackerRect, b: TrackerRect): TrackerRect | undefined {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : undefined;
}

/** Fraction covered by the union of the windows, capped at the requested
 * threshold so visibility checks can stop as soon as the target is hidden. */
export function coveredShare(rect: TrackerRect, covers: readonly TrackerRect[], cap = 1): number {
  const area = rect.width * rect.height;
  const needed = area * cap;
  const parts: TrackerRect[] = [];
  for (const cover of covers) {
    const part = overlap(rect, cover);
    if (!part) continue;
    if (part.width * part.height >= needed) return cap;
    parts.push(part);
  }
  if (!parts.length) return 0;
  if (parts.length === 1) return (parts[0].width * parts[0].height) / area;

  // In each vertical strip the same windows overlap. Merge their y ranges
  // in top-to-bottom order so overlapping covers count only once.
  parts.sort((a, b) => a.y - b.y);
  const edges = parts.flatMap((p) => [p.x, p.x + p.width]).sort((a, b) => a - b);
  let covered = 0;
  for (let i = 1; i < edges.length; i++) {
    const left = edges[i - 1];
    const right = edges[i];
    if (right === left) continue;
    let bottom = rect.y;
    let height = 0;
    for (const part of parts) {
      if (part.x >= right || part.x + part.width <= left) continue;
      const end = part.y + part.height;
      if (end <= bottom) continue;
      height += end - Math.max(part.y, bottom);
      bottom = end;
      if (bottom === rect.y + rect.height) break;
    }
    covered += (right - left) * height;
    if (covered >= needed) return cap;
  }
  return covered / area;
}

const sameRect = (a?: TrackerRect, b?: TrackerRect) =>
  !!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/** Visibility of one window. `previous` is the frame last reported for it. */
export function windowVisibility(
  windows: readonly DriverWindow[],
  target: { pid: number; windowId: number },
  previous?: TrackerRect,
): { visibility: WindowVisibility; frame?: TrackerRect } {
  const window = windows.find((w) => w.pid === target.pid && w.windowId === target.windowId);
  if (!window) return { visibility: "closed" };
  const frame = { ...window.bounds };
  if (!shown(window)) return { visibility: "hidden", frame };
  // Without stacking order nothing is known to cover it.
  const covers =
    window.z === undefined
      ? []
      : windows
          .filter((w) => w !== window && shown(w) && w.z !== undefined && w.z > window.z!)
          .map((w) => w.bounds);
  if (coveredShare(frame, covers, HIDDEN_COVERAGE) >= HIDDEN_COVERAGE)
    return { visibility: "hidden", frame };
  return { visibility: previous && !sameRect(previous, frame) ? "moved" : "visible", frame };
}

export interface WindowChange {
  pid: number;
  windowId: number;
  visibility: WindowVisibility;
  frame?: TrackerRect;
}

export interface CompanionWindowTrackerOptions {
  /** One read of the layer-0 windows on the screen, or of all of them;
   * undefined when the driver did not answer in time. */
  query(scope: "screen" | "all"): Promise<DriverWindow[] | undefined>;
  onChange(change: WindowChange): void;
  intervalMs?: number;
  /** Polling stops this long after the last watched input. */
  idleMs?: number;
  now?: () => number;
}

/** Polls while input is flowing and reports only changes. */
export class CompanionWindowTracker {
  private readonly watched = new Map<string, { pid: number; windowId: number }>();
  private readonly reported = new Map<string, WindowChange>();
  private latest?: { at: number; startedAt: number; windows: DriverWindow[] };
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight?: Promise<DriverWindow[] | undefined>;
  private lastWatch = Number.NEGATIVE_INFINITY;
  private typingCueActive = false;
  private closed = false;
  private readonly now: () => number;

  constructor(private readonly options: CompanionWindowTrackerOptions) {
    this.now = options.now ?? (() => performance.now());
  }

  /** Follow this window from now on (an input call names it). */
  watch(target: WindowTarget): void {
    if (this.closed) return;
    this.lastWatch = this.now();
    if (target.windowId !== undefined) {
      const key = `${target.pid}:${target.windowId}`;
      this.watched.delete(key);
      this.watched.set(key, { pid: target.pid, windowId: target.windowId });
      while (this.watched.size > 8) {
        const oldest = this.watched.keys().next().value!;
        this.watched.delete(oldest);
        this.reported.delete(oldest);
      }
    }
    this.schedule();
  }

  /** Track layout more closely while an anchored edit is active. */
  setTypingCueActive(active: boolean): void {
    if (this.closed || active === this.typingCueActive) return;
    this.typingCueActive = active;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.schedule();
  }

  /** Last observed visibility, including while the polling loop is idle. */
  visibility(target: WindowTarget): WindowChange | undefined {
    if (target.windowId === undefined) return undefined;
    return this.reported.get(`${target.pid}:${target.windowId}`);
  }

  /** A window may change between inputs. Reuse a poll or yield check only
   * if it actually started during this input and the call did not wait. */
  async inputVisibility(
    target: WindowTarget,
    inputStartedAt?: number,
  ): Promise<WindowChange | undefined> {
    const sampledThisInput =
      inputStartedAt !== undefined &&
      this.latest &&
      this.latest.startedAt >= inputStartedAt &&
      this.now() - inputStartedAt < 100 &&
      this.visibility(target);
    const windows =
      sampledThisInput && !this.inFlight ? this.latest?.windows : await this.windows(0);
    const change = this.visibility(target);
    // A failed read can retain the last visibility verdict but cannot move a
    // fresh AX snapshot back to the last successfully sampled frame.
    return !windows && change
      ? { pid: change.pid, windowId: change.windowId, visibility: change.visibility }
      : change;
  }

  /** Windows no older than `maxAgeMs`, reading again when needed. */
  async windows(maxAgeMs = 250): Promise<DriverWindow[] | undefined> {
    if (this.closed) return undefined;
    if (this.latest && this.now() - this.latest.at < maxAgeMs) return this.latest.windows;
    return this.read();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.watched.clear();
    this.reported.clear();
  }

  private read(): Promise<DriverWindow[] | undefined> {
    if (this.inFlight) return this.inFlight;
    const startedAt = this.now();
    const pending = this.list()
      .catch(() => undefined)
      .then((listed) => {
        if (listed && !this.closed) {
          this.latest = { at: this.now(), startedAt, windows: listed.windows };
          this.report(listed.windows, listed.all);
        }
        return listed?.windows;
      })
      .finally(() => {
        if (this.inFlight === pending) this.inFlight = undefined;
      });
    this.inFlight = pending;
    return pending;
  }

  /** What is on the screen settles what is covered and what is in front, and
   * takes the driver a few milliseconds. Listing every window takes it up to a
   * second the first time, so that is only for a window missing here: it may
   * be minimized or on another Space, or gone. */
  private async list(): Promise<{ windows: DriverWindow[]; all?: true } | undefined> {
    const windows = await this.options.query("screen");
    if (!windows) return undefined;
    const missing = [...this.watched].some(
      ([key, { pid, windowId }]) =>
        this.reported.get(key)?.visibility !== "closed" &&
        !windows.some((window) => window.pid === pid && window.windowId === windowId),
    );
    const all = missing ? await this.options.query("all").catch(() => undefined) : undefined;
    return all ? { windows: all, all: true } : { windows };
  }

  private report(windows: DriverWindow[], all?: true): void {
    for (const [key, target] of this.watched) {
      const before = this.reported.get(key);
      const next = windowVisibility(windows, target, before?.frame);
      // Not on the screen, and no word on whether it still exists.
      if (next.visibility === "closed" && !all && before?.visibility !== "closed")
        next.visibility = "hidden";
      // "moved" is a transition; afterwards the window is visible at its new frame.
      const settled = (v?: WindowVisibility) => (v === "moved" ? "visible" : v);
      if (
        before &&
        settled(before.visibility) === settled(next.visibility) &&
        (next.visibility === "closed" || sameRect(before.frame, next.frame))
      )
        continue;
      const change: WindowChange = {
        ...target,
        visibility: next.visibility,
        ...(next.frame ? { frame: next.frame } : {}),
      };
      this.reported.set(key, change);
      try {
        this.options.onChange(change);
      } catch {
        /* Presentation only. */
      }
    }
  }

  private schedule(): void {
    if (this.closed || this.timer) return;
    const interval = this.options.intervalMs ?? 200;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        if (this.closed) return;
        if (!this.typingCueActive && this.now() - this.lastWatch > (this.options.idleMs ?? 5_000))
          return;
        void this.read().finally(() => this.schedule());
      },
      this.typingCueActive ? Math.min(interval, 100) : interval,
    );
    this.timer.unref?.();
  }
}

export interface HoldOptions {
  target: WindowTarget;
  sessionIds: readonly string[];
  /** The host's input gate as last pushed; undefined while unreachable. */
  gate():
    | { userActive: boolean; holdAll?: string; cancelledSessions: string[]; noYield?: true }
    | undefined;
  windows(maxAgeMs: number): Promise<DriverWindow[] | undefined>;
  limitMs: number;
  pollMs?: number;
  notice(notice: { kind: "held" | "released"; pid: number; windowId?: number }): void;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

/** Input aimed at the window the user is working in waits until they pause
 * (the gate's verdict: no keyboard/mouse input for 2 s) or bring another
 * window to the front. Stop and cancel end the wait at once; the gate then
 * refuses as usual. Resolves false only when `limitMs` ran out. */
export async function holdWhileUserInTarget(options: HoldOptions): Promise<boolean> {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const busy = async (maxAgeMs: number) => {
    const gate = options.gate();
    if (!gate?.userActive || gate.holdAll || gate.noYield) return false;
    if (options.sessionIds.some((id) => gate.cancelledSessions.includes(id))) return false;
    const listed = await options.windows(maxAgeMs);
    const front = listed && frontWindow(listed);
    return front && matchesTarget(front, options.target);
  };
  if (!(await busy(150))) return true;
  const where = {
    pid: options.target.pid,
    ...(options.target.windowId ? { windowId: options.target.windowId } : {}),
  };
  options.notice({ kind: "held", ...where });
  const deadline = now() + options.limitMs;
  let released = false;
  while (now() < deadline) {
    await sleep(options.pollMs ?? 100);
    // A missing sample is not evidence the user switched windows.
    if ((await busy(300)) === false) {
      released = true;
      break;
    }
  }
  options.notice({ kind: "released", ...where });
  return released;
}

export interface ActiveHoldOptions {
  /** Set when the call names a window; the notice then marks that window. */
  target?: WindowTarget;
  sessionIds: readonly string[];
  gate():
    | Pick<InputGateState, "userActive" | "holdAll" | "holdForeground" | "cancelledSessions">
    | undefined;
  limitMs: number;
  pollMs?: number;
  notice(notice: { kind: "held" | "released"; pid?: number; windowId?: number }): void;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

/** Foreground input waits while the user is typing or moving the mouse
 * anywhere, rather than being refused at once: the gate's verdict clears after
 * 2 s without input. Stop, cancel, an open chat or a lost gate end the wait
 * at once; the gate then decides as usual. Resolves false only when `limitMs`
 * ran out with the user still active. */
export async function holdWhileUserActive(options: ActiveHoldOptions): Promise<boolean> {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const busy = () => {
    const gate = options.gate();
    if (!gate?.userActive || gate.holdAll || gate.holdForeground) return false;
    return !options.sessionIds.some((id) => gate.cancelledSessions.includes(id));
  };
  if (!busy()) return true;
  const where = options.target
    ? {
        pid: options.target.pid,
        ...(options.target.windowId ? { windowId: options.target.windowId } : {}),
      }
    : {};
  options.notice({ kind: "held", ...where });
  const deadline = now() + options.limitMs;
  let released = false;
  while (now() < deadline) {
    await sleep(options.pollMs ?? 100);
    if (!busy()) {
      released = true;
      break;
    }
  }
  options.notice({ kind: "released", ...where });
  return released;
}

/** One request over a daemon connection of its own, like the native cursor
 * read: it never owns a session, so closing it reaps nothing. The daemon's
 * result; undefined when it gave none in time. */
export function askDriver(
  socketPath: string,
  request: JsonRecord,
  timeoutMs = 250,
): Promise<JsonRecord | "no daemon" | undefined> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    let buffer = "";
    let settled = false;
    const finish = (value?: JsonRecord | "no daemon"): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(), timeoutMs);
    socket.setEncoding("utf8");
    socket.once("error", ({ code }: NodeJS.ErrnoException) =>
      finish(code === "ENOENT" || code === "ECONNREFUSED" ? "no daemon" : undefined),
    );
    socket.once("close", () => finish());
    socket.once("connect", () => {
      socket.write(JSON.stringify(request) + "\n");
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > 1_048_576) return finish();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      try {
        const response = record(JSON.parse(buffer.slice(0, end)));
        finish(response?.ok === true ? record(response.result) : undefined);
      } catch {
        finish();
      }
    });
  });
}

/** One driver call over such a connection. */
export async function callDriverSide(
  socketPath: string,
  sessionId: string | undefined,
  name: string,
  args: JsonRecord,
  timeoutMs?: number,
): Promise<unknown> {
  const result = await askDriver(
    socketPath,
    { method: "call", name, ...(sessionId ? { session_id: sessionId } : {}), args },
    timeoutMs,
  );
  return result === "no daemon" || result?.isError === true ? undefined : result?.structuredContent;
}
