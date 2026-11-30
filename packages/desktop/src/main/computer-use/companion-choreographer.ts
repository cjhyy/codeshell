import type { MimiCompanionState, MimiCompanionWork } from "../../shared/mimi-companion.js";
import type { RunOutcome } from "./computer-activity-bus.js";
import type { CompanionNotice, CompanionOperation } from "./cua-activity-server.js";

type Point = { x: number; y: number };
type Rect = { x: number; y: number; width: number; height: number };
/** What the stage knows about where an action happens. Content-free. */
export interface CompanionPlacementScene {
  window?: Rect;
  element?: CompanionOperation["element"];
  /** Frame of the control under the action, whether or not it receives text. */
  elementFrame?: Rect;
  appId?: string;
}
export type CompanionActivity = MimiCompanionState["activity"];

/** A finished gesture stays legible this long before the next one or idle. */
export const GESTURE_DWELL_MS = 700;
/** Kept above the renderer's COMPLETE_CUE_MS / ERROR_CUE_MS so the cue finishes first. */
export const COMPLETE_DWELL_MS = 1_800;
export const ERROR_DWELL_MS = 2_000;
/** A refusal stays on the character this long. */
export const REFUSAL_SHOW_MS = 2_500;

export interface ChoreographerHost {
  now(): number;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** The human is touching the character or chatting: show nothing new. */
  suppressed(): boolean;
  /** Move the character to act at `point`, keeping clear of `reserved`. */
  place(point: Point | undefined, reserved?: Rect, scene?: CompanionPlacementScene): void;
  /** A gesture is about to be shown (cancel previews, make sure a window exists). */
  beginGesture(): void;
  /** Publish the hidden state and resolve once the character is out of the
   * next screen capture. Called after `capturing` became true. */
  hideForCapture(): Promise<void>;
  publish(): void;
}

// Cached AX/screenshot geometry may already be stale when pointer input
// starts, so follow the native cursor. A pointerless value write has no such
// cursor; its element frame is the only position that describes it.
// A target in a window known to be covered or closed is not drawn on: it
// would land on whatever the user has in front.
const trustedTarget = (event: CompanionOperation) =>
  (event.targetSource === "native-cursor" ||
    event.targetSource === "element" ||
    event.targetSource === "pixel") &&
  !event.visibility
    ? event.target
    : undefined;

/** Presentation state machine from execution activity to the character's
 * current gesture. Pure: time, timers and placement belong to the host. */
export class CompanionChoreographer {
  private readonly active = new Map<string, CompanionOperation>();
  private readonly captures = new Set<string>();
  private idleTimer: unknown;
  private placed: { target?: Point; avoidRect?: Rect } = {};
  private current: CompanionActivity;
  private disposed = false;
  private held = new Set<string>();
  private refused?: { reason: NonNullable<MimiCompanionWork["refused"]>; timer: unknown };
  private steps = 0;
  /** Latest tracker verdict per window, `${pid}:${windowId}`. */
  private readonly windows = new Map<string, "hidden" | "closed" | undefined>();

  constructor(private readonly host: ChoreographerHost) {
    this.current = { id: "idle", action: "idle", phase: "end", startedAt: host.now() };
  }

  get activity(): CompanionActivity {
    return this.current;
  }

  /** A screen capture is in progress; the character must stay hidden. */
  get capturing(): boolean {
    return this.captures.size > 0;
  }

  /** What the character should show about the work's situation. */
  get work(): MimiCompanionWork | undefined {
    const operation = this.active.get(this.current.id);
    const key =
      operation?.pid && operation.windowId ? `${operation.pid}:${operation.windowId}` : "";
    const visibility = key ? this.windows.get(key) : undefined;
    const work: MimiCompanionWork = {
      ...(this.held.size ? { held: true } : {}),
      ...(this.refused ? { refused: this.refused.reason } : {}),
      ...(visibility ? { visibility } : {}),
      ...(this.steps ? { steps: this.steps } : {}),
    };
    return Object.keys(work).length ? work : undefined;
  }

  /** Gate and window facts from the execution side. */
  notice(notice: CompanionNotice): void {
    if (this.disposed) return;
    const key = notice.pid && notice.windowId ? `${notice.pid}:${notice.windowId}` : "";
    if (notice.kind === "held") this.held.add(key || "any");
    else if (notice.kind === "released") this.held.delete(key || "any");
    else if (notice.kind === "refused" && notice.reason) {
      if (this.refused) this.host.clearTimer(this.refused.timer);
      const timer = this.host.setTimer(() => {
        if (this.refused?.timer !== timer) return;
        this.refused = undefined;
        this.host.publish();
      }, REFUSAL_SHOW_MS);
      this.refused = { reason: notice.reason, timer };
    } else if (notice.kind === "window" && key) {
      const hidden =
        notice.visibility === "hidden" || notice.visibility === "closed"
          ? notice.visibility
          : undefined;
      const was = this.windows.get(key);
      this.windows.delete(key);
      this.windows.set(key, hidden);
      while (this.windows.size > 32) this.windows.delete(this.windows.keys().next().value!);
      const operation = this.active.get(this.current.id);
      const current = operation && `${operation.pid}:${operation.windowId}` === key;
      // The window moved (or its frame is first known): everything anchored to
      // it moves with it, so the character and highlights stay on the work.
      if (current && !hidden && notice.frame && !this.host.suppressed()) {
        const from = operation.window;
        const dx = from ? notice.frame.x - from.x : 0;
        const dy = from ? notice.frame.y - from.y : 0;
        const shift = <T extends { x: number; y: number }>(value?: T) =>
          value && { ...value, x: value.x + dx, y: value.y + dy };
        const moved = {
          ...operation,
          window: { ...notice.frame },
          target: shift(operation.target),
          avoidRect: shift(operation.avoidRect),
        };
        this.active.set(operation.id, moved);
        if (dx || dy || !from || was)
          this.place(
            moved.target,
            moved.targetSource === "element" ? moved.avoidRect : this.placed.avoidRect,
            {
              window: moved.window,
              element: moved.element,
              elementFrame: moved.avoidRect,
              appId: moved.appId,
            },
          );
      }
      // The window she is working in went out of sight: stay where she is
      // instead of standing on the window now in front of it.
      if (hidden && !was && current && !this.host.suppressed()) this.place(undefined);
    } else return;
    this.host.publish();
  }

  /** Show an activity that did not come from execution (previews). */
  show(activity: CompanionActivity): void {
    this.current = activity;
  }

  /** The human took over: drop the current gesture and its target. */
  interrupt(id = "human"): void {
    this.clearIdle();
    this.current = { id, action: "idle", phase: "end", startedAt: this.host.now() };
    this.placed = {};
  }

  async receive(event: CompanionOperation): Promise<void> {
    if (this.disposed) return;
    if (event.phase === "update") return this.update(event);
    if (event.phase === "start") {
      const known =
        event.pid && event.windowId
          ? this.windows.get(`${event.pid}:${event.windowId}`)
          : undefined;
      if (known && !event.visibility) event = { ...event, visibility: known };
      this.active.set(event.id, { ...event, target: trustedTarget(event) });
      if (event.capture) {
        this.captures.add(event.id);
        await this.host.hideForCapture();
        return;
      }
      // Read-only metadata probes must not erase the input target or cut off
      // the gesture that the input is still completing.
      if (event.action === "observe") return;
      this.steps++;
      if (this.host.suppressed()) return;
      this.host.beginGesture();
      this.clearIdle();
      // Pointer input waits for this operation's native cursor update.
      if (event.action !== "key")
        this.place(
          trustedTarget(event),
          event.targetSource === "element" ? event.avoidRect : undefined,
          {
            window: event.window,
            element: event.element,
            elementFrame: event.avoidRect,
            appId: event.appId,
          },
        );
      this.current = {
        id: event.id,
        action: event.action,
        phase: "start",
        startedAt: this.host.now(),
      };
    } else {
      this.active.delete(event.id);
      this.captures.delete(event.id);
      // A failed tool call is not a failed task; the run outcome decides that.
      if (this.current.id === event.id) this.dwellThenNext(event.id);
    }
    this.host.publish();
  }

  run(run: { sessionId: string; outcome: RunOutcome }): void {
    if (this.disposed) return;
    if (this.active.size === 0) {
      this.steps = 0;
      this.held.clear();
    }
    if (this.host.suppressed() || run.outcome === "cancelled" || this.active.size > 0) return;
    this.clearIdle();
    const id = `run:${run.sessionId}:${this.host.now()}`;
    this.current = {
      id,
      action: run.outcome === "completed" ? "complete" : "error",
      phase: "end",
      startedAt: this.host.now(),
    };
    this.host.publish();
    this.idleTimer = this.host.setTimer(
      () => {
        if (this.current.id !== id || this.disposed) return;
        this.current = { id: "idle", action: "idle", phase: "end", startedAt: this.host.now() };
        this.host.publish();
      },
      run.outcome === "completed" ? COMPLETE_DWELL_MS : ERROR_DWELL_MS,
    );
  }

  dispose(): void {
    this.disposed = true;
    this.clearIdle();
    if (this.refused) this.host.clearTimer(this.refused.timer);
    this.refused = undefined;
  }

  private update(event: CompanionOperation): void {
    const previous = this.active.get(event.id);
    if (!previous || previous.capture || !event.target) return;
    const key = previous.pid && previous.windowId ? `${previous.pid}:${previous.windowId}` : "";
    if (key && this.windows.get(key)) return;
    this.active.set(event.id, { ...previous, target: event.target, avoidRect: event.avoidRect });
    if (this.host.suppressed() || this.current.id !== event.id) return;
    // Native cursor snapshots refine the existing operation's target; they
    // must not replay its gesture or release a capture held by another call.
    const { target, avoidRect } = this.placed;
    const retainedInput =
      event.action === "key" &&
      target &&
      avoidRect &&
      target.x === event.target.x &&
      target.y === event.target.y
        ? avoidRect
        : undefined;
    this.place(event.target, event.avoidRect ?? retainedInput, {
      window: previous.window,
      element: previous.element,
      elementFrame: previous.avoidRect,
      appId: previous.appId,
    });
    this.host.publish();
  }

  private dwellThenNext(id: string): void {
    this.clearIdle();
    this.current = { ...this.current, phase: "end" };
    this.idleTimer = this.host.setTimer(() => {
      if (this.current.id !== id || this.disposed) return;
      const next = [...this.active.values()]
        .reverse()
        .find((candidate) => !candidate.capture && candidate.action !== "observe");
      this.current = next
        ? { id: next.id, action: next.action, phase: "start", startedAt: this.host.now() }
        : { id: "idle", action: "idle", phase: "end", startedAt: this.host.now() };
      if (next && !this.host.suppressed())
        this.place(next.target, next.avoidRect, {
          window: next.window,
          element: next.element,
          elementFrame: next.avoidRect,
          appId: next.appId,
        });
      this.host.publish();
    }, GESTURE_DWELL_MS);
  }

  private place(point: Point | undefined, reserved?: Rect, scene?: CompanionPlacementScene): void {
    this.placed = { target: point, avoidRect: reserved };
    this.host.place(point, reserved, scene);
  }

  private clearIdle(): void {
    if (this.idleTimer !== undefined) this.host.clearTimer(this.idleTimer);
    this.idleTimer = undefined;
  }
}
