/** Pure input-gate policy shared by the MCP proxy (a separate Node entry) and
 * Desktop main. The proxy enforces it at dispatch time; main owns the state. */

export type InputLane = "read" | "background" | "foreground";
export type InputRefusalReason =
  | "user-stop"
  | "chat-open"
  | "user-active"
  | "session-cancelled"
  | "host-unavailable"
  | "tool-withheld"
  | "tool-not-offered"
  | "user-in-target"
  | "target-unresolved"
  | "turn-ended"
  | "app-busy"
  | "app-unidentified"
  | "protected-app-denied"
  | "protected-app-timed-out"
  | "protected-app-unanswered";

export interface InputGateState {
  /** Monotonic; the proxy ignores an older push. */
  version: number;
  appGrants?: true;
  /** Every input lane is held until the user explicitly resumes. */
  holdAll?: "user-stop";
  /** Only input that fronts an app or moves the real pointer is held. */
  holdForeground?: "chat-open";
  /** The human is using the keyboard or mouse right now. */
  userActive: boolean;
  /** Sessions whose current run the user cancelled. */
  cancelledSessions: string[];
  /** The user turned off "pause while I work in the target window". */
  noYield?: true;
  /** The moving character is on screen and performs every step of a batch. */
  companion?: true;
}

export type InputGateDecision =
  | { allow: true; lane: InputLane }
  | { allow: false; lane: InputLane; reason: InputRefusalReason };

/** Request `_meta` key carrying the calling Session lineage (leaf first). */
export const SESSION_META_KEY = "codeshell/sessionIds";
/** Progress message that tells the worker a call waits for a person (Core's HOST_MCP_WAITING_FOR_USER). */
export const WAITING_FOR_USER_MESSAGE = "codeshell/waiting-for-user";
export const MAX_SESSION_LINEAGE = 8;
export const MAX_CANCELLED_SESSIONS = 64;
const SESSION_ID = /^[A-Za-z0-9_.:-]{1,160}$/;

/** The driver tools the model is offered (pinned 0.66). Everything else the
 * driver lists is withheld: its browser route (CodeShell's own browser owns web
 * pages), administration and updates, recording, the agent cursor's look (the
 * character is the cursor), session bookkeeping, deprecated tools, opaque
 * scripts (`run_script`), virtual displays and `kill_app`. A tool a future
 * driver adds stays hidden until it is reviewed and listed here. */
const OFFERED_TOOLS = new Set([
  // Reads
  "get_window_state",
  "get_desktop_state",
  "list_apps",
  "list_windows",
  "get_cursor_position",
  "get_screen_size",
  "check_permissions",
  "zoom",
  "verify_state",
  "parse_visual_regions",
  "clipboard_read",
  // Sessions (presentation of the agent's own virtual cursor only)
  "start_session",
  "end_session",
  // Input
  "click",
  "double_click",
  "right_click",
  "type_text",
  "set_value",
  "press_key",
  "hotkey",
  "scroll",
  "drag",
  "move_cursor",
  "run_steps",
  "clipboard_write",
  "launch_app",
  "bring_to_front",
  "invoke_menu",
  "set_window_frame",
]);

/** The proxy requires a specific signed application for each of these tools. */
export const APPLICATION_GRANT_TOOLS = [
  "get_window_state",
  "verify_state",
  "zoom",
  "click",
  "double_click",
  "right_click",
  "type_text",
  "set_value",
  "press_key",
  "hotkey",
  "scroll",
  "drag",
  "move_cursor",
  "run_steps",
  "launch_app",
  "bring_to_front",
  "invoke_menu",
  "set_window_frame",
] as const;
export const REQUIRE_APPLICATION_GRANTS = "CODE_SHELL_CUA_REQUIRE_APP_GRANTS";

const READ_TOOLS = new Set([
  "get_window_state",
  "get_desktop_state",
  "list_apps",
  "list_windows",
  "get_cursor_position",
  "get_screen_size",
  "check_permissions",
  "zoom",
  "verify_state",
  "parse_visual_regions",
  "start_session",
  "end_session",
]);

/** Accessibility or per-process delivery that neither fronts an app nor moves
 * the human's pointer, unless the call asks for foreground delivery. */
const BACKGROUND_TOOLS = new Set([
  "click",
  "double_click",
  "right_click",
  "type_text",
  "set_value",
  "press_key",
  "hotkey",
  "scroll",
  "drag",
  "move_cursor",
]);

/** The driver's own browser route: DevTools control of a bound (possibly
 * signed-in) browser, including page scripts. Refused with browser guidance. */
function isBrowserRoute(name: string): boolean {
  return name.startsWith("browser_") || name === "page" || name === "get_browser_state";
}

/** Neither listed for nor forwarded from the model, whatever the gate state. */
export function isWithheldTool(name: string): boolean {
  return !OFFERED_TOOLS.has(name);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Most steps one `run_steps` batch may carry (the driver's own limit). */
export const MAX_BATCH_STEPS = 64;

/** The `{tool, args}` calls of a `run_steps` batch, in the driver's three step
 * spellings: `{tool, args}`, `{tool, ...args}` and `{<tool>: args}`. A step that
 * is only a `wait_for` / `expect` check has no call. Undefined when the batch
 * cannot be read, so the caller fails closed. */
export function batchSteps(
  args: Record<string, unknown>,
): Array<{ name: string; args: Record<string, unknown> }> | undefined {
  if (!Array.isArray(args.steps) || args.steps.length > MAX_BATCH_STEPS) return undefined;
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  for (const raw of args.steps) {
    const step = object(raw);
    if (!step) return undefined;
    if (typeof step.tool === "string") {
      const { tool, args: nested, wait_for: _w, expect: _e, timeout_ms: _t, ...rest } = step;
      calls.push({ name: tool, args: object(nested) ?? rest });
      continue;
    }
    const named = Object.keys(step).filter(
      (key) => key !== "wait_for" && key !== "expect" && key !== "timeout_ms",
    );
    if (named.length === 0) continue;
    if (named.length !== 1) return undefined;
    const nested = object(step[named[0]!]);
    if (!nested) return undefined;
    calls.push({ name: named[0]!, args: nested });
  }
  return calls;
}

/** A batch runs in the strictest lane of its steps; batch-level delivery
 * defaults and the foreground retry count as foreground. */
function batchLane(args: Record<string, unknown>): InputLane {
  const steps = batchSteps(args);
  if (!steps) return "foreground";
  if (args.foreground_fallback === true) return "foreground";
  let lane: InputLane = "read";
  for (const step of steps) {
    const inherited =
      step.args.delivery_mode === undefined && args.delivery_mode !== undefined
        ? { ...step.args, delivery_mode: args.delivery_mode }
        : step.args;
    if (step.name === "run_steps") return "foreground";
    const stepLane = inputLane(step.name, inherited);
    if (stepLane === "foreground") return "foreground";
    if (stepLane === "background") lane = "background";
  }
  return lane;
}

function windowOf(args: Record<string, unknown>): { pid?: number; windowId?: number } {
  const target = object(args.target);
  const source = target?.kind === "window" ? target : args;
  const id = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
  return { pid: id(source.pid), windowId: id(source.window_id) };
}

/** The window a read is about; input usually follows there. */
export function readTarget(
  name: string,
  args: Record<string, unknown>,
): { pid: number; windowId: number } | undefined {
  const { pid, windowId } = windowOf(args);
  return name === "get_window_state" && pid && windowId ? { pid, windowId } : undefined;
}

/** The app window an input call acts in: its pid, and its window when named.
 * A batch acts where its steps do; steps in several apps have no one target.
 * Undefined for reads, desktop scope and calls that name no pid. */
export function inputTarget(
  name: string,
  args: Record<string, unknown>,
): { pid: number; windowId?: number } | undefined {
  if (inputLane(name, args) === "read") return undefined;
  if (args.scope === "desktop" || object(args.target)?.kind === "desktop") return undefined;
  const own = windowOf(args);
  if (name !== "run_steps") return own.pid ? { pid: own.pid, windowId: own.windowId } : undefined;
  let found: { pid: number; windowId?: number } | undefined;
  for (const step of batchSteps(args) ?? []) {
    if (inputLane(step.name, step.args) === "read") continue;
    const at = windowOf(step.args);
    const pid = at.pid ?? own.pid;
    if (!pid) return undefined;
    const windowId = at.windowId ?? (at.pid ? undefined : own.windowId);
    if (
      found &&
      (found.pid !== pid || (found.windowId ?? windowId) !== (windowId ?? found.windowId))
    )
      return undefined;
    found = { pid, windowId: found?.windowId ?? windowId };
  }
  return found ?? (own.pid ? { pid: own.pid, windowId: own.windowId } : undefined);
}

/** Whole-desktop and clipboard calls: no application to name or to protect. */
const NO_APPLICATION_TOOLS = new Set([
  "clipboard_read",
  "clipboard_write",
  "get_desktop_state",
  "parse_visual_regions",
]);

/** null means OS inventory or cursor metadata; "no-application" still needs a
 * live turn. An input whose application is unknown (undefined) is refused. */
export function applicationTarget(
  name: string,
  args: Record<string, unknown>,
): import("./app-grants.js").ApplicationTarget | "no-application" | null | undefined {
  if (name === "launch_app") {
    if (
      (args.bundle_id !== undefined && args.name !== undefined) ||
      args.additional_arguments !== undefined ||
      args.webkit_inspector_port !== undefined
    )
      return;
    if (typeof args.bundle_id === "string" && args.bundle_id)
      return { kind: "bundle", value: args.bundle_id };
    if (typeof args.name === "string" && args.name) return { kind: "name", value: args.name };
    return;
  }
  if (
    [
      "list_apps",
      "list_windows",
      "get_screen_size",
      "check_permissions",
      "get_cursor_position",
      "start_session",
      "end_session",
    ].includes(name)
  )
    return null;
  if (NO_APPLICATION_TOOLS.has(name)) return "no-application";
  const own = windowOf(args);
  if (
    args.scope === "desktop" ||
    (args.target !== undefined && object(args.target)?.kind !== "window")
  )
    return;
  if (args.pid !== undefined && args.pid !== own.pid) return;
  if (name === "run_steps") {
    const steps = batchSteps(args);
    if (!steps || (!steps.length && !own.pid)) return;
    // Actions and their observations inherit the batch target. If there is no
    // batch default, every action must identify the same process explicitly.
    const pid = own.pid ?? windowOf(steps[0]?.args ?? {}).pid;
    if (!pid) return;
    const matches = (value: unknown): boolean => {
      if (Array.isArray(value)) return value.every(matches);
      const part = object(value);
      if (!part) return true;
      const target = object(part.target);
      return (
        part.app === undefined &&
        part.window === undefined &&
        part.scope !== "desktop" &&
        (!target ||
          (target.kind === "window" && (target.pid === undefined || target.pid === pid))) &&
        (part.pid === undefined || part.pid === pid)
      );
    };
    if (!matches(args) || !matches(args.observe)) return;
    for (const raw of args.steps as Record<string, unknown>[]) {
      if (!matches(raw.wait_for) || !matches(raw.expect) || !matches(raw.observe)) return;
    }
    for (const step of steps) {
      if (
        isWithheldTool(step.name) ||
        [
          "run_steps",
          "launch_app",
          "get_desktop_state",
          "clipboard_write",
          "clipboard_read",
        ].includes(step.name)
      )
        return;
      if (!matches(step.args) || (!own.pid && windowOf(step.args).pid !== pid)) return;
    }
    return { kind: "pid", value: String(pid) };
  }
  return own.pid ? { kind: "pid", value: String(own.pid) } : undefined;
}

/** Unknown tools are treated as foreground input: fail closed, not open. */
export function inputLane(name: string, args: Record<string, unknown>): InputLane {
  if (READ_TOOLS.has(name)) return "read";
  if (name === "run_steps") return batchLane(args);
  // The driver starts it behind everything; coming to the front is asked for later.
  if (name === "launch_app") return "background";
  if (!BACKGROUND_TOOLS.has(name)) return "foreground";
  if (args.delivery_mode === "foreground") return "foreground";
  // Desktop scope drives the real OS pointer rather than a window.
  if (args.scope === "desktop" || object(args.target)?.kind === "desktop") return "foreground";
  return "background";
}

export function gateDecision(
  state: InputGateState | undefined,
  call: { name: string; args: Record<string, unknown>; sessionIds: readonly string[] },
): InputGateDecision {
  const lane = inputLane(call.name, call.args);
  if (isBrowserRoute(call.name)) return { allow: false, lane, reason: "tool-withheld" };
  if (isWithheldTool(call.name)) return { allow: false, lane, reason: "tool-not-offered" };
  // A batch cannot smuggle in a step the model is not offered.
  if (call.name === "run_steps") {
    const hidden = batchSteps(call.args)?.find((step) => isWithheldTool(step.name));
    if (hidden)
      return {
        allow: false,
        lane,
        reason: isBrowserRoute(hidden.name) ? "tool-withheld" : "tool-not-offered",
      };
  }
  if (lane === "read") return { allow: true, lane };
  if (!state) return { allow: false, lane, reason: "host-unavailable" };
  if (call.sessionIds.some((id) => state.cancelledSessions.includes(id)))
    return { allow: false, lane, reason: "session-cancelled" };
  if (state.holdAll) return { allow: false, lane, reason: state.holdAll };
  if (lane === "foreground") {
    if (state.holdForeground) return { allow: false, lane, reason: state.holdForeground };
    if (state.userActive) return { allow: false, lane, reason: "user-active" };
  }
  return { allow: true, lane };
}

/** True only when no hold of any kind applies (used for uninspectable bytes). */
export function gateFullyOpen(state: InputGateState | undefined): boolean {
  return (
    !!state &&
    !state.holdAll &&
    !state.holdForeground &&
    !state.userActive &&
    state.cancelledSessions.length === 0
  );
}

export function parseSessionLineage(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, MAX_SESSION_LINEAGE)
    .filter((id): id is string => typeof id === "string" && SESSION_ID.test(id));
}

/** Env var pinning every call of one proxy process to one Session (external runtimes). */
export const PINNED_SESSION_ENV = "CODE_SHELL_CUA_SESSION_ID";

/** A malformed pin must stop the proxy, never degrade to an unattributed one. */
export function pinnedSessionId(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (!SESSION_ID.test(value)) throw new Error("Invalid pinned Session id for the CUA proxy");
  return value;
}

export function parseInputGateState(value: unknown): InputGateState | undefined {
  const state = object(value);
  if (!state) return;
  if (typeof state.version !== "number" || !Number.isSafeInteger(state.version)) return;
  if (typeof state.userActive !== "boolean") return;
  if (state.holdAll !== undefined && state.holdAll !== "user-stop") return;
  if (state.holdForeground !== undefined && state.holdForeground !== "chat-open") return;
  if (!Array.isArray(state.cancelledSessions)) return;
  const cancelledSessions = state.cancelledSessions
    .slice(0, MAX_CANCELLED_SESSIONS)
    .filter((id): id is string => typeof id === "string" && SESSION_ID.test(id));
  return {
    version: state.version,
    ...(state.appGrants === true ? { appGrants: true as const } : {}),
    userActive: state.userActive,
    cancelledSessions,
    ...(state.holdAll ? { holdAll: "user-stop" as const } : {}),
    ...(state.holdForeground ? { holdForeground: "chat-open" as const } : {}),
    ...(state.noYield === true ? { noYield: true as const } : {}),
    ...(state.companion === true ? { companion: true as const } : {}),
  };
}

const GUIDANCE: Record<InputRefusalReason, string> = {
  "user-stop":
    "The user stopped computer control. Do not retry this or any other computer input. Stop and tell the user what is left unfinished; only the user can resume control.",
  "chat-open":
    'The user is chatting with Mimi, so input that brings an app forward or moves the real pointer is paused. Do not retry it now. Background accessibility input (without delivery_mode:"foreground") is still allowed; otherwise wait and ask the user.',
  "user-active":
    'The user kept using the keyboard or mouse while CodeShell waited for them to pause, so input that brings an app forward or moves the real pointer was refused. Prefer background accessibility input (without delivery_mode:"foreground"). Otherwise continue with steps that do not need it and retry this action once a little later, or ask the user to let you take over.',
  "session-cancelled": "The user cancelled this task. Do not send any further computer input.",
  "target-unresolved":
    'Nothing was sent: CodeShell cannot tell which application this call is for. This is not a permission problem. Read the window with get_window_state, then retry with its pid and window_id together with the new element_token. A run_steps batch must stay in one application: give the batch its pid and window_id, and call launch_app and the clipboard tools on their own. For launch_app pass either bundle_id or name. A whole-desktop target (scope:"desktop" or target.kind:"desktop") is never accepted, even with a pid: leave it out of the call and of every step, and use coordinates from that window\'s own get_window_state screenshot.',
  "turn-ended":
    "The turn this call belongs to has ended or the user stopped it. Do not send further computer calls in it.",
  "app-busy":
    "Another computer call is using this application right now. This is not a permission problem. Wait a few seconds, then retry.",
  "app-unidentified":
    "Nothing was sent: macOS did not identify the target process, which usually means it has quit or its pid changed. This is not a permission setting the user can change. Call list_windows for the current pid and window_id and retry once; if it is refused again, use another window or tell the user this application cannot be identified.",
  "protected-app-denied":
    "Nothing was sent: this is a protected application, and the user was asked and declined to let you control it. Do not try another way into it. Continue with the parts of the task that do not need it, and ask the user to do this step.",
  "protected-app-timed-out":
    "Nothing was sent: this is a protected application, and nobody answered CodeShell's confirmation in time. Do not try another way into it. Continue with the parts of the task that do not need it, and tell the user this step still needs their permission.",
  "protected-app-unanswered":
    "Nothing was sent: this is a protected application, and CodeShell could not get the user's confirmation because no CodeShell window was open to show it. Do not try another way into it. Tell the user to open CodeShell and ask again, or to allow the application in the computer use settings.",
  "host-unavailable":
    "CodeShell's control connection is not available, so nothing was sent. Wait a few seconds and retry once; if it is refused again, report the problem to the user.",
  "tool-withheld":
    "The driver's DevTools browser tools are not offered. To work in the user's own browser (Chrome, Safari, Edge…), use the computer tools on its window: read it with get_window_state, write fields with set_value, press elements with click on their element_token. CodeShell's built-in browser tools are another option when the user does not need their own browser.",
  "tool-not-offered":
    "CodeShell does not offer this computer-use driver tool. Use only the listed computer tools; for several actions in a row use run_steps.",
  "user-in-target":
    "The user has been working in this very window for a long time, so CodeShell held your input and then gave up waiting. Do not retry immediately; ask the user whether you may continue in this window, or work in another window.",
};

/** A local MCP tool result; the request never reaches the driver. */
export function refusalResponse(
  id: string | number,
  decision: Extract<InputGateDecision, { allow: false }>,
): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      isError: true,
      content: [
        {
          type: "text",
          text: `computer_input_refused (${decision.reason}). ${GUIDANCE[decision.reason]}`,
        },
      ],
      structuredContent: {
        code: "computer_input_refused",
        reason: decision.reason,
        lane: decision.lane,
      },
    },
  };
}

/** Why a call that was already with the driver ended without the driver's answer. */
export type InterruptionReason =
  | "user-stop"
  | "session-cancelled"
  | "permission-withdrawn"
  | "timed-out"
  | "connection-lost"
  | "unreadable-answer";

const OVER = " Do not send any further computer input; tell the user what is left unfinished.";
const VERIFY =
  " Read the window with get_window_state and verify whether it already succeeded before retrying. Never blindly repeat a click, key press, submission or message.";
const INTERRUPTIONS: Record<InterruptionReason, { cause: string; next: string }> = {
  "user-stop": { cause: "The user stopped computer control during this call.", next: OVER },
  "session-cancelled": { cause: "The user cancelled this task during this call.", next: OVER },
  "permission-withdrawn": {
    cause: "The user took back the permission to control this application during this call.",
    next: " Do not try another way into it. Continue with the parts of the task that do not need it.",
  },
  "timed-out": { cause: "The driver did not finish this call in time.", next: VERIFY },
  "connection-lost": {
    cause: "The connection to the driver was lost during this call.",
    next: VERIFY,
  },
  "unreadable-answer": { cause: "The driver's answer was too large to read.", next: VERIFY },
};

/** The answer to a call the driver had, and gave no answer to. What an input
 * did until then is unknown, and its caller must not take it for undone. */
export function interruptionResponse(
  id: string | number,
  lane: InputLane,
  reason: InterruptionReason,
): Record<string, unknown> {
  const { cause, next } = INTERRUPTIONS[reason];
  const text =
    lane !== "read"
      ? `The action's outcome is unknown: some or all of it may have happened.${next}`
      : reason === "unreadable-answer"
        ? "Ask for less, for example with include_screenshot:false, query or max_elements."
        : "It only reads, so nothing was changed and it can be repeated.";
  return {
    jsonrpc: "2.0",
    id,
    result: {
      isError: true,
      content: [{ type: "text", text: `computer_call_interrupted (${reason}). ${cause} ${text}` }],
      structuredContent: { code: "computer_call_interrupted", reason, lane },
    },
  };
}

/** Input strategy appended to the model-facing tool descriptions. */
export const INPUT_POLICY_NOTES: Readonly<Record<string, string>> = {
  launch_app:
    "CodeShell policy: opens the application in front with a window, and answers with that window; background:true keeps it behind. Read the window next, without listing windows again. Leave creates_new_application_instance out unless the user wants a second copy. urls may hold only web links (http, https) and the full paths of folders and documents.",
  bring_to_front:
    "CodeShell policy: an application without a window gets one, as a click in the Dock would.",
  list_windows:
    "Start here for the user’s Chrome. Pick an existing window by its title, pid and window_id. Inspect its tab strip before navigating.",
  get_window_state:
    'For local Chrome, pass browser_tab_search with a relevant title fragment (empty to list). Reuse a matching tab and verify its page. For named controls, start with include_screenshot:false. Request pixels for canvas or other visually identified targets. Use since:"latest" when re-reading the same window after input. For known actions in this window, discover run_steps and include the final observation.',
  get_desktop_state:
    "CodeShell policy: for looking only. Its coordinates cannot be used to act; find the window with list_windows and read it with get_window_state first.",
  move_cursor:
    'CodeShell policy: this only sends CodeShell\'s on-screen character to a point, to show the user where you are looking. The app receives no pointer movement, so nothing hovers or opens; it is never needed before a click. Name the window with target {kind:"window", pid, window_id}; x and y are pixels of its get_window_state screenshot.',
  set_value:
    "CodeShell policy: prefer this for text fields. Send the whole value at once (Unicode and indentation are preserved), then verify the field with get_window_state or a run_steps final observation. If it differs, report the difference.",
  type_text:
    "CodeShell policy: use set_value for whole-field replacement. For visible typing or per-key search, send the whole string in one background type_text call to the observed element_token with a positive delay_ms (1–200). The delay paces key events; accessibility insertion can still write the whole string at once. Verify the field and any search suggestions before continuing; never loop over characters.",
  press_key:
    "CodeShell policy: for shortcuts and navigation keys only, never to type text character by character.",
  hotkey: "CodeShell policy: for shortcuts only, never to type text.",
  click:
    'CodeShell policy: use background delivery by default. For a web link, click the link element itself, not the text or image inside it. For multiple known clicks in one window, send the observed targets together in run_steps. Use delivery_mode:"foreground" only after background_occluded or background_unavailable, and tell the user.',
  drag: 'CodeShell policy: use delivery_mode:"foreground" only after background_unavailable, and tell the user.',
  run_steps:
    "CodeShell policy: combine a known action and its verification, or several already-known actions, in one call. Use pid and window_id from list_windows to bind the batch. Pass observe:{} instead of a separate get_window_state; add include_screenshot only when you must see pixels. Leave foreground_fallback off unless a step was refused as background_unavailable, and tell the user before retrying in the foreground. In wait_for and expect, give a role only as the last observation showed it, or leave it out: a role that never matches is waited for until the timeout.",
};

/** Appended to every tool whose whole-desktop target is taken out of its schema. */
export const WINDOW_TARGET_NOTE =
  "CodeShell policy: act in one window, named by pid and window_id. The whole-desktop target described above is not available, so the user's real pointer never moves; coordinates come from that window's get_window_state screenshot.";

export const REFUSAL_POLICY_NOTE =
  "If any computer tool returns computer_input_refused, follow its guidance; retry only when it says so.";
