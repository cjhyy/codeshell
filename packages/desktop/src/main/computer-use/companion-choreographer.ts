import { translatedPoint, windowTranslation } from "./companion-layout.js";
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

/** State hygiene only: a finished run returns to idle after this long. How
 * long the finale plays, and when she rests between steps, is the renderer's
 * director's decision (MotionProfile timing), never a timer here. */
export const RUN_END_RESET_MS = 8_000;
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
  event.targetSource === "native-cursor" ||
  event.targetSource === "element" ||
  event.targetSource === "pixel"
    ? event.target
    : undefined;

/** Presentation state machine from execution activity to the character's
 * current gesture. Pure: time, timers and placement belong to the host. */
export class CompanionChoreographer {
  private readonly active = new Map<string, CompanionOperation>();
  private readonly captures = new Set<string>();
  private idleTimer: unknown;
  private placed: { target?: Point; avoidRect?: Rect; windowKey?: string; operationId?: string } =
    {};
  private current: CompanionActivity;
  private closedCue?: string;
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
    const placementWindow =
      this.placed.operationId === this.current.id ? this.placed.windowKey : undefined;
    const visibility =
      this.closedCue === this.current.id
        ? "closed"
        : operation
          ? this.visibilityOf(operation)
          : placementWindow && this.windows.get(placementWindow);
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
      const current =
        operation && operation.pid === notice.pid && operation.windowId === notice.windowId;
      // A window can move while another operation or the human owns the stage.
      // Keep every matching operation current so a resumed gesture uses the
      // new field location. Only the visible operation moves the character.
      for (const [id, active] of this.active) {
        if (active.pid !== notice.pid || active.windowId !== notice.windowId) continue;
        if (hidden) {
          if (!was && active.action === "drag")
            this.active.set(id, { ...active, target: undefined, avoidRect: undefined });
          continue;
        }
        if (!notice.frame) continue;
        const delta = windowTranslation(active.window, notice.frame);
        if (active.window && delta && !delta.x && !delta.y && !was) continue;
        const moved = {
          ...active,
          window: notice.frame,
          target: translatedPoint(active.target, delta),
          avoidRect: translatedPoint(active.avoidRect, delta),
        };
        this.active.set(id, moved);
        if (id !== this.current.id || this.host.suppressed()) continue;
        this.place(
          moved.target,
          moved.targetSource === "element"
            ? moved.avoidRect
            : translatedPoint(this.placed.avoidRect, delta),
          {
            window: moved.window,
            element: moved.element,
            elementFrame: moved.avoidRect,
            appId: moved.appId,
          },
          moved,
        );
      }
      // The window she is working in went out of sight: stay where she is
      // instead of standing on the window now in front of it.
      // A close can arrive after the input's end, while its last target is
      // still placed. Clear by window so a later operation keeps its target.
      const ownsPlacement = this.placed.windowKey === key;
      const currentPlacement = ownsPlacement && this.placed.operationId === this.current.id;
      if (hidden === "closed" && (current || currentPlacement)) this.closedCue = this.current.id;
      if (
        (hidden === "closed" && ownsPlacement) ||
        (hidden && !was && (currentPlacement || (current && !this.host.suppressed())))
      ) {
        this.place(undefined);
        // Keep the owner so an ended gesture stays hidden until its window
        // returns, without restoring its old target afterward.
        if (hidden === "hidden") {
          this.placed = { windowKey: key, operationId: this.current.id };
          this.expireCoveredPlacement();
        }
      } else if (notice.visibility === "moved" && currentPlacement && !operation) {
        // A finished edit can still be settling on screen. Its old control
        // is no longer there and there is no active input to follow.
        this.place(undefined);
      } else if (!hidden && was === "hidden" && currentPlacement && !operation) {
        this.clearIdle();
        this.placed = {};
      }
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
    this.closedCue = undefined;
    this.current = { id, action: "idle", phase: "end", startedAt: this.host.now() };
    this.placed = {};
  }

  async receive(event: CompanionOperation): Promise<void> {
    if (this.disposed) return;
    if (event.phase === "update") return this.update(event);
    if (event.phase === "start") {
      const hidden = this.visibilityOf(event);
      // Keep a field's window-relative location while it is covered. Pointer
      // readings taken from the foreground are meaningful only while visible.
      const target =
        hidden && (event.action === "drag" || event.targetSource === "native-cursor")
          ? undefined
          : trustedTarget(event);
      this.active.set(event.id, { ...event, target });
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
      // An untargeted key can change the active tab or dialog. Keep the
      // character nearby, but wait for its own cursor before placing a target.
      if (event.action !== "key" || (target && event.targetSource === "element")) {
        this.place(
          hidden ? undefined : target,
          !hidden && event.targetSource === "element" ? event.avoidRect : undefined,
          {
            window: event.window,
            element: event.element,
            elementFrame: event.avoidRect,
            appId: event.appId,
          },
          event,
        );
      } else if (this.placed.target) {
        this.place(undefined);
      }
      this.current = {
        id: event.id,
        action: event.action,
        ...(event.clickVariant ? { clickVariant: event.clickVariant } : {}),
        ...(event.valueWrite ? { valueWrite: true as const } : {}),
        ...(event.scrollDirection ? { scrollDirection: event.scrollDirection } : {}),
        phase: "start",
        startedAt: this.host.now(),
      };
    } else {
      this.active.delete(event.id);
      this.captures.delete(event.id);
      // A failed tool call is not a failed task; the run outcome decides that.
      if (this.current.id === event.id) this.endThenNext(event.failed);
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
    this.idleTimer = this.host.setTimer(() => {
      if (this.current.id !== id || this.disposed) return;
      this.current = { id: "idle", action: "idle", phase: "end", startedAt: this.host.now() };
      this.host.publish();
    }, RUN_END_RESET_MS);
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
    if (this.visibilityOf(previous)) return;
    let nextTarget = event.target;
    if (event.targetSource === "pixel") {
      // A hidden or resized pickup loses its geometry. Do not revive it with
      // the old drop point. A translated window preserves the same gesture.
      if (previous.action !== "drag" || !previous.target || !previous.window || !event.window)
        return;
      const target = translatedPoint(
        event.target,
        windowTranslation(event.window, previous.window),
      );
      if (!target) return;
      nextTarget = target;
    }
    this.active.set(event.id, { ...previous, target: nextTarget, avoidRect: event.avoidRect });
    if (this.host.suppressed() || this.current.id !== event.id) return;
    if (previous.action === "drag")
      this.current = { ...this.current, dragDurationMs: event.dragDurationMs };
    // Native cursor samples and a dispatched drag's destination refine the target; they
    // must not replay its gesture or release a capture held by another call.
    const { target, avoidRect } = this.placed;
    const retainedInput =
      event.action === "key" &&
      target &&
      avoidRect &&
      target.x === nextTarget.x &&
      target.y === nextTarget.y
        ? avoidRect
        : undefined;
    this.place(
      nextTarget,
      event.avoidRect ?? retainedInput,
      {
        window: previous.window,
        element: previous.element,
        elementFrame: previous.avoidRect,
        appId: previous.appId,
      },
      previous,
    );
    this.host.publish();
  }

  /** The operation ended: the next one still running takes over at once;
   * otherwise the ended one stays current (the renderer shows it settle). */
  private endThenNext(failed?: boolean): void {
    this.clearIdle();
    const next = [...this.active.values()]
      .reverse()
      .find((candidate) => !candidate.capture && candidate.action !== "observe");
    if (!next) {
      if (failed && this.placed.operationId === this.current.id) {
        // Keep the owner so a late window-close notice can still match this action.
        const { windowKey, operationId } = this.placed;
        this.place(undefined);
        this.placed = { windowKey, operationId };
      }
      this.current = {
        ...this.current,
        phase: "end",
        ...(failed ? { failed: true } : {}),
      };
      this.expireCoveredPlacement();
      return;
    }
    this.current = {
      id: next.id,
      action: next.action,
      ...(next.clickVariant ? { clickVariant: next.clickVariant } : {}),
      ...(next.valueWrite ? { valueWrite: true as const } : {}),
      ...(next.scrollDirection ? { scrollDirection: next.scrollDirection } : {}),
      phase: "start",
      startedAt: this.host.now(),
    };
    if (!this.host.suppressed()) {
      const hidden = this.visibilityOf(next);
      this.place(
        hidden ? undefined : next.target,
        hidden ? undefined : next.avoidRect,
        {
          window: next.window,
          element: next.element,
          elementFrame: next.avoidRect,
          appId: next.appId,
        },
        next,
      );
    }
  }

  private visibilityOf(operation: CompanionOperation): CompanionOperation["visibility"] {
    const key = `${operation.pid}:${operation.windowId}`;
    return this.windows.has(key) ? this.windows.get(key) : operation.visibility;
  }

  private expireCoveredPlacement(): void {
    const placement = this.placed;
    if (
      this.current.phase !== "end" ||
      placement.operationId !== this.current.id ||
      !placement.windowKey ||
      this.windows.get(placement.windowKey) !== "hidden"
    )
      return;
    // Once the input ends the native watcher can go idle before a window returns.
    this.clearIdle();
    this.idleTimer = this.host.setTimer(() => {
      this.idleTimer = undefined;
      if (this.placed !== placement) return;
      this.placed = {};
      this.host.publish();
    }, RUN_END_RESET_MS);
  }

  private place(
    point: Point | undefined,
    reserved?: Rect,
    scene?: CompanionPlacementScene,
    owner?: Pick<CompanionOperation, "id" | "pid" | "windowId">,
  ): void {
    const windowKey =
      point && owner?.pid && owner.windowId ? `${owner.pid}:${owner.windowId}` : undefined;
    this.placed = { target: point, avoidRect: reserved, windowKey, operationId: owner?.id };
    this.host.place(point, reserved, scene);
  }

  private clearIdle(): void {
    if (this.idleTimer !== undefined) this.host.clearTimer(this.idleTimer);
    this.idleTimer = undefined;
  }
}
