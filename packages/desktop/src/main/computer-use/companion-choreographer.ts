import { translatedPoint, translatedSteps, windowTranslation } from "./companion-layout.js";
import type {
  MimiCompanionState,
  MimiCompanionWork,
  MimiPerformance,
} from "../../shared/mimi-companion.js";
import type { RunOutcome } from "./computer-activity-bus.js";
import type { CompanionNotice, CompanionOperation } from "./cua-activity-server.js";
import {
  CATCH_UP_STEP_MS,
  catchUpTimeline,
  stepMoments,
  stepTimeline,
  type StepMoment,
} from "./step-timeline.js";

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

/** One act of a show the user asked for. */
export const SHOW_ACT_MS = 3_200;
/** With her work out of sight she runs about this often, and this far. */
const ROAM_EVERY_MS = 2_600;
const ROAM_BY = [150, -230, 190, -120] as const;
/** Running as an act of its own. */
const RUN_BY = 420;

export interface ChoreographerHost {
  now(): number;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** The human is touching the character or chatting: show nothing new. */
  suppressed(): boolean;
  /** Move the character to act at `point`, keeping clear of `reserved`. */
  place(point: Point | undefined, reserved?: Rect, scene?: CompanionPlacementScene): void;
  /** Go to work near `point`, which is not a control: nothing there is marked. */
  stand(point: Point): void;
  /** Go this far to the right (or left), turning round at the edge of the display. */
  roam(distance: number): void;
  /** A gesture is about to be shown (cancel previews, make sure a window exists). */
  beginGesture(): void;
  /** Publish the hidden state and resolve once the character is out of the
   * next screen capture. Called after `capturing` became true. */
  hideForCapture(): Promise<void>;
  publish(): void;
}

/** A batch on its way across the stage. */
interface BatchShow {
  /** What is still to come, in order. */
  moments: StepMoment[];
  /** The step she is at; none while the batch begins by waiting. */
  at?: StepMoment["beat"];
  /** When the driver got the batch, moved on by every pause. */
  since?: number;
  /** The input is held for the user, and she waits with it. */
  heldAt?: number;
  /** She was past the step that failed and turned back to it. */
  again?: boolean;
}

/** One gesture and where it lands: an operation, or one step of a batch. */
type Cue = Pick<
  CompanionOperation,
  | "action"
  | "clickVariant"
  | "scrollDirection"
  | "element"
  | "target"
  | "targetSource"
  | "avoidRect"
>;

const windowKeyOf = (owner: { pid?: number; windowId?: number } | undefined) =>
  owner?.pid && owner.windowId ? `${owner.pid}:${owner.windowId}` : undefined;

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
  /** The operation the current gesture belongs to; a step has its own id. */
  private owner = "idle";
  private readonly shows = new Map<string, BatchShow>();
  /** The operation whose steps are performed, also while the human has her. */
  private front?: string;
  /** Answered by the driver with steps left to show, and how it ended. */
  private trailing?: { operation: CompanionOperation; failed: boolean };
  /** The run ended while she was still catching up with it. */
  private finale?: { sessionId: string; outcome: RunOutcome };
  private stepTimer: unknown;
  private lastGlance?: string;
  /** The window she was last sent to, until the run is over. */
  private workplace?: string;
  private shown = 0;
  private program?: { id: string; acts: MimiPerformance[]; next: number; timer?: unknown };
  private roamed = { at: -Infinity, times: 0 };
  private closedCue?: string;
  private disposed = false;
  private held = new Set<string>();
  private refused?: { reason: NonNullable<MimiCompanionWork["refused"]>; timer: unknown };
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

  /** Where the batch goes next, while its window is in sight. */
  get upcoming(): Point | undefined {
    const operation = this.front === undefined ? undefined : this.operation(this.front);
    if (!operation || this.owner !== operation.id || this.visibilityOf(operation)) return;
    const next = this.shows.get(operation.id)?.moments.find(({ kind }) => kind === "step");
    return next && operation.steps?.[next.beat.position]?.target;
  }

  /** The latest read of a window or the screen. It never takes the stage. */
  get glance(): string | undefined {
    return this.lastGlance;
  }

  /** What the character should show about the work's situation. */
  get work(): MimiCompanionWork | undefined {
    const operation = this.operation(this.owner);
    const placementWindow =
      this.placed.operationId === this.owner ? this.placed.windowKey : undefined;
    const visibility =
      this.closedCue === this.owner
        ? "closed"
        : operation
          ? this.visibilityOf(operation)
          : placementWindow && this.windows.get(placementWindow);
    const work: MimiCompanionWork = {
      ...(this.held.size ? { held: true } : {}),
      ...(this.refused ? { refused: this.refused.reason } : {}),
      ...(visibility ? { visibility } : {}),
    };
    return Object.keys(work).length ? work : undefined;
  }

  /** Gate and window facts from the execution side. */
  notice(notice: CompanionNotice): void {
    if (this.disposed) return;
    if (notice.kind === "show") {
      if (notice.acts && !this.host.suppressed() && !this.active.size) this.play(notice.acts);
      return;
    }
    const key = notice.pid && notice.windowId ? `${notice.pid}:${notice.windowId}` : "";
    if (notice.kind === "held") {
      this.held.add(key || "any");
      this.holdShows(key, true);
    } else if (notice.kind === "released") {
      this.held.delete(key || "any");
      this.holdShows(key, false);
    } else if (notice.kind === "refused" && notice.reason) {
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
      const operation = this.operation(this.owner);
      const current = windowKeyOf(operation) === key;
      // A window can move while another operation or the human owns the stage.
      // Keep every matching operation current so a resumed gesture uses the
      // new field location. Only the visible operation moves the character.
      const known = [...this.active.values()];
      if (this.trailing) known.push(this.trailing.operation);
      for (const active of known) {
        if (windowKeyOf(active) !== key) continue;
        if (hidden) {
          if (!was && active.action === "drag")
            this.keep({ ...active, target: undefined, avoidRect: undefined });
          continue;
        }
        if (!notice.frame) continue;
        const delta = windowTranslation(active.window, notice.frame);
        if (active.window && delta && !delta.x && !delta.y && !was) continue;
        const moved: CompanionOperation = {
          ...active,
          window: notice.frame,
          target: translatedPoint(active.target, delta),
          avoidRect: translatedPoint(active.avoidRect, delta),
          ...(active.steps ? { steps: translatedSteps(active.steps, delta) } : {}),
        };
        this.keep(moved);
        if (moved.id !== this.owner || this.host.suppressed()) continue;
        const cue = this.cueOf(moved);
        this.placeCue(
          moved,
          cue,
          cue.targetSource === "element"
            ? cue.avoidRect
            : translatedPoint(this.placed.avoidRect, delta),
        );
      }
      // The window she is working in went out of sight: stay where she is
      // instead of standing on the window now in front of it.
      // A close can arrive after the input's end, while its last target is
      // still placed. Clear by window so a later operation keeps its target.
      const ownsPlacement = this.placed.windowKey === key;
      const currentPlacement = ownsPlacement && this.placed.operationId === this.owner;
      if (hidden === "closed" && (current || currentPlacement)) this.closedCue = this.owner;
      if (
        (hidden === "closed" && ownsPlacement) ||
        (hidden && !was && (currentPlacement || (current && !this.host.suppressed())))
      ) {
        this.place(undefined);
        // Keep the owner so an ended gesture stays hidden until its window
        // returns, without restoring its old target afterward.
        if (hidden === "hidden") {
          this.placed = { windowKey: key, operationId: this.owner };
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
    this.owner = activity.id;
  }

  /** The acts one after another, where she is. Work and the human come first. */
  private play(acts: readonly MimiPerformance[]): void {
    this.endShow();
    this.dropTrailing();
    this.host.beginGesture();
    this.clearIdle();
    this.program = { id: `show:${++this.shown}`, acts: [...acts], next: 0 };
    this.nextAct();
  }

  private nextAct(): void {
    const show = this.program;
    if (!show) return;
    const act = show.acts[show.next];
    if (!act) {
      this.program = undefined;
      return this.rest();
    }
    if (this.placed.target) this.place(undefined);
    if (act === "run") this.host.roam(show.next % 2 ? -RUN_BY : RUN_BY);
    const startedAt = this.host.now();
    this.show({ id: `${show.id}:${show.next}`, action: "working", act, phase: "start", startedAt });
    show.next++;
    show.timer = this.host.setTimer(() => this.nextAct(), SHOW_ACT_MS);
    this.host.publish();
  }

  private endShow(): void {
    if (this.program?.timer !== undefined) this.host.clearTimer(this.program.timer);
    this.program = undefined;
  }

  /** The human took over: drop the current gesture and its target. */
  interrupt(id = "human"): void {
    this.endShow();
    this.clearIdle();
    this.dropTrailing();
    this.closedCue = undefined;
    this.show({ id, action: "idle", phase: "end", startedAt: this.host.now() });
    this.placed = {};
    this.workplace = undefined;
  }

  /** The driver has the operation now; a batch runs its course from here. */
  dispatched(id: string): void {
    const show = this.shows.get(id);
    if (this.disposed || !show || show.since !== undefined) return;
    show.since = this.host.now();
    if (this.front === id) this.advance();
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
      const operation = { ...event, target };
      this.active.set(event.id, operation);
      if (event.capture || event.action === "observe") this.lastGlance = event.id;
      if (event.capture) {
        this.captures.add(event.id);
        await this.host.hideForCapture();
        return;
      }
      // Read-only metadata probes must not erase the input target or cut off
      // the gesture that the input is still completing.
      if (event.action === "observe") return this.host.publish();
      this.endShow();
      this.dropTrailing();
      this.front = event.id;
      if (event.steps?.length) {
        const [first, ...rest] = stepMoments(stepTimeline(event.steps, event.stepDelayMs));
        // The operation is its own first step, unless the batch waits first.
        const waits = !!event.steps[0]!.waitMs;
        this.shows.set(
          event.id,
          waits ? { moments: [first!, ...rest] } : { moments: rest, at: first!.beat },
        );
      }
      if (this.host.suppressed()) return;
      this.perform(operation);
    } else {
      const operation = this.active.get(event.id);
      this.active.delete(event.id);
      this.captures.delete(event.id);
      if (operation && this.catchUp(operation, event)) return;
      this.shows.delete(event.id);
      // A failed tool call is not a failed task; the run outcome decides that.
      if (this.owner === event.id) this.endThenNext(event.failed);
    }
    this.host.publish();
  }

  run(run: { sessionId: string; outcome: RunOutcome }): void {
    if (this.disposed) return;
    if (this.active.size === 0) this.held.clear();
    if (this.host.suppressed() || this.active.size > 0) return;
    // The run that asked for the show ends long before it.
    if (this.program && run.outcome !== "cancelled") return;
    if (run.outcome === "cancelled") {
      this.endShow();
      // Nothing was achieved and nothing goes on: no finale, no waiting about.
      this.dropTrailing();
      if (this.current.action !== "idle") this.rest();
      return;
    }
    if (this.trailing) {
      this.finale = run;
      return;
    }
    this.clearIdle();
    const id = `run:${run.sessionId}:${this.host.now()}`;
    this.show({
      id,
      action: run.outcome === "completed" ? "complete" : "error",
      phase: "end",
      startedAt: this.host.now(),
    });
    this.host.publish();
    this.idleTimer = this.host.setTimer(() => {
      if (this.owner === id && !this.disposed) this.rest();
    }, RUN_END_RESET_MS);
  }

  dispose(): void {
    this.disposed = true;
    this.endShow();
    this.clearIdle();
    this.dropTrailing();
    this.clearStep();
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
    if (this.host.suppressed() || this.owner !== event.id) return;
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

  /** Show the operation, or the step of it that is due, as the current gesture. */
  private perform(operation: CompanionOperation, again = false): void {
    this.host.beginGesture();
    this.clearIdle();
    const cue = this.cueOf(operation);
    const beat = this.shows.get(operation.id)?.at;
    const first = !beat || (!again && !beat.position && !operation.steps![0]!.waitMs);
    if (!this.host.suppressed()) {
      const hidden = this.visibilityOf(operation);
      const target = hidden ? undefined : cue.target;
      // An untargeted key can change the active tab or dialog. Keep the
      // character nearby, but wait for its own cursor before placing a target.
      const spot = target ? undefined : this.unvisited(operation, cue);
      if (spot) {
        this.placed = {};
        this.workplace = windowKeyOf(operation);
        this.host.stand(spot);
      } else if (target || cue.action !== "key")
        this.placeCue(
          operation,
          { ...cue, target },
          target && cue.targetSource === "element" ? cue.avoidRect : undefined,
        );
      else if (this.placed.target) this.place(undefined);
      if (hidden === "hidden") this.runAbout();
    }
    this.owner = operation.id;
    this.current = {
      id: first ? operation.id : `${operation.id}#${beat.position}${again ? "!" : ""}`,
      // Back at a step that failed she points at it instead of doing it again.
      ...(again
        ? { action: "working" as const }
        : {
            action: cue.action,
            ...(cue.clickVariant ? { clickVariant: cue.clickVariant } : {}),
            ...(cue.scrollDirection ? { scrollDirection: cue.scrollDirection } : {}),
          }),
      ...(beat
        ? {
            tempo: {
              ...(beat.arriveMs !== undefined ? { arriveMs: beat.arriveMs } : {}),
              contactMs: beat.contactMs,
              ...(beat.performMs !== undefined ? { performMs: beat.performMs } : {}),
            },
          }
        : {}),
      phase: "start",
      startedAt: this.host.now(),
    };
  }

  /** Bring the batch in front to the present: of several steps that came due
   * while something else had the stage, only the latest is shown. */
  private advance(): void {
    this.clearStep();
    const operation = this.front === undefined ? undefined : this.operation(this.front);
    const show = operation && this.shows.get(operation.id);
    if (!operation || !show || show.since === undefined || show.heldAt !== undefined) return;
    const now = this.host.now() - show.since;
    const due = show.moments.filter(({ at }) => at <= now);
    show.moments = show.moments.slice(due.length);
    const last = due.map(({ kind }) => kind).lastIndexOf("step");
    if (last >= 0) show.at = due[last]!.beat;
    if (!this.host.suppressed()) {
      if (last >= 0) this.perform(operation, show.again);
      for (const moment of due.slice(last + 1)) this.afterStep(operation, moment);
      if (due.length) this.host.publish();
    }
    const next = show.moments[0];
    if (next) this.stepTimer = this.host.setTimer(() => this.advance(), next.at - now);
    else if (this.trailing) this.conclude();
  }

  private afterStep(operation: CompanionOperation, { kind, beat }: StepMoment): void {
    if (this.owner !== operation.id) return;
    if (kind === "settle") this.current = { ...this.current, phase: "end" };
    const step = operation.steps?.[beat.position];
    if (kind !== "drop" || !step?.drop || !this.placed.target) return;
    if (this.shows.get(operation.id)?.again) return;
    const lands = { target: step.drop, avoidRect: undefined };
    const steps = operation.steps!.map((other) => (other === step ? { ...step, ...lands } : other));
    const first = this.cueOf(operation) === operation;
    const dropped = { ...operation, steps, ...(first ? lands : {}) };
    this.keep(dropped);
    this.current = { ...this.current, dragDurationMs: beat.dropMs };
    this.placeCue(dropped, { ...this.cueOf(dropped), ...lands });
  }

  /** The driver is done with a batch she is not: show the steps that ran, at
   * a brisk pace, up to the one that failed. False: there is nothing to add. */
  private catchUp(operation: CompanionOperation, end: CompanionOperation): boolean {
    const show = this.shows.get(operation.id);
    const steps = operation.steps;
    if (!show || !steps || this.front !== operation.id || this.host.suppressed()) return false;
    const at = show.at?.position ?? -1;
    const last = !end.failed
      ? steps.length - 1
      : end.failedStep === undefined
        ? at
        : steps.filter(({ index }) => index <= end.failedStep!).length - 1;
    if (last === at || last < 0) return false;
    // She was ahead of a step that failed: what she shows now never happened.
    show.again = last < at;
    if (show.again && !steps[last]!.target) return false;
    const positions = show.again
      ? [last]
      : Array.from({ length: last - at }, (_, index) => at + 1 + index);
    // The gesture in progress still gets its share.
    const share = CATCH_UP_STEP_MS - (this.host.now() - this.current.startedAt);
    const pause = show.again ? 0 : Math.max(0, share);
    show.since = this.host.now() + pause;
    show.heldAt = undefined;
    show.moments = stepMoments(catchUpTimeline(steps, positions), true);
    this.trailing = { operation, failed: !!end.failed };
    this.advance();
    return true;
  }

  /** Caught up: the batch ends for her as it ended for the driver. */
  private conclude(): void {
    const { operation, failed } = this.trailing!;
    const finale = this.finale;
    this.dropTrailing();
    if (this.owner === operation.id) this.endThenNext(failed);
    this.host.publish();
    if (finale) this.run(finale);
  }

  private dropTrailing(): void {
    if (this.trailing) {
      this.shows.delete(this.trailing.operation.id);
      this.clearStep();
    }
    this.trailing = undefined;
    this.finale = undefined;
  }

  /** The operation ended: the next one still running takes over at once;
   * otherwise the ended one stays current (the renderer shows it settle). */
  private endThenNext(failed?: boolean): void {
    this.clearIdle();
    this.clearStep();
    const next = [...this.active.values()]
      .reverse()
      .find((candidate) => !candidate.capture && candidate.action !== "observe");
    this.front = next?.id;
    if (!next) {
      if (failed && this.placed.operationId === this.owner) {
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
    this.perform(next);
    this.advance();
  }

  private rest(): void {
    this.workplace = undefined;
    this.show({ id: "idle", action: "idle", phase: "end", startedAt: this.host.now() });
    this.host.publish();
  }

  /** An operation the driver is working on, or one she still has to finish. */
  private operation(id: string): CompanionOperation | undefined {
    const trailing = this.trailing?.operation;
    return this.active.get(id) ?? (trailing?.id === id ? trailing : undefined);
  }

  private keep(operation: CompanionOperation): void {
    if (this.trailing?.operation.id === operation.id) this.trailing.operation = operation;
    else this.active.set(operation.id, operation);
  }

  /** The step the batch is at. The operation itself stands for its first one:
   * what the driver reports about it later is kept there. */
  private cueOf(operation: CompanionOperation): Cue & { elsewhere?: true } {
    const beat = this.shows.get(operation.id)?.at;
    const step = beat && operation.steps?.[beat.position];
    return !step || (!beat.position && !step.waitMs) ? operation : step;
  }

  /** Input to `key` (or to any window) waits for the user; so does its show. */
  private holdShows(key: string, held: boolean): void {
    const now = this.host.now();
    for (const [id, show] of this.shows) {
      if (key && windowKeyOf(this.operation(id)) !== key) continue;
      if (held) show.heldAt ??= now;
      else if (show.heldAt !== undefined) {
        if (show.since !== undefined) show.since += now - show.heldAt;
        show.heldAt = undefined;
      }
    }
    this.advance();
  }

  private visibilityOf(operation: CompanionOperation): CompanionOperation["visibility"] {
    const key = `${operation.pid}:${operation.windowId}`;
    return this.windows.has(key) ? this.windows.get(key) : operation.visibility;
  }

  private expireCoveredPlacement(): void {
    const placement = this.placed;
    if (
      this.current.phase !== "end" ||
      placement.operationId !== this.owner ||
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

  /** Nothing of the work can be seen, but it can be seen that she is busy. */
  private runAbout(): void {
    const now = this.host.now();
    if (now - this.roamed.at < ROAM_EVERY_MS) return;
    this.host.roam(ROAM_BY[this.roamed.times % ROAM_BY.length]!);
    this.roamed = { at: now, times: this.roamed.times + 1 };
  }

  /** A spot in the operation's window, for input that names no control there.
   * Once she has worked in that window she stays where she is. */
  private unvisited(operation: CompanionOperation, cue: { elsewhere?: true }): Point | undefined {
    const { window } = operation;
    const key = windowKeyOf(operation);
    if (!window || !key || cue.elsewhere || key === this.workplace || this.visibilityOf(operation))
      return;
    return { x: window.x + window.width * 0.7, y: window.y + Math.min(window.height / 2, 180) };
  }

  private placeCue(
    operation: CompanionOperation,
    cue: Cue & { elsewhere?: true },
    reserved?: Rect,
  ): void {
    this.place(
      cue.target,
      reserved,
      {
        window: cue.elsewhere ? undefined : operation.window,
        element: cue.element,
        elementFrame: cue.avoidRect,
        appId: operation.appId,
      },
      operation,
    );
  }

  private place(
    point: Point | undefined,
    reserved?: Rect,
    scene?: CompanionPlacementScene,
    owner?: Pick<CompanionOperation, "id" | "pid" | "windowId">,
  ): void {
    const windowKey = point ? windowKeyOf(owner) : undefined;
    this.placed = { target: point, avoidRect: reserved, windowKey, operationId: owner?.id };
    if (point) this.workplace = windowKey;
    this.host.place(point, reserved, scene);
  }

  private clearStep(): void {
    if (this.stepTimer !== undefined) this.host.clearTimer(this.stepTimer);
    this.stepTimer = undefined;
  }

  private clearIdle(): void {
    if (this.idleTimer !== undefined) this.host.clearTimer(this.idleTimer);
    this.idleTimer = undefined;
  }
}
