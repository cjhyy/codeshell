/** What a `run_steps` batch is about to do, step by step, for the character.
 * The driver takes the batch in one call and says nothing until the end, so
 * the order, the places and the pace all come from the request itself. */
import type {
  MimiClickVariant,
  MimiCompanionElement,
  MimiScrollDirection,
} from "../../shared/mimi-companion.js";
import { batchSteps } from "./input-gate-policy.js";

type JsonRecord = Record<string, unknown>;
type Point = { x: number; y: number };

export const STEP_ACTIONS = [
  "observe",
  "click",
  "type",
  "scroll",
  "drag",
  "key",
  "working",
] as const;

/** One action of a batch as the character performs it. Never its text, the
 * label it looked for, or a value. */
export interface CuaStepCue {
  /** Position in the request's `steps`; the driver's report counts by it. */
  index: number;
  action: (typeof STEP_ACTIONS)[number];
  clickVariant?: MimiClickVariant;
  scrollDirection?: MimiScrollDirection;
  element?: MimiCompanionElement;
  target?: Point;
  targetSource?: "element" | "pixel";
  avoidRect?: Point & { width: number; height: number };
  /** Where a drag lets go, and how long it takes to get there. */
  drop?: Point;
  dropMs?: number;
  /** The step acts in another window than the batch's first one. */
  elsewhere?: true;
  /** Checks the driver makes before this step, estimated. */
  waitMs?: number;
  /** About how long the driver takes for the step itself. */
  ms: number;
}

export const MAX_STEP_MS = 60_000;

export interface PlannedStep {
  index: number;
  name: string;
  args: JsonRecord;
  waitMs: number;
  /** What the driver usually needs for the action. The app decides how much of
   * that it really is (see StepPace). */
  usualMs: number;
  /** Keys, a drag's path and checks: as long in any app. */
  ownMs: number;
}

/** Measured with driver 0.73.7, from one step's input to the next one's. Only
 * the pace of the show depends on them: every finished call corrects it. */
const STEP_MS: Readonly<Record<string, number>> = {
  click: 330,
  double_click: 380,
  right_click: 330,
  press_key: 270,
  hotkey: 230,
  scroll: 300,
  set_value: 400,
  type_text: 80,
  move_cursor: 250,
};
const OTHER_STEP_MS = 300;
/** Each key event costs the driver this much on top of the requested delay. */
const KEY_EVENT_MS = 12;
const DEFAULT_KEY_DELAY_MS = 5;
/** A check usually holds at once; nobody can know how long it will not. */
const CHECK_MS = 250;
const DEFAULT_DRAG_MS = 500;

const record = (value: unknown): JsonRecord | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
const wait = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
/** The driver's own limit on a drag is ten seconds. */
export const dragMs = (args: JsonRecord): number =>
  Math.min(10_000, Math.round(wait(args.duration_ms, DEFAULT_DRAG_MS)));

/** Keys and a drag's path take the time the request gives them. */
function requestedMs(name: string, args: JsonRecord): number {
  if (name === "drag") return dragMs(args);
  const text = name === "type_text" ? args.text : name === "set_value" ? args.value : undefined;
  if (typeof text !== "string") return 0;
  return text.length * (wait(args.delay_ms, DEFAULT_KEY_DELAY_MS) + KEY_EVENT_MS);
}

/** The batch's actions in order. A step that only checks something is time
 * spent before the next action; a read between steps is skipped by the driver. */
export function plannedSteps(args: JsonRecord, isRead: (name: string) => boolean): PlannedStep[] {
  if (!Array.isArray(args.steps) || !batchSteps(args)) return [];
  const planned: PlannedStep[] = [];
  let waitMs = 0;
  for (const [index, raw] of args.steps.entries()) {
    const step = record(raw);
    const call = batchSteps({ steps: [raw] })?.[0];
    if (step?.wait_for !== undefined) waitMs += CHECK_MS;
    if (!call) {
      if (step?.expect !== undefined) waitMs += CHECK_MS;
      continue;
    }
    if (isRead(call.name)) continue;
    planned.push({
      index,
      ...call,
      waitMs,
      usualMs: STEP_MS[call.name] ?? OTHER_STEP_MS,
      ownMs: requestedMs(call.name, call.args) + (step?.expect !== undefined ? CHECK_MS : 0),
    });
    waitMs = 0;
  }
  return planned;
}

/** What a call asks of the driver, in the terms of a planned step. */
export type Workload = Pick<PlannedStep, "usualMs" | "ownMs">;

/** Undefined when nobody can say beforehand how long the call should take. */
export function workload(name: string, args: JsonRecord): Workload | undefined {
  const batch = name === "run_steps" ? args : { steps: [{ tool: name, args }] };
  const calls = batchSteps(batch);
  const checked = (raw: unknown) =>
    record(raw)?.wait_for !== undefined || record(raw)?.expect !== undefined;
  if (!calls?.length || (batch.steps as unknown[]).some(checked)) return;
  // The driver skips a read between two steps and never gets a cursor move.
  if (calls.some((call) => !(call.name in STEP_MS) || call.name === "move_cursor")) return;
  const pauses = name === "run_steps" ? (calls.length - 1) * wait(args.delay_ms, 0) : 0;
  return {
    usualMs: calls.reduce((sum, call) => sum + STEP_MS[call.name]!, 0),
    ownMs: calls.reduce((sum, call) => sum + requestedMs(call.name, call.args), pauses),
  };
}

/** The driver's work between the last step and its answer. */
const ANSWER_MS = 150;
/** What the first call in an app may take once: a browser needs this long to
 * hand the focus to a field of a page. */
const WAKING_MS = 500;
/** Typing alone does not tell how long the app takes to react to a click. */
const TELLING_MS = 200;
const FASTEST = 0.5;
const SLOWEST = 2.5;
const MAX_APPS = 64;

/** The driver waits after each input for the app to react: about 190 ms on a
 * page that changes at once, 350 in a native window, 700 where nothing happens.
 * It reports nothing during a batch, so each finished call tells what to expect
 * of the next one in that app, whichever driver version is running.
 *
 * Being early looks right (she touches the control and the app follows), being
 * late never does. So a quick call is believed at once and a slow one, which
 * may only have loaded a page, when the next one is slow as well. */
export class StepPace {
  private readonly apps = new Map<number, { factor: number; slower?: boolean }>();

  /** About how long the driver takes for this step in this app. */
  ms({ usualMs, ownMs }: Workload, pid: number | undefined): number {
    const factor = (pid !== undefined && this.apps.get(pid)?.factor) || 1;
    return Math.min(MAX_STEP_MS, Math.round(usualMs * factor + ownMs));
  }

  learn(pid: number | undefined, { usualMs, ownMs }: Workload, tookMs: number): void {
    if (pid === undefined || usualMs < TELLING_MS) return;
    const known = this.apps.get(pid);
    const reactedMs = tookMs - ownMs - ANSWER_MS - (known ? 0 : WAKING_MS);
    const seen = Math.max(FASTEST, Math.min(SLOWEST, reactedMs / usualMs));
    const before = known?.factor ?? 1;
    const slower = seen > before;
    const trust = slower && !known?.slower ? 0.3 : 0.7;
    this.apps.delete(pid);
    this.apps.set(pid, { factor: before + (seen - before) * trust, slower });
    while (this.apps.size > MAX_APPS) this.apps.delete(this.apps.keys().next().value!);
  }
}

/** "AXTextField", "text field" and "textfield" name the same role. */
export function roleKey(role: unknown): string {
  return typeof role === "string"
    ? role
        .replace(/^AX/, "")
        .replace(/[\s_-]/g, "")
        .toLowerCase()
    : "";
}
