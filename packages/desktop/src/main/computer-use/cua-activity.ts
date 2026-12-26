import { translatedPoint, windowTranslation } from "./companion-layout.js";
import {
  isMimiScrollDirection,
  type MimiClickVariant,
  type MimiScrollDirection,
} from "../../shared/mimi-companion.js";
import {
  dragMs,
  plannedSteps,
  roleKey,
  StepPace,
  workload,
  type CuaStepCue,
  type Workload,
} from "./batch-plan.js";
import {
  batchSteps,
  inputLane,
  parseSessionLineage,
  SESSION_META_KEY,
  type InputLane,
} from "./input-gate-policy.js";

/** Content-free, advisory projection of the pinned Cua Driver MCP surface.
 * Input authority and all coordinate validation remain in the driver. */
export type CuaActivityAction =
  | "observe"
  | "click"
  | "type"
  | "scroll"
  | "drag"
  | "key"
  | "working"
  | "error";

/** What kind of control an action lands on. A category only: never its label or value. */
export type CuaElementKind =
  | "text"
  | "button"
  | "link"
  | "menu"
  | "list"
  | "scroll"
  | "slider"
  | "other";
export const CUA_ELEMENT_KINDS: ReadonlySet<string> = new Set<CuaElementKind>([
  "text",
  "button",
  "link",
  "menu",
  "list",
  "scroll",
  "slider",
  "other",
]);

/** Order matters: a menu button is a button, a search field is text. */
export function cuaElementKind(role: unknown): CuaElementKind {
  const value = typeof role === "string" ? role : "";
  if (/text.?(field|area)|search.?field|combo.?box/i.test(value)) return "text";
  if (/button|check.?box|radio|switch|pop.?up/i.test(value)) return "button";
  if (/link/i.test(value)) return "link";
  if (/menu/i.test(value)) return "menu";
  if (/list|table|outline|row|cell/i.test(value)) return "list";
  if (/^(AX)?Slider$/i.test(value)) return "slider";
  if (/scroll/i.test(value)) return "scroll";
  return "other";
}

/** The native control used for a single-choice HTML select and AppKit popups. */
function isPopUpButton(role: unknown): boolean {
  return typeof role === "string" && /^(AX)?PopUpButton$/i.test(role);
}

export function isDragDurationMs(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 10_000;
}

export interface CuaActivityEvent {
  /** Root of the calling Session lineage, when the caller declared one. */
  sessionId?: string;
  /** Target process and its window frame (global points), when observed. */
  pid?: number;
  /** Start only: the driver's id of the target window, when the call names one. */
  windowId?: number;
  window?: CuaAvoidRect;
  /** Start only: the target window is known to be covered, minimized, on another
   * Space, or closed (CUA window tracker). Absent when visible or unknown. */
  visibility?: "hidden" | "closed";
  /** Start only: number of action steps in a `run_steps` batch. */
  batch?: { total: number };
  /** Start only: every action of the batch, when there is more to it than this
   * event. The event itself is the first one, unless the batch begins by waiting. */
  steps?: CuaStepCue[];
  /** Start only: the pause the driver makes between two steps. */
  stepDelayMs?: number;
  /** Category of the control the action lands on. */
  element?: CuaElementKind;
  /** CodeShell app profile id of the target app, when one matches. */
  appId?: string;
  lane?: InputLane;
  id: string;
  action: CuaActivityAction;
  clickVariant?: MimiClickVariant;
  scrollDirection?: MimiScrollDirection;
  /** Requested duration of the dispatched pixel drag, in milliseconds. */
  dragDurationMs?: number;
  phase: "start" | "update" | "end";
  target?: { x: number; y: number };
  /** Where `target` came from: the element's AX frame, the pixel the call names
   * in the window's latest screenshot (same capture, no mutation since), or the
   * driver's agent cursor. */
  targetSource?: "native-cursor" | "element" | "pixel";
  avoidRect?: CuaAvoidRect;
  capture: boolean;
  failed?: boolean;
  /** End only: the batch step (by its position in the request) that failed. */
  failedStep?: number;
}

/** One line of the activity channel. A start names every step of a full batch. */
export const MAX_ACTIVITY_LINE_BYTES = 32 * 1024;

// Bounds the default trip, including a frame to paint the landing.
export function targetCueTimeoutMs(action: string): number {
  // Scrolling can start with a body gesture while the character is in motion.
  return action === "scroll" ? 120 : 900;
}

/** A known window target can be highlighted before the driver changes it. */
export function hasInputTargetCue(
  event: Pick<
    CuaActivityEvent,
    "phase" | "windowId" | "visibility" | "target" | "targetSource" | "capture"
  > & {
    action: string;
  },
): boolean {
  return (
    event.phase === "start" &&
    !!event.windowId &&
    !!event.target &&
    !event.visibility &&
    !event.capture &&
    (event.action === "click" ||
      event.action === "type" ||
      event.action === "scroll" ||
      event.action === "drag" ||
      (event.action === "key" && event.targetSource === "element"))
  );
}

export interface CuaAvoidRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ElementGeometry {
  /** Last observation of this row’s frame, preserved when a diff omits it. */
  at: number;
  pid: number;
  windowId: number;
  x: number;
  y: number;
  avoidRect?: CuaAvoidRect;
  thinFrame?: true;
  kind: CuaElementKind;
  /** What a step may call this control. Compared here; never sent anywhere. */
  role: string;
  name: string;
  popUpButton?: true;
  disabled?: true;
  valueSettable?: boolean;
}

type RecordValue = Record<string, unknown>;
interface Geometry {
  pid?: number;
  windowId?: number;
  at: number;
  /** The window's own frame in global points, independent of any screenshot. */
  frame?: CuaAvoidRect;
  bounds?: { x: number; y: number; width: number; height: number };
  imageWidth?: number;
  imageHeight?: number;
  captureId?: string;
  /** The driver snapshot the tokens belong to, when the read named one. */
  snapshotId?: string;
  /** Lower-cased app name and window title, which a step may name instead. */
  app?: string;
  title?: string;
  tokens: Map<string, ElementGeometry>;
}

/** How one tool call shows, and where. */
type Cue = Pick<
  CuaActivityEvent,
  | "action"
  | "clickVariant"
  | "scrollDirection"
  | "element"
  | "target"
  | "avoidRect"
  | "pid"
  | "windowId"
> & { action: CuaStepCue["action"]; targetSource?: "element" | "pixel" };

interface Pending {
  event: CuaActivityEvent;
  dragDestination?: {
    target: { x: number; y: number };
    window: CuaAvoidRect;
    dragDurationMs: number;
  };
  name: string;
  pid?: number;
  windowId?: number;
  displayOnly: boolean;
  /** Moves content under unchanged rows (scroll, drag): their old frames lie. */
  shifts: boolean;
  /** What the driver has to do, and since when it has been at it. */
  work?: Workload;
  sentAt?: number;
}

/** Input that moves content without changing which rows exist. */
const SHIFTING_TOOLS = new Set(["scroll", "drag"]);

const MAX_WINDOWS = 16;
const MAX_TOKENS_PER_WINDOW = 2_000;
const MAX_PENDING = 256;
/** Longer than a model usually thinks between reading a window and acting in
 * it. A window that moves meanwhile is followed; a row is never renewed by a
 * read that did not measure it again. */
const GEOMETRY_TTL_MS = 60_000;
const TOKEN_PATTERN = /^s[0-9a-f]{8}:[0-9]+$/;
const MAX_NAME_CHARS = 200;

function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1_000_000;
}

function positive(value: unknown): value is number {
  return finite(value) && value > 0;
}

/** Copies geometry only; AX labels, values and caller-supplied extra fields never travel. */
export function parseCuaAvoidRect(value: unknown): CuaAvoidRect | undefined {
  const rect = record(value);
  if (!rect) return;
  const { x, y, width, height } = rect;
  if (
    !finite(x) ||
    !finite(y) ||
    !positive(width) ||
    !positive(height) ||
    Math.abs(x) > 100_000 ||
    Math.abs(y) > 100_000 ||
    width > 100_000 ||
    height > 100_000 ||
    Math.abs(x + width) > 100_000 ||
    Math.abs(y + height) > 100_000
  )
    return;
  return { x, y, width, height };
}

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function rpcId(value: unknown): string | undefined {
  if (typeof value === "string" && value.length <= 512) return `s:${value}`;
  if (typeof value === "number" && Number.isSafeInteger(value)) return `n:${value}`;
  return undefined;
}

function windowIdentity(args: RecordValue): { pid?: number; windowId?: number } {
  const target = record(args.target);
  if (target?.kind === "window") {
    return { pid: integer(target.pid), windowId: integer(target.window_id) };
  }
  return { pid: integer(args.pid), windowId: integer(args.window_id) };
}

function namesNativeWindow(args: RecordValue): boolean {
  return Boolean(integer(args.window_id)) && args.scope === undefined && args.target === undefined;
}

function classify(
  name: string,
  args: RecordValue,
): Pick<CuaActivityEvent, "action" | "capture" | "clickVariant" | "scrollDirection"> {
  switch (name) {
    case "click":
    case "double_click":
    case "right_click": {
      const context = name === "right_click" || (name === "click" && args.button === "right");
      const double = name === "double_click" || (name === "click" && args.count === 2);
      return {
        action: "click",
        capture: typeof args.debug_image_out === "string",
        ...(context ? { clickVariant: "context" } : double ? { clickVariant: "double" } : {}),
      };
    }
    case "type_text":
    case "set_value":
      return { action: "type", capture: false };
    case "scroll":
      return {
        action: "scroll",
        capture: false,
        ...(isMimiScrollDirection(args.direction) ? { scrollDirection: args.direction } : {}),
      };
    case "drag":
      return { action: "drag", capture: false };
    case "press_key":
    case "hotkey":
      return { action: "key", capture: false };
    case "move_cursor":
    case "bring_to_front": // Answers with window facts only; it takes no picture.
      return { action: "working", capture: false };
    // A window-scoped screenshot never contains the character or other
    // windows (measured with 0.66: 0 overlay pixels), so nothing hides for it.
    case "get_window_state":
      return { action: "observe", capture: false };
    case "run_steps":
      return { action: "working", capture: false };
    case "list_apps":
    case "list_windows":
    case "get_cursor_position":
    case "get_screen_size":
    case "check_permissions":
      return { action: "observe", capture: false };
    case "zoom": {
      // The pinned macOS driver crops a capture of the specified native
      // window. Windows can fall back to capturing a region of the screen.
      const windowZoom = process.platform === "darwin" && namesNativeWindow(args);
      return { action: "observe", capture: !windowZoom };
    }
    case "verify_state": {
      // The verifier polls window metadata and AX without pixels. Its optional
      // macOS image is a get_window_state read of the same exact window.
      const screenshot = args.include_screenshot;
      const windowRead =
        namesNativeWindow(args) &&
        Boolean(integer(args.pid)) &&
        (screenshot === undefined ||
          screenshot === false ||
          (screenshot === true && process.platform === "darwin"));
      return { action: "observe", capture: !windowRead };
    }
    case "get_desktop_state":
      return { action: "observe", capture: true };
    default:
      // Browser actions, scripts, batches, recording and future tools may capture
      // internally. Keep our overlay hidden for the entire opaque invocation.
      return { action: "working", capture: true };
  }
}

// The native driver still decides whether to dispatch the action.
function skipElementCue(tool: string, disabled?: boolean, valueSettable?: boolean): boolean {
  return (
    (disabled === true && (tool === "click" || tool === "set_value")) ||
    (tool === "set_value" && valueSettable === false)
  );
}

// Chromium can report a clipped edge of an offscreen AX control as a
// one-point strip. It is still actionable, but cannot locate a click cue.
function isThinElementFrame(width: number, height: number): boolean {
  return width <= 1 || height <= 1;
}

const isStepDelay = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2_000;

const definedWindow = ({ pid, windowId }: Cue) => ({
  ...(pid !== undefined ? { pid } : {}),
  ...(windowId !== undefined ? { windowId } : {}),
});

/** The part of a planned step that leaves this process. */
function stepCue(step: CuaStepCue): CuaStepCue {
  const { index, action, clickVariant, scrollDirection, element } = step;
  const { target, targetSource, avoidRect, drop, dropMs, elsewhere, waitMs, ms } = step;
  return {
    index,
    action,
    ...(clickVariant ? { clickVariant } : {}),
    ...(scrollDirection ? { scrollDirection } : {}),
    ...(element ? { element } : {}),
    ...(target ? { target, targetSource } : {}),
    ...(avoidRect ? { avoidRect: { ...avoidRect } } : {}),
    ...(drop ? { drop, dropMs } : {}),
    ...(elsewhere ? { elsewhere } : {}),
    ...(waitMs ? { waitMs } : {}),
    ms,
  };
}

const plain = (value: unknown): string =>
  typeof value === "string" ? value.slice(0, MAX_NAME_CHARS).trim().toLowerCase() : "";

/** What the accessibility row calls itself, in the driver's own order. */
const rowName = (row: RecordValue): string =>
  plain(row.label) || plain(row.title) || plain(row.description) || plain(row.placeholder);

/** The call says where it acts, by token, pixel or name. */
const addressed = (args: RecordValue): boolean =>
  ["element_token", "x", "from_x", "role", "name"].some((key) => args[key] !== undefined);

/** Which window a batch step acts in: its own, else the batch's, else the one
 * an earlier step named. */
const WINDOW_KEYS = ["pid", "window_id", "target", "app", "window"] as const;
function windowKeys(args: RecordValue): RecordValue | undefined {
  const own = WINDOW_KEYS.filter((key) => args[key] !== undefined);
  return own.length ? Object.fromEntries(own.map((key) => [key, args[key]])) : undefined;
}

/** Stores bounded geometry, request identities and the short names controls go
 * by. Names stay in this process; no event carries text, a label or a value. */
export class CuaActivityTracker {
  private readonly windows = new Map<string, Geometry>();
  /** Windows retired by the last mutation, kept only to extend by a diff read. */
  private readonly carried = new Map<string, Geometry>();
  private desktop?: Geometry;
  private readonly pending = new Map<string, Pending>();
  private readonly pace = new StepPace();
  private sequence = 0;

  constructor(
    private readonly prefix: string,
    private readonly now: () => number = Date.now,
  ) {}

  begin(message: unknown): CuaActivityEvent | undefined {
    const request = record(message);
    const params = record(request?.params);
    const key = rpcId(request?.id);
    if (request?.method !== "tools/call" || !key || typeof params?.name !== "string") return;
    if (this.pending.has(key) || this.pending.size >= MAX_PENDING) return;
    const args = record(params.arguments) ?? {};
    const name = params.name;
    const steps = name === "run_steps" ? batchSteps(args) : undefined;
    const plan = steps ? this.plan(args) : [];
    // A wait, or a step the driver skips, comes before anything is touched.
    // Never announce a later landing in advance.
    const first = plan[0]?.index === 0 && !plan[0].waitMs ? plan[0] : undefined;
    const direct = steps ? undefined : classify(name, args);
    const cue: Cue =
      first ?? (direct ? this.cue(name, args, !direct.capture) : { action: "working" });
    // A batch of one is that one action, down to a capture it asks for.
    const only = first && plan.length === 1 ? classify(first.name, first.args) : undefined;
    const capture = (direct ?? only)?.capture ?? false;
    const identity = first
      ? { pid: first.pid, windowId: first.windowId }
      : { ...windowIdentity(args), ...definedWindow(cue) };
    const frame = capture ? undefined : this.frame(identity);
    const lineage = parseSessionLineage(record(params._meta)?.[SESSION_META_KEY]);
    const event: CuaActivityEvent = {
      id: `${this.prefix}:${++this.sequence}`,
      action: cue.action,
      capture,
      ...(cue.clickVariant ? { clickVariant: cue.clickVariant } : {}),
      ...(cue.scrollDirection ? { scrollDirection: cue.scrollDirection } : {}),
      lane: inputLane(name, args),
      ...(lineage.length ? { sessionId: lineage[lineage.length - 1] } : {}),
      phase: "start",
      ...(identity.pid !== undefined ? { pid: identity.pid } : {}),
      ...(identity.windowId !== undefined ? { windowId: identity.windowId } : {}),
      ...(frame ? { window: { ...frame } } : {}),
      ...(cue.element ? { element: cue.element } : {}),
      ...(!capture && cue.target ? { target: cue.target, targetSource: cue.targetSource } : {}),
      ...(steps ? { batch: { total: steps.length } } : {}),
      ...(plan.length > (first ? 1 : 0) ? { steps: plan.map(stepCue) } : {}),
      ...(plan.length > 1 && isStepDelay(args.delay_ms) ? { stepDelayMs: args.delay_ms } : {}),
      ...(!capture && cue.avoidRect ? { avoidRect: { ...cue.avoidRect } } : {}),
    };
    const subject = first?.args ?? args;
    const destination =
      event.action === "drag" && event.targetSource === "pixel" && frame && identity.windowId
        ? this.target(subject, subject.to_x, subject.to_y)
        : undefined;
    // The stock driver defaults to a 500 ms path between press and release.
    const dragDurationMs = subject.duration_ms === undefined ? 500 : subject.duration_ms;
    this.pending.set(key, {
      event,
      ...(destination && frame && isDragDurationMs(dragDurationMs)
        ? { dragDestination: { target: destination, window: frame, dragDurationMs } }
        : {}),
      name,
      ...identity,
      displayOnly: args.display_only === true,
      shifts:
        SHIFTING_TOOLS.has(name) ||
        (steps === undefined && name === "run_steps") ||
        (steps?.some((step) => SHIFTING_TOOLS.has(step.name)) ?? false),
      work: workload(name, args),
    });
    return event;
  }

  /** One call's gesture and place. A token names a row of the snapshot the
   * driver still holds (a superseded token is refused), so its frame is where
   * the action lands. A pixel is mapped through the latest read's screenshot
   * geometry; every mutation drops that geometry, so it describes the window
   * as the model saw it. */
  private cue(tool: string, args: RecordValue, placeable: boolean): Cue {
    const { action: classified, clickVariant, scrollDirection } = classify(tool, args);
    const writes = classified === "type" || classified === "key";
    const element = placeable
      ? (this.element(args) ??
        this.named(args) ??
        (writes && !addressed(args) ? this.onlyField(args) : undefined))
      : undefined;
    const drag = tool === "drag";
    const identity = windowIdentity(args);
    const skip = skipElementCue(tool, element?.disabled, element?.valueSettable);
    const selecting = tool === "set_value" && element?.popUpButton === true;
    const adjusting = tool === "set_value" && element?.kind === "slider";
    const action = selecting ? "click" : classified;
    const unplacedClick = action === "click" && element?.thinFrame === true;
    const target =
      placeable && !skip && !unplacedClick
        ? this.target(args, drag ? args.from_x : args.x, drag ? args.from_y : args.y, element)
        : undefined;
    const pid = identity.pid ?? element?.pid;
    const windowId = identity.windowId ?? element?.windowId;
    return {
      action: (skip
        ? "observe"
        : adjusting || unplacedClick
          ? "working"
          : action) as CuaStepCue["action"],
      ...(clickVariant ? { clickVariant } : {}),
      ...(scrollDirection ? { scrollDirection } : {}),
      ...(pid !== undefined ? { pid } : {}),
      ...(windowId !== undefined ? { windowId } : {}),
      ...(element && !skip ? { element: selecting ? ("menu" as const) : element.kind } : {}),
      ...(target
        ? { target, targetSource: element ? ("element" as const) : ("pixel" as const) }
        : {}),
      ...(element?.avoidRect && !skip && !unplacedClick ? { avoidRect: element.avoidRect } : {}),
    };
  }

  /** Every action of a batch, placed by what the model saw when it wrote it. */
  private plan(batch: RecordValue): Array<Cue & CuaStepCue & { name: string; args: RecordValue }> {
    let where = windowKeys(batch) ?? {};
    /** The field the last step put the focus in, for text sent to no target. */
    let field: Cue | undefined;
    let shifted = false;
    let home: Cue | undefined;
    return plannedSteps(batch, (name) => inputLane(name, {}) === "read").map((step) => {
      where = windowKeys(step.args) ?? where;
      const args = { ...step.args, ...where };
      let cue = this.cue(step.name, args, !shifted);
      const writes = cue.action === "type" || cue.action === "key";
      if (writes && field && !addressed(step.args)) {
        const { element, target, targetSource, avoidRect } = field;
        cue = { ...cue, element, target, targetSource, avoidRect };
      }
      // A key can move the focus; a button or a link does not take text.
      const takesText =
        cue.target && (!cue.element || cue.element === "text" || cue.element === "other");
      field =
        takesText && (cue.action === "click" || cue.action === "type") ? { ...cue } : undefined;
      const drop =
        cue.action === "drag" && cue.targetSource === "pixel"
          ? this.target(args, args.to_x, args.to_y)
          : undefined;
      if (SHIFTING_TOOLS.has(step.name)) shifted = true;
      home ??= cue;
      const elsewhere = cue.pid !== home.pid || cue.windowId !== home.windowId;
      return {
        ...step,
        ms: this.pace.ms(step, cue.pid),
        args,
        ...cue,
        ...(drop ? { drop, dropMs: dragMs(args) } : {}),
        ...(elsewhere ? { elsewhere: true as const } : {}),
      };
    });
  }

  /** The driver has received this call. A drag now heads for its drop point,
   * which comes from the same screenshot as the pickup; the page still verifies
   * the drop. */
  dispatched(id: string | number): CuaActivityEvent | undefined {
    const key = rpcId(id);
    const pending = key && this.pending.get(key);
    if (!pending) return;
    pending.sentAt ??= this.now();
    if (!pending.dragDestination || !pending.event.target || pending.event.visibility) return;
    return {
      ...pending.dragDestination,
      id: pending.event.id,
      action: "drag",
      phase: "update",
      capture: false,
      targetSource: "pixel",
    };
  }

  finish(message: unknown): CuaActivityEvent | undefined {
    const response = record(message);
    if (!response || !("result" in response || "error" in response)) return;
    const key = rpcId(response.id);
    const pending = key ? this.pending.get(key) : undefined;
    if (!key || !pending) return;
    this.pending.delete(key);
    const result = record(response.result);
    const failed = response.error !== undefined || result?.isError === true;
    if (!failed && pending.work && pending.sentAt !== undefined)
      this.pace.learn(pending.pid, pending.work, this.now() - pending.sentAt);
    // Coming to the front changes nothing inside the window.
    const layoutKept = !failed && pending.name === "bring_to_front";
    if (
      !layoutKept &&
      (failed || pending.event.action !== "observe" || pending.event.lane !== "read")
    ) {
      // A mutation can move a window or invalidate an element's placement. Require
      // another observed snapshot rather than inventing a path from old geometry.
      // The tokens are kept aside: a diff read of the same snapshot lists only
      // changed rows and vouches for the rest (see observe).
      this.carried.clear();
      if (!failed && !pending.shifts)
        for (const [key, geometry] of this.windows)
          if (geometry.snapshotId) this.carried.set(key, geometry);
      this.windows.clear();
      this.desktop = undefined;
    }
    // The stock driver can stop a batch on a dialog and return a successful
    // recovery read of that dialog. Its observed rows remain usable even
    // though the action failed. No geometry carries over the failed action.
    const content = record(result?.structuredContent);
    const failedStep = pending.name === "run_steps" ? integer(content?.failed_step) : undefined;
    const observation = pending.name === "run_steps" ? record(content?.observation) : undefined;
    if (!failed || (response.error === undefined && observation?.ok === true))
      this.observe(pending, content);
    return {
      id: pending.event.id,
      action: pending.event.action,
      phase: "end",
      capture: pending.event.capture,
      ...(failed ? { failed: true } : {}),
      ...(failed && failedStep !== undefined ? { failedStep } : {}),
    };
  }

  clear(): CuaActivityEvent[] {
    const events = [...this.pending.values()].map(({ event }) => ({
      id: event.id,
      action: event.action,
      phase: "end" as const,
      capture: event.capture,
      failed: true,
    }));
    this.pending.clear();
    this.windows.clear();
    this.carried.clear();
    this.desktop = undefined;
    return events;
  }

  private fresh<T extends { at: number }>(
    geometry: T | undefined,
    now = this.now(),
  ): geometry is T {
    return !!geometry && geometry.at <= now && now - geometry.at <= GEOMETRY_TTL_MS;
  }

  private target(
    args: RecordValue,
    x: unknown,
    y: unknown,
    element?: ElementGeometry,
  ): CuaActivityEvent["target"] {
    if (typeof args.element_token === "string" || element)
      return element ? { x: element.x, y: element.y } : undefined;
    if (args.from_zoom === true) return;
    const explicit = record(args.target);
    const identity = windowIdentity(args);
    const desktop = explicit?.kind === "desktop" || args.scope === "desktop";
    if (desktop && explicit?.display_id !== undefined && explicit.display_id !== "primary") return;
    let geometry: Geometry | undefined;
    if (desktop) geometry = this.desktop;
    else if (identity.pid !== undefined && identity.windowId !== undefined) {
      geometry = this.windows.get(`${identity.pid}:${identity.windowId}`);
    }
    if (!this.fresh(geometry) || !geometry.bounds || !finite(x) || !finite(y)) return;
    if (typeof args.capture_id === "string" && args.capture_id !== geometry.captureId) return;
    if (!positive(geometry.imageWidth) || !positive(geometry.imageHeight)) return;
    if (x < 0 || y < 0 || x >= geometry.imageWidth || y >= geometry.imageHeight) return;
    return {
      x: geometry.bounds.x + (x * geometry.bounds.width) / geometry.imageWidth,
      y: geometry.bounds.y + (y * geometry.bounds.height) / geometry.imageHeight,
    };
  }

  private frame(identity: { pid?: number; windowId?: number }): CuaAvoidRect | undefined {
    if (identity.pid === undefined || identity.windowId === undefined) return;
    const geometry = this.windows.get(`${identity.pid}:${identity.windowId}`);
    return this.fresh(geometry) ? geometry.frame : undefined;
  }

  /** A token-only action can still name the exact window last observed for its pid. */
  elementWindowId(args: RecordValue): number | undefined {
    return this.element(args)?.windowId;
  }

  private element(args: RecordValue): ElementGeometry | undefined {
    if (
      args.from_zoom === true ||
      args.scope === "desktop" ||
      record(args.target)?.kind === "desktop" ||
      typeof args.element_token !== "string" ||
      !TOKEN_PATTERN.test(args.element_token)
    )
      return;
    const identity = windowIdentity(args);
    let match: ElementGeometry | undefined;
    const now = this.now();
    for (const item of this.windows.values()) {
      if (identity.pid !== undefined && item.pid !== identity.pid) continue;
      if (identity.windowId !== undefined && item.windowId !== identity.windowId) continue;
      const element = item.tokens.get(args.element_token);
      if (!this.fresh(element, now)) continue;
      if (match) return undefined;
      match = element;
    }
    return match;
  }

  /** The control a batch step names by role and label, when exactly one row of
   * the windows read so far answers to it. The driver looks it up again itself;
   * a screen nobody has read yet, or two candidates, leave the step unplaced. */
  private named(args: RecordValue): ElementGeometry | undefined {
    if (args.element_token !== undefined || (args.role === undefined && args.name === undefined))
      return;
    const { pid, windowId } = windowIdentity(args);
    const app = plain(args.app);
    const title = plain(args.window);
    const role = roleKey(args.role);
    const name = plain(args.name);
    const now = this.now();
    const rows: ElementGeometry[] = [];
    for (const item of this.windows.values()) {
      if (pid !== undefined && item.pid !== pid) continue;
      if (windowId !== undefined && item.windowId !== windowId) continue;
      if ((app && item.app !== app) || (title && !item.title?.includes(title))) continue;
      for (const row of item.tokens.values()) {
        const same =
          !role || row.role === role || (row.kind === "text" && cuaElementKind(role) === "text");
        if (same && this.fresh(row, now)) rows.push(row);
      }
    }
    const exact = name ? rows.filter((row) => row.name === name) : rows;
    const matches = exact.length ? exact : rows.filter((row) => row.name.includes(name));
    const nth = integer(args.nth);
    return nth !== undefined ? matches[nth] : matches.length === 1 ? matches[0] : undefined;
  }

  /** Where text without an address goes, when the window has a single text
   * field. A combo box (a font size, a search) does not count as a second one. */
  private onlyField(args: RecordValue): ElementGeometry | undefined {
    const { pid, windowId } = windowIdentity(args);
    if (pid === undefined || windowId === undefined) return;
    const now = this.now();
    const fields = [...(this.windows.get(`${pid}:${windowId}`)?.tokens.values() ?? [])].filter(
      (row) => /^text(area|field)$/.test(row.role) && !row.disabled && this.fresh(row, now),
    );
    return fields.length === 1 ? fields[0] : undefined;
  }

  /** The previous snapshot's tokens, renamed into `snapshotId`, when `value` is
   * a diff against exactly that snapshot. Rows the diff lists are replaced by
   * the caller; a `reindexed:` line means row numbers moved, so nothing carries. */
  private extended(
    previous: Geometry | undefined,
    value: RecordValue,
    snapshotId: string | undefined,
    frame: CuaAvoidRect | undefined,
  ): Map<string, ElementGeometry> | undefined {
    if (
      !previous?.snapshotId ||
      !snapshotId ||
      (value.since_status !== "diff" && value.since_status !== "no_change") ||
      value.since !== previous.snapshotId ||
      !this.fresh(previous)
    )
      return;
    const diff = typeof value.tree_diff === "string" ? value.tree_diff : "";
    const delta = windowTranslation(previous.frame, frame);
    if (!delta || /^reindexed:/m.test(diff)) return;
    // In the stock driver's diff, minus rows name the old snapshot. Changed
    // and added rows must supply their own new frame, including an absent one.
    const changed = new Set(Array.from(diff.matchAll(/^[-~+] \[(\d+)\]/gm), (m) => m[1]));
    const prefix = `${previous.snapshotId}:`;
    const tokens = new Map<string, ElementGeometry>();
    const now = this.now();
    for (const [token, element] of previous.tokens) {
      if (!this.fresh(element, now) || !token.startsWith(prefix)) continue;
      const row = token.slice(prefix.length);
      if (changed.has(row)) continue;
      const moved =
        delta.x || delta.y
          ? {
              ...element,
              x: element.x + delta.x,
              y: element.y + delta.y,
              avoidRect: translatedPoint(element.avoidRect, delta),
            }
          : element;
      tokens.set(`${snapshotId}:${row}`, moved);
      if (tokens.size >= MAX_TOKENS_PER_WINDOW) break;
    }
    return tokens;
  }

  private observe(pending: Pending, value: RecordValue | undefined): void {
    if (!value || pending.displayOnly) return;
    if (pending.name === "get_desktop_state") {
      this.desktop = undefined;
      if (value.platform !== "macos" || value.display !== "primary") return;
      if (!positive(value.screen_width) || !positive(value.screen_height)) return;
      if (!positive(value.screenshot_width) || !positive(value.screenshot_height)) return;
      this.desktop = {
        at: this.now(),
        bounds: { x: 0, y: 0, width: value.screen_width, height: value.screen_height },
        imageWidth: value.screenshot_width,
        imageHeight: value.screenshot_height,
        captureId:
          typeof value.capture_id === "string" ? value.capture_id.slice(0, 256) : undefined,
        tokens: new Map(),
      };
      return;
    }
    let pid = pending.pid;
    let windowId = pending.windowId;
    if (pending.name === "run_steps") {
      // The end-of-batch read names its own window (steps may name an app).
      const observation = record(value.observation);
      if (observation?.ok !== true) return;
      value = record(observation.state);
      if (!value || value.display_only === true) return;
      pid = integer(value.pid);
      windowId = integer(value.window_id);
    } else if (pending.name === "get_window_state") {
      windowId ??= integer(value.window_id);
    } else return;
    if (pid === undefined || windowId === undefined) return;
    const key = `${pid}:${windowId}`;
    const previous = this.windows.get(key) ?? this.carried.get(key);
    this.windows.delete(key);
    this.carried.delete(key);
    if (value.pid !== pid || value.window_id !== windowId) return;
    const snapshotId = typeof value.snapshot_id === "string" ? value.snapshot_id : undefined;
    const geometry: Geometry = {
      pid,
      windowId,
      at: this.now(),
      snapshotId,
      app: plain(value.app_name) || previous?.app,
      title: plain(value.window_title) || previous?.title,
      tokens: new Map(),
    };
    const elements = Array.isArray(value.elements)
      ? value.elements.slice(0, MAX_TOKENS_PER_WINDOW).map(record).filter(Boolean)
      : [];
    const byIndex = new Map(elements.map((item) => [item!.element_index, item!]));
    const bounds = record(value.window_bounds);
    // AX-only reads can omit window_bounds. The AXWindow root frame is in
    // the same global points as its controls. It does not locate screenshot pixels.
    const root = byIndex.get(0);
    const ax =
      root?.role === "AXWindow" && root.parent_index == null ? record(root.frame) : undefined;
    const frame =
      parseCuaAvoidRect(bounds) ??
      (ax && parseCuaAvoidRect({ x: ax.x, y: ax.y, width: ax.w, height: ax.h }));
    const extended = this.extended(previous, value, snapshotId, frame);
    if (extended) geometry.tokens = extended;
    geometry.frame =
      frame ?? (extended && value.window_bounds === undefined ? previous?.frame : undefined);
    if (
      value.screenshot_frame_valid === true &&
      bounds &&
      finite(bounds.x) &&
      finite(bounds.y) &&
      positive(bounds.width) &&
      positive(bounds.height) &&
      positive(value.screenshot_width) &&
      positive(value.screenshot_height)
    ) {
      geometry.bounds = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
      geometry.imageWidth = value.screenshot_width;
      geometry.imageHeight = value.screenshot_height;
      geometry.captureId =
        typeof value.capture_id === "string" ? value.capture_id.slice(0, 256) : undefined;
    }
    // macOS AX frame is global screen points. screenshot_frame (when present)
    // is a different, window-local pixel frame and must never be substituted.
    for (const raw of elements) {
      const element = record(raw);
      const frame = record(element?.frame);
      if (typeof element?.element_token !== "string" || !TOKEN_PATTERN.test(element.element_token))
        continue;
      // A changed row without usable bounds must retire its old anchor too.
      geometry.tokens.delete(element.element_token);
      if (
        !frame ||
        !finite(frame.x) ||
        !finite(frame.y) ||
        !positive(frame.w) ||
        !positive(frame.h)
      )
        continue;
      let inputFrame = frame;
      // Code editors can expose a tiny backing textarea while rendering the
      // text in its enclosing scroll region. Reserve that visible region.
      if (/text.?area|text.?field/i.test(String(element.role)) && (frame.w < 8 || frame.h < 8)) {
        let parent = byIndex.get(element.parent_index);
        for (let depth = 0; parent && depth < 6; depth++) {
          if (/webarea|window|application/i.test(String(parent.role))) break;
          const box = record(parent.frame);
          if (
            box &&
            finite(box.x) &&
            finite(box.y) &&
            positive(box.w) &&
            positive(box.h) &&
            box.w >= 80 &&
            box.h >= 80 &&
            box.x <= frame.x &&
            box.y <= frame.y &&
            box.x + box.w >= frame.x + frame.w &&
            box.y + box.h >= frame.y + frame.h
          ) {
            inputFrame = box;
            break;
          }
          parent = byIndex.get(parent.parent_index);
        }
      }
      geometry.tokens.set(element.element_token, {
        at: geometry.at,
        pid,
        windowId,
        x: frame.x + frame.w / 2,
        y: frame.y + frame.h / 2,
        ...(isThinElementFrame(frame.w, frame.h) ? { thinFrame: true } : {}),
        avoidRect: parseCuaAvoidRect({
          x: inputFrame.x,
          y: inputFrame.y,
          width: inputFrame.w,
          height: inputFrame.h,
        }),
        kind: cuaElementKind(element.role),
        role: roleKey(element.role),
        name: rowName(element),
        ...(isPopUpButton(element.role) ? { popUpButton: true } : {}),
        ...(element.enabled === false ? { disabled: true } : {}),
        ...(typeof element.value_settable === "boolean"
          ? { valueSettable: element.value_settable }
          : {}),
      });
    }
    // A diff may add a full page of new rows to a full page of carried rows.
    while (geometry.tokens.size > MAX_TOKENS_PER_WINDOW)
      geometry.tokens.delete(geometry.tokens.keys().next().value!);
    this.windows.set(key, geometry);
    while (this.windows.size > MAX_WINDOWS) this.windows.delete(this.windows.keys().next().value!);
  }
}
