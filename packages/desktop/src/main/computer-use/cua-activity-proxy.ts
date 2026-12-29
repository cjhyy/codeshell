/** MCP stdio gate and observer for the embedded driver.
 *
 * Execution: every tools/call is checked against the host-owned input gate at
 * dispatch time. A refused call never reaches the driver; the caller receives a
 * local MCP error. Accepted bytes are forwarded unchanged, except that this
 * proxy removes its own Session-lineage `_meta` key, gives a window-state read
 * without a walk budget the default one, and names the files an application is
 * launched with by the path it checked.
 *
 * Perception: a window state whose web area is still empty (the page's
 * accessibility tree did not exist yet) is read once more, privately, and the
 * second answer replaces the first. Read path only; input is never repeated.
 *
 * Presentation: a screen capture waits for hiding; a click or edit with a
 * known target gives the character a bounded opportunity to show that target.
 *
 * Build as a separate Node entry; it owns only the MCP client, never the daemon. */
import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { appHost, keyIdleMs } from "./app-host.js";
import { describedApp, loadAppProfiles, withAppNotes } from "./app-profiles.js";
import { translatedPoint, translatedSteps, windowTranslation } from "./companion-layout.js";
import { CUA_DRIVER_ENV } from "./driver-env.js";
import { DriverLink, driverSettled } from "./driver-link.js";
import {
  browserTabRequest,
  browserTabResponse,
  modelFacingResponse,
  sparseWebArea,
  withGeometry,
  withReadBudget,
  type GeometryPath,
} from "./web-perception.js";
import {
  CuaActivityTracker,
  hasInputTargetCue,
  MAX_ACTIVITY_LINE_BYTES,
  targetCueTimeoutMs,
  type CuaActivityEvent,
} from "./cua-activity.js";
import {
  callDriverSide,
  CompanionWindowTracker,
  holdWhileUserActive,
  holdWhileUserInTarget,
  parseDriverWindows,
  type WindowTarget,
} from "./companion-window-tracker.js";
import type { CompanionNotice } from "./cua-activity-server.js";
import { CuaNativeCursorBridge } from "./cua-native-cursor.js";
import {
  cursorAnswer,
  isCursorMove,
  declaredStepPause,
  pacedBatch,
  withCursorNote,
  withoutCursorSteps,
} from "./batch-request.js";
import { hiddenWorkNote } from "./hidden-work-note.js";
import { LAUNCH_CONTENT_NOTE, launchContent } from "./launch-content.js";
import {
  launchPlace,
  launchRequest,
  launchSchema,
  showApp,
  waitForTypingPause,
  type Launch,
} from "./launched-app.js";
import { pacedTyping } from "./paced-typing.js";
import { PERFORM_TOOL, performAnswer, performTool, requestedActs } from "./perform-tool.js";
import { RequestQueue } from "./request-queue.js";
import { OpenCalls } from "./open-calls.js";
import { SnapshotTargets } from "./snapshot-targets.js";
import { cuaWireParts, line, write, type WirePart } from "./wire-parts.js";
import { ChromeWindowRecovery } from "./chrome-window-recovery.js";
import {
  applicationTarget,
  gateDecision,
  gateFullyOpen,
  INPUT_POLICY_NOTES,
  WINDOW_TARGET_NOTE,
  inputLane,
  inputTarget,
  isWithheldTool,
  parseInputGateState,
  parseSessionLineage,
  PINNED_SESSION_ENV,
  pinnedSessionId,
  readTarget,
  REFUSAL_POLICY_NOTE,
  REQUIRE_APPLICATION_GRANTS,
  refusalResponse,
  SESSION_META_KEY,
  type InputGateState,
  type InputLane,
  type InputRefusalReason,
  interruptionResponse,
  type InterruptionReason,
} from "./input-gate-policy.js";

// Core's skipCurrentDirectoryForPrograms(), written out: this process ships without its packages.
if (process.platform === "win32") process.env.NoDefaultCurrentDirectoryInExePath = "1";
const ACK_TIMEOUT_MS = 180;
const GATE_WAIT_MS = 1_000;
/** The host resolves an application within this, unless it says it is asking a person. */
const AUTHORIZE_TIMEOUT_MS = 60_000;
/** How long an application waits for the user to stop typing before it comes to the front. */
const FRONT_HOLD_MS = 5_000;
const RECONNECT_MS = 250;
const MAX_HOST_LINE_BYTES = 64 * 1024;
const MAX_ACKS = 256;
/** Input to the window the user is working in waits at most this long. MCP
 * clients outside CodeShell may time a call out sooner, so theirs is shorter. */
export const HOLD_MAX_MS = 120_000;
export const EXTERNAL_HOLD_MAX_MS = 45_000;
/** Longer than anything the driver allows itself: 60 s for a batch, 100 s for
 * typing. Shorter than its child waits for the daemon (150 s). */
const CALL_MAX_MS = 140_000;
/** MCP clients give a call up after a minute without news of it. */
const PROGRESS_MS = 5_000;
/** How long a call may take to end once it is cancelled. A batch goes on to its
 * next step meanwhile; a read harms nobody. */
const cancelGraceMs = ({ call, lane }: Turn) =>
  lane === "read" ? 3_000 : call?.name === "run_steps" ? 100 : 500;

/** The limits a test shortens. */
export interface CuaProxyLimits {
  holdMs: number;
  callMs: number;
  progressMs: number;
}

/** Private, authenticated link to Desktop main: activity out, gate state in. */
export class CuaActivityChannel {
  private socket?: Socket;
  private connecting?: Promise<Socket | undefined>;
  private closed = false;
  private buffer = "";
  private gateState?: InputGateState;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private readonly gateWaiters = new Set<() => void>();
  private readonly acknowledgements = new Map<
    string,
    (ok: boolean, reason?: InputRefusalReason) => void
  >();
  private readonly waiting = new Map<string, () => void>();
  /** Allowed calls whose application the user has closed again since. */
  private readonly revoked = new Set<string>();
  /** The gate moved, or a call lost its permission. */
  onChange?: () => void;

  constructor(
    private readonly path: string | undefined,
    private readonly token: string | undefined,
    private readonly timeoutMs = ACK_TIMEOUT_MS,
    private readonly authorizeTimeoutMs = AUTHORIZE_TIMEOUT_MS,
  ) {}

  /** The current host gate, or undefined while the host is unreachable. */
  gate(): InputGateState | undefined {
    return this.socket && !this.socket.destroyed ? this.gateState : undefined;
  }

  /** Bounded wait for the host's first gate push after (re)connecting. */
  async waitForGate(timeoutMs = GATE_WAIT_MS): Promise<InputGateState | undefined> {
    const current = this.gate();
    if (current || this.closed || !this.usable()) return current;
    const deadline = Date.now() + timeoutMs;
    await this.connect();
    const remaining = deadline - Date.now();
    if (!this.gate() && remaining > 0) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          this.gateWaiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, remaining);
        this.gateWaiters.add(done);
      });
    }
    return this.gate();
  }

  /** Fire-and-forget presentation event. Never awaited on the input path. */
  async post(event: CuaActivityEvent): Promise<void> {
    const line = this.line(event);
    if (!line) return;
    const socket = await this.connect();
    if (socket && !socket.destroyed) socket.write(line);
  }

  /** Gate or window fact for the character. Fire-and-forget. */
  async notice(notice: CompanionNotice): Promise<void> {
    if (this.closed || !this.usable()) return;
    const line = `${JSON.stringify({ token: this.token, type: "notice", notice })}\n`;
    if (Buffer.byteLength(line) > MAX_ACTIVITY_LINE_BYTES) return;
    const socket = await this.connect();
    if (socket && !socket.destroyed) socket.write(line);
  }

  /** The host can acknowledge hiding for capture or painting a known target. */
  async send(event: CuaActivityEvent, timeoutMs = this.timeoutMs): Promise<boolean> {
    const line = this.line(event);
    if (!line || this.acknowledgements.size >= MAX_ACKS) return false;
    const deadline = Date.now() + Math.max(1, timeoutMs);
    const socket = await this.connect();
    if (!socket || socket.destroyed || Date.now() >= deadline) return false;
    return new Promise<boolean>((resolve) => {
      const key = `${event.id}:${event.phase}`;
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.acknowledgements.delete(key);
        resolve(ok);
      };
      // A late ACK only costs presentation. The connection also carries the
      // input gate, so it is kept rather than destroyed on timeout.
      const timer = setTimeout(() => finish(false), Math.max(1, deadline - Date.now()));
      this.acknowledgements.set(key, finish);
      socket.write(line, (error) => {
        if (error) finish(false);
      });
    });
  }

  async authorize(
    id: string,
    target: Exclude<ReturnType<typeof applicationTarget>, null | undefined>,
    session: string,
    action?: string,
    /** The host is asking a person; its answer has the host's own deadline. */
    onWaiting?: () => void,
  ): Promise<(() => boolean) | InputRefusalReason> {
    const socket = this.socket;
    if (!socket || socket.destroyed || !this.gate()?.appGrants) return "host-unavailable";
    const stillAllowed = () =>
      this.socket === socket && !socket.destroyed && !!this.gate()?.appGrants;
    return new Promise((resolve) => {
      const key = id + ":authorize";
      const finish = (ok: boolean, reason?: InputRefusalReason) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        this.acknowledgements.delete(key);
        resolve(ok && stillAllowed() ? stillAllowed : (reason ?? "host-unavailable"));
      };
      const timer = setTimeout(() => {
        socket.destroy();
        finish(false);
      }, this.authorizeTimeoutMs);
      this.waiting.set(id, () => {
        clearTimeout(timer);
        onWaiting?.();
      });
      this.acknowledgements.set(key, finish);
      socket.write(
        JSON.stringify({
          token: this.token,
          type: "application",
          id,
          ...(target === "no-application" ? {} : { target }),
          session,
          ...(action ? { action } : {}),
        }) + "\n",
        (error) => {
          if (error) finish(false);
        },
      );
    });
  }
  /** Whether the user took back the permission the call `id` was given. */
  isRevoked(id: string): boolean {
    return this.revoked.has(id);
  }
  /** The driver goes on with an input it was told to end; the host can end it. */
  driverStuck(): void {
    if (this.socket && !this.socket.destroyed)
      this.socket.write(JSON.stringify({ token: this.token, type: "driverStuck" }) + "\n");
  }
  releaseApp(id: string): void {
    this.revoked.delete(id);
    if (this.socket && !this.socket.destroyed)
      this.socket.write(JSON.stringify({ token: this.token, type: "releaseApp", id }) + "\n");
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    this.socket?.destroy();
    this.gateState = undefined;
    for (const finish of this.acknowledgements.values()) finish(false);
    this.acknowledgements.clear();
    for (const wake of this.gateWaiters) wake();
  }

  private usable(): boolean {
    return !!this.path && !!this.token && this.token.length <= 512;
  }

  private line(event: CuaActivityEvent): string | undefined {
    if (this.closed || !this.usable()) return;
    const line = `${JSON.stringify({ token: this.token, ...event })}\n`;
    return Buffer.byteLength(line) > MAX_ACTIVITY_LINE_BYTES ? undefined : line;
  }

  connect(): Promise<Socket | undefined> {
    if (this.closed || !this.usable()) return Promise.resolve(undefined);
    if (this.socket && !this.socket.destroyed && !this.socket.connecting)
      return Promise.resolve(this.socket);
    if (this.connecting) return this.connecting;
    const pending = new Promise<Socket | undefined>((resolve) => {
      const socket = createConnection(this.path!);
      this.socket = socket;
      this.buffer = "";
      this.gateState = undefined;
      let settled = false;
      const finish = (value?: Socket): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(
        () => {
          finish();
          socket.destroy();
        },
        Math.min(ACK_TIMEOUT_MS, Math.max(1, this.timeoutMs)),
      );
      socket.once("connect", () => {
        // Authenticate first; the host answers with the current gate state.
        socket.write(`${JSON.stringify({ token: this.token, type: "hello" })}\n`);
        finish(socket);
      });
      socket.on("error", () => {
        finish();
        socket.destroy();
      });
      socket.on("close", () => {
        finish();
        if (this.socket !== socket) return;
        this.socket = undefined;
        this.buffer = "";
        this.gateState = undefined;
        for (const acknowledge of this.acknowledgements.values()) acknowledge(false);
        this.acknowledgements.clear();
        // Keep the gate current without waiting for the next input call.
        if (!this.closed) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = setTimeout(() => void this.connect(), RECONNECT_MS);
          this.reconnectTimer.unref?.();
        }
      });
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        this.buffer += chunk;
        if (Buffer.byteLength(this.buffer) > MAX_HOST_LINE_BYTES * 2) {
          socket.destroy();
          return;
        }
        let newline: number;
        while ((newline = this.buffer.indexOf("\n")) >= 0) {
          const line = this.buffer.slice(0, newline);
          this.buffer = this.buffer.slice(newline + 1);
          if (Buffer.byteLength(line) > MAX_HOST_LINE_BYTES) {
            socket.destroy();
            return;
          }
          try {
            const message = JSON.parse(line);
            if (message?.type === "gate") {
              const next = parseInputGateState(message.gate);
              if (!next) {
                socket.destroy();
                return;
              }
              if (!this.gateState || next.version >= this.gateState.version) this.gateState = next;
              for (const wake of [...this.gateWaiters]) wake();
              this.onChange?.();
            } else if (message?.phase === "authorizeWaiting") {
              this.waiting.get(message.id)?.();
            } else if (message?.phase === "revoked") {
              this.revoked.add(message.id);
              this.onChange?.();
            } else if (
              typeof message?.id === "string" &&
              (message.phase === "authorize" ||
                message.phase === "start" ||
                message.phase === "update" ||
                message.phase === "end")
            ) {
              this.acknowledgements.get(`${message.id}:${message.phase}`)?.(
                message.ok === true,
                message.reason,
              );
            }
          } catch {
            socket.destroy();
            return;
          }
        }
      });
    });
    this.connecting = pending.finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }
}

type AuthorizationAnswer = Awaited<ReturnType<CuaActivityChannel["authorize"]>>;

/** One request in the queue. */
interface QueuedRequest extends WirePart {
  /** Set once a person has answered for it. */
  resumed?: { id: string; answer: AuthorizationAnswer };
  /** Set once it waits for the user to pause: until when it may. */
  waitUntil?: number;
}

/** The request the driver is working on. */
interface Turn {
  id: string | number;
  /** Undefined for protocol traffic such as `tools/list`. */
  call?: ToolCall;
  lane: InputLane;
  /** Why it was told to end before it was done. */
  ending?: InterruptionReason;
  /** The driver has done its part; what is left is done here. */
  answered?: boolean;
  timer: ReturnType<typeof setTimeout>;
}

function parsed(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
}

export function parseCuaActivityProxyArgs(args: readonly string[]): {
  driver: string;
  socket: string;
} {
  if (
    args.length !== 4 ||
    args[0] !== "--driver" ||
    args[2] !== "--socket" ||
    !args[1] ||
    !args[3]
  ) {
    throw new Error("Expected --driver <executable> --socket <private socket>");
  }
  return { driver: args[1], socket: args[3] };
}

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function requestId(value: unknown): string | number | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  return undefined;
}

interface ToolCall {
  id: string | number;
  name: string;
  args: JsonRecord;
  sessionIds: string[];
  /** Where the client wants progress of this call, when it asked for it. */
  progressToken?: string | number;
  /** Original message without this proxy's private `_meta` key, when present. */
  stripped?: JsonRecord;
  /** The user is not typing: their moving mouse does not keep a window back. */
  frontable?: boolean;
}

/** Recognise a JSON-RPC tools/call and peel off the caller's Session lineage. */
export function toolCall(message: unknown): ToolCall | undefined {
  const request = record(message);
  const params = record(request?.params);
  const id = requestId(request?.id);
  if (request?.method !== "tools/call" || id === undefined || typeof params?.name !== "string")
    return;
  const meta = record(params._meta);
  const sessionIds = parseSessionLineage(meta?.[SESSION_META_KEY]);
  let stripped: JsonRecord | undefined;
  if (meta && SESSION_META_KEY in meta) {
    const { [SESSION_META_KEY]: _lineage, ...restMeta } = meta;
    const { _meta: _old, ...restParams } = params;
    stripped = {
      ...request,
      params: Object.keys(restMeta).length ? { ...restParams, _meta: restMeta } : restParams,
    };
  }
  const progressToken = requestId(meta?.progressToken);
  return {
    id,
    name: params.name,
    args: record(params.arguments) ?? {},
    sessionIds,
    ...(progressToken !== undefined ? { progressToken } : {}),
    stripped,
  };
}

/**
 * Native workers attach the calling Session lineage to each request. An external
 * CLI does not, so its proxy is spawned for exactly one Session and stamps that
 * identity itself, replacing anything the caller sent: the Session's Stop and
 * its activity then apply to it exactly as they do to a native Session.
 */
export function pinSessionLineage(message: unknown, sessionId: string | undefined): unknown {
  const request = record(message);
  const params = record(request?.params);
  if (!sessionId || !request || request.method !== "tools/call" || !params) return message;
  return {
    ...request,
    params: { ...params, _meta: { ...record(params._meta), [SESSION_META_KEY]: [sessionId] } },
  };
}

/** Every action belongs to one application, so the driver's whole-desktop
 * target is always refused; do not offer it. Undefined when there is none. */
function windowOnly(schema: JsonRecord | undefined): JsonRecord | undefined {
  const properties = record(schema?.properties);
  const scope = record(properties?.scope);
  const target = record(properties?.target);
  const parts = record(target?.properties);
  const kind = record(parts?.kind);
  const desktop = (part: JsonRecord | undefined) =>
    Array.isArray(part?.enum) && part.enum.includes("desktop");
  if (!schema || (!desktop(scope) && !desktop(kind))) return;
  const { scope: _scope, target: _target, ...rest } = properties!;
  const { display_id: _display, ...windowParts } = parts ?? {};
  return {
    ...schema,
    properties: {
      ...rest,
      ...(scope && !desktop(scope) && { scope }),
      ...(target && {
        target: desktop(kind)
          ? {
              ...target,
              description: 'The exact window: kind "window" with its pid and window_id.',
              properties: { ...windowParts, kind: { ...kind, enum: ["window"] } },
            }
          : target,
      }),
    },
  };
}

/** Drop withheld tools and append the CodeShell input strategy to the
 * model-facing tool descriptions. */
export function annotateToolList(message: unknown): JsonRecord | undefined {
  const response = record(message);
  const result = record(response?.result);
  if (!response || !result || !Array.isArray(result.tools)) return;
  const offered = result.tools.filter((tool) => {
    const name = record(tool)?.name;
    return typeof name !== "string" || !isWithheldTool(name);
  });
  let changed = offered.length !== result.tools.length;
  const tools = offered.map((tool) => {
    const item = record(tool);
    if (!item || typeof item.name !== "string") return tool;
    const name = item.name;
    const note = INPUT_POLICY_NOTES[name];
    const base = typeof item.description === "string" ? item.description : name;
    if (base.includes(REFUSAL_POLICY_NOTE)) return item;
    changed = true;
    const windowed = windowOnly(record(item.inputSchema));
    const schema = windowed ?? record(item.inputSchema);
    return {
      ...item,
      ...(windowed && { inputSchema: windowed }),
      ...(name === "launch_app" && schema && { inputSchema: launchSchema(schema) }),
      ...(name === "get_window_state" &&
        schema && {
          inputSchema: {
            ...schema,
            properties: {
              ...record(schema.properties),
              browser_tab_search: {
                type: "string",
                description:
                  "Read only the Chromium tab strip in this pid and window_id. Case-insensitive title substring, or an empty string to list tabs. Returns selected state and current element tokens. Overrides page-read options.",
              },
            },
          },
        }),
      // The stock 0.66 set_value description refers to an unregistered tool.
      description: [
        name === "set_value"
          ? base.replace(
              " For free-form text in web inputs use `type_text_chars`: WebKit ignores AXValue writes.",
              "",
            )
          : base,
        windowed && WINDOW_TARGET_NOTE,
        note,
        REFUSAL_POLICY_NOTE,
      ]
        .filter(Boolean)
        .join("\n\n"),
    };
  });
  if (result.tools.some((tool) => record(tool)?.name === "get_window_state")) {
    tools.push(performTool);
    changed = true;
  }
  return changed ? { ...response, result: { ...result, tools } } : undefined;
}

export async function runCuaActivityProxy(
  args = process.argv.slice(2),
  shorter: Partial<CuaProxyLimits> = {},
): Promise<number> {
  const { driver, socket } = parseCuaActivityProxyArgs(args);
  const requiresAppGrants = process.env[REQUIRE_APPLICATION_GRANTS] === "1";
  const pinnedSession = pinnedSessionId(process.env[PINNED_SESSION_ENV]);
  const limits: CuaProxyLimits = {
    holdMs: pinnedSession === undefined ? HOLD_MAX_MS : EXTERNAL_HOLD_MAX_MS,
    callMs: CALL_MAX_MS,
    progressMs: PROGRESS_MS,
    ...shorter,
  };
  const tracker = new CuaActivityTracker(randomUUID());
  const channel = new CuaActivityChannel(
    process.env.CODE_SHELL_CUA_ACTIVITY_SOCKET,
    process.env.CODE_SHELL_CUA_ACTIVITY_TOKEN,
  );
  void channel.connect();
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...CUA_DRIVER_ENV };
  delete childEnv.CODE_SHELL_CUA_ACTIVITY_SOCKET;
  delete childEnv.CODE_SHELL_CUA_ACTIVITY_TOKEN;
  delete childEnv.CODE_SHELL_CUA_APP_PROFILES;
  delete childEnv[PINNED_SESSION_ENV];
  const profiles = loadAppProfiles(process.env.CODE_SHELL_CUA_APP_PROFILES, (file, reason) =>
    process.stderr.write(`CUA app profile ${file} skipped: ${reason}\n`),
  );
  const tabSearches = new Map<string | number, string>();
  let snapshots = new SnapshotTargets();
  let chromeRecovery = new ChromeWindowRecovery();
  // App notes reach the model once per Session root and app, on the result of
  // the call that first describes that app. Bounded; content-free keys only.
  const noteRequests = new Map<string | number, string>();
  const appByPid = new Map<number, string>();
  const noted = new Set<string>();
  // Calls whose answer may say that the user cannot see the window: once per
  // Session and app, so a window the user covers later is not brought back.
  const sightRequests = new Map<string | number, { key: string; target: WindowTarget }>();
  const sightTold = new Set<string>();
  const launches = new Map<string | number, { launch: Launch; call: ToolCall }>();
  // One turn is in flight at a time, so at most one private re-read is too.
  const rereads = new Map<string | number, Record<string, unknown>>();
  // Reads this proxy widened to carry element frames (see withGeometry).
  const geometryPaths = new Map<string | number, GeometryPath>();
  /** Between the steps of a batch, once the driver said that it takes one. */
  let stepPauseMs = 0;
  // Steps of a batch that only the character makes (see withoutCursorSteps).
  const cursorMoves = new Map<string | number, number[]>();
  // Native Sessions put structuredContent into the model's context next to the
  // text; external CLIs may read only one of them, so they get the original.
  const dedupeTree = pinnedSession === undefined;
  let reread: { id: unknown; privateId: string; first: Record<string, unknown> } | undefined;
  let rereadSequence = 0;
  const remember = <K, V>(map: Map<K, V> | Set<K>, limit: number) => {
    while (map.size > limit) map.delete(map.keys().next().value!);
  };
  const link = new DriverLink(driver, socket, childEnv);
  const calls = new OpenCalls(
    (notice) => void write(process.stdout, line(notice)).catch(() => {}),
    limits.progressMs,
  );
  /** Answers a request from here, unless its client gave it up. */
  const reply = async (answer: JsonRecord): Promise<void> => {
    if (calls.end(answer.id as string | number)) await write(process.stdout, line(answer));
  };
  // Keep target cues ordered with the preceding action's final position.
  let emitting = Promise.resolve();
  const enqueue = (work: () => Promise<unknown> | unknown): void => {
    emitting = emitting.then(work).then(
      () => {},
      () => {},
    );
  };
  const cursor = new CuaNativeCursorBridge({
    socketPath: socket,
    childPid: link.pid,
    sendMcp: (bytes) => link.send(bytes),
    emit: async (event) => enqueue(() => channel.post(event)),
    emitFinal: (event) => channel.post(event),
  });
  // Where the windows being worked in are; read-only, over the side connection.
  const windows = new CompanionWindowTracker({
    // The cursor bootstrap may be unavailable without the overlay; the read
    // then goes without a transport identity, and fails closed to "unknown".
    query: async (scope) =>
      parseDriverWindows(
        await callDriverSide(
          socket,
          cursor.session,
          "list_windows",
          scope === "screen" ? { on_screen_only: true } : {},
        ),
      ),
    onChange: (change) =>
      enqueue(() =>
        channel.notice({
          kind: "window",
          pid: change.pid,
          windowId: change.windowId,
          visibility: change.visibility,
          ...(change.frame ? { frame: change.frame } : {}),
        }),
      ),
  });
  const updateCueVisibility = async (event: CuaActivityEvent, inputStartedAt: number) => {
    if (event.pid === undefined || event.windowId === undefined) return;
    const target = { pid: event.pid, windowId: event.windowId };
    const refresh = event.action !== "scroll" && hasInputTargetCue(event);
    const change = refresh
      ? await windows.inputVisibility(target, inputStartedAt)
      : windows.visibility(target);
    const visibility = change?.visibility;
    event.visibility = visibility === "hidden" || visibility === "closed" ? visibility : undefined;
    // The window may have moved since the agent observed this control, before
    // the start event reached the host. Only a translation preserves its layout.
    if (change?.frame && (refresh || !event.window)) {
      const delta = windowTranslation(event.window, change.frame);
      event.target = translatedPoint(event.target, delta);
      event.avoidRect = translatedPoint(event.avoidRect, delta);
      if (event.steps) event.steps = translatedSteps(event.steps, delta);
      event.window = change.frame;
    }
  };
  /** Whether the user is in the way: in the window an input is for, or for
   * foreground input at the computer at all. Looks once, or waits for a pause. */
  const userBusy = async (
    call: ToolCall,
    target: WindowTarget | undefined,
    wait?: { until: number; over(): boolean },
  ): Promise<"user-in-target" | "user-active" | undefined> => {
    const options = () => ({
      sessionIds: call.sessionIds,
      gate: () => (wait?.over() ? undefined : channel.gate()),
      limitMs: wait ? wait.until - Date.now() : 0,
      notice: (notice: CompanionNotice) => {
        if (wait) enqueue(() => channel.notice(notice));
      },
    });
    const list = (maxAgeMs: number) => windows.windows(maxAgeMs);
    if (target && !(await holdWhileUserInTarget({ ...options(), target, windows: list })))
      return "user-in-target";
    if (inputLane(call.name, call.args) !== "foreground") return undefined;
    const { limitMs, ...rest } = options();
    if (call.name === "bring_to_front")
      call.frontable = await waitForTypingPause({
        ...rest,
        limitMs: Math.min(limitMs, FRONT_HOLD_MS),
        keyIdleMs,
      });
    const free =
      call.frontable ??
      (await holdWhileUserActive({ ...rest, limitMs, ...(target ? { target } : {}) }));
    return free ? undefined : "user-active";
  };
  const decide = (call: ToolCall) => {
    const gate = channel.gate();
    return gateDecision(gate && call.frontable ? { ...gate, userActive: false } : gate, call);
  };
  const apps = appHost(socket, () => cursor.session);
  const showCalledApp = async (
    { launch, call }: { launch: Launch; call: ToolCall },
    answer: JsonRecord,
  ) => {
    const stopped = () => !!turn?.ending || !decide(call).allow;
    const shown = await showApp(answer, launch, {
      ...apps,
      stopped,
      place: async () => {
        const front: ToolCall = { ...call, name: "bring_to_front" };
        await userBusy(front, undefined, { until: Date.now() + FRONT_HOLD_MS, over: stopped });
        return stopped() ? undefined : launchPlace(decide(front));
      },
    });
    const window = shown?.window;
    if (window) {
      windows.watch({ pid: window.pid, windowId: window.window_id });
      if (shown.front) sightTold.add(`${call.sessionIds.at(-1) ?? ""}\u0000${window.pid}`);
      // Something to go to before the first control is known.
      const visit = {
        id: randomUUID(),
        action: "working" as const,
        capture: false,
        lane: "background" as const,
        ...(call.sessionIds.length && { sessionId: call.sessionIds.at(-1) }),
      };
      enqueue(async () => {
        await channel.post({
          ...visit,
          phase: "start",
          pid: window.pid,
          windowId: window.window_id,
          ...(window.bounds && { window: window.bounds }),
        });
        await channel.post({ ...visit, phase: "end" });
      });
    }
    return shown?.response;
  };
  const delivered = new Set<string>();
  const toolLists = new Set<string | number>();
  let observing = true;
  /** The driver takes one request at a time; this is it. */
  let turn: Turn | undefined;
  let turnDone = Promise.resolve();
  let completeTurn: (() => void) | undefined;
  let appOperation: { id: string; stillAllowed(): boolean } | undefined;
  /** Requests a person is being asked about, by authorization id. */
  const asked = new Map<string, string | number>();
  /** Has the driver end the request it is working on. One that goes on loses
   * its connection: then no step follows that has not begun (see DriverLink). */
  const interrupt = (reason: InterruptionReason): void => {
    const at = turn;
    if (!at || at.ending) return;
    at.ending = reason;
    if (at.answered) return;
    clearTimeout(at.timer);
    at.timer = setTimeout(() => link.drop(), cancelGraceMs(at));
    const requestId = reread?.privateId ?? at.id;
    const method = "notifications/cancelled";
    void link.send(line({ jsonrpc: "2.0", method, params: { requestId } }));
  };
  channel.onChange = () => {
    if (!turn?.call || turn.lane === "read") return;
    const decision = gateDecision(channel.gate(), turn.call);
    const reason = decision.allow ? undefined : decision.reason;
    if (reason === "user-stop" || reason === "session-cancelled") interrupt(reason);
    else if (appOperation && channel.isRevoked(appOperation.id)) interrupt("permission-withdrawn");
  };
  // Heard on arrival, ahead of everything queued: a client that gives a request
  // up, or exits, also takes back the question a person is asked about it.
  const requests = new RequestQueue<QueuedRequest>(cuaWireParts(process.stdin), (part) => {
    if (!part) {
      for (const [id, request] of asked) if (calls.end(request)) channel.releaseApp(id);
      return;
    }
    const message = part.inspect ? record(parsed(part.bytes)) : undefined;
    const params = record(message?.params);
    const arrived = requestId(message?.id);
    if (message && arrived !== undefined && !("result" in message || "error" in message))
      calls.begin(arrived, requestId(record(params?._meta)?.progressToken));
    const gone = requestId(params?.requestId);
    if (message?.method !== "notifications/cancelled" || gone === undefined) return;
    calls.end(gone);
    if (turn?.id === gone) interrupt("session-cancelled");
    for (const [id, request] of asked) if (request === gone) channel.releaseApp(id);
    const dropped = requests.drop(
      (waiting) => waiting.inspect && toolCall(parsed(waiting.bytes))?.id === gone,
    );
    for (const { resumed } of dropped) if (resumed) channel.releaseApp(resumed.id);
  });
  /** Ask the host for one application. While a person decides, the client is
   * told so and the call is parked; it comes back through `requests`. */
  const authorize = async (
    message: unknown,
    call: ToolCall,
    id: string,
    target: Parameters<CuaActivityChannel["authorize"]>[1],
    session: string,
  ): Promise<AuthorizationAnswer | "parked"> => {
    const parked = Promise.withResolvers<"parked">();
    const answer = channel.authorize(id, target, session, call.name, () => {
      calls.asking(call.id, true);
      asked.set(id, call.id);
      if (!calls.has(call.id)) channel.releaseApp(id);
      requests.park(
        session,
        answer.then((result) => {
          calls.asking(call.id, false);
          asked.delete(id);
          // The client no longer waits for an answer to this request.
          if (!calls.has(call.id)) return undefined;
          return {
            bytes: line(message),
            inspect: true,
            overflow: false,
            resumed: { id, answer: result },
          };
        }),
        false,
      );
      parked.resolve("parked");
    });
    return Promise.race([parked.promise, answer]);
  };
  /** Set a call aside until the user pauses; everything but its own Session's
   * input goes on. False once it has waited for as long as it may. */
  const waitForUser = (
    part: QueuedRequest,
    message: unknown,
    call: ToolCall,
    target: WindowTarget | undefined,
  ): boolean => {
    const until = part.waitUntil ?? Date.now() + limits.holdMs;
    if (Date.now() >= until) return false;
    const over = () => !calls.has(call.id);
    requests.park(
      call.sessionIds.at(-1) ?? "",
      userBusy(call, target, { until, over }).then((busy) => {
        if (!over()) return { ...part, bytes: line(message), waitUntil: busy ? 0 : until };
        if (part.resumed) channel.releaseApp(part.resumed.id);
        return undefined;
      }),
      true,
    );
    return true;
  };
  const releaseTurn = (): void => {
    windows.setTypingCueActive(false);
    if (appOperation) channel.releaseApp(appOperation.id);
    appOperation = undefined;
    clearTimeout(turn?.timer);
    turn = undefined;
    completeTurn?.();
    completeTurn = undefined;
  };
  const finishEvent = (answer: unknown): void => {
    const event = tracker.finish(answer);
    if (!event || !delivered.delete(event.id)) return;
    enqueue(async () => {
      // The final cursor read and the end stay ahead of the next start.
      await cursor.finish(event.id, event.failed === true);
      await channel.post(event);
    });
  };
  /** Nothing more comes from the driver for this call; `answer` is what became of it. */
  const conclude = (answer: JsonRecord): void => {
    const id = answer.id as string | number;
    releaseTurn();
    finishEvent(answer);
    const kept = [tabSearches, geometryPaths, noteRequests, cursorMoves, rereads, sightRequests];
    for (const waiting of [...kept, launches, toolLists]) waiting.delete(id);
  };
  /** Answers the request the driver has, in its place. */
  const settle = async (at: Turn, reason: InterruptionReason): Promise<void> => {
    const error = { code: -32603, message: "The computer driver gave no usable answer." };
    const answer =
      reread?.first ??
      (at.call
        ? interruptionResponse(at.id, at.lane, at.ending ?? reason)
        : { jsonrpc: "2.0", id: at.id, error });
    reread = undefined;
    conclude(answer);
    await reply(answer);
  };
  /** The connection is gone, and with it the driver's answer. Whoever acts next
   * must not meet the rest of this input, so it is over before anyone goes on. */
  const connectionLost = async (): Promise<void> => {
    // Neither the cursor nor the snapshots of this connection are known to the next.
    cursor.close();
    snapshots = new SnapshotTargets();
    chromeRecovery = new ChromeWindowRecovery();
    const at = turn;
    if (!at) return;
    if (at.lane !== "read" || at.ending === "timed-out")
      await driverSettled(socket, () => channel.driverStuck());
    await settle(at, "connection-lost");
  };
  // Presentation only. The input gate and the channel that carries it stay on.
  const disableObserver = (): void => {
    observing = false;
    tracker.clear();
    delivered.clear();
    cursor.close();
  };
  const stop = (): void => {
    disableObserver();
    windows.close();
    releaseTurn();
    channel.close();
    link.stop();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const incoming = (async () => {
    let discarding = false;
    for (;;) {
      // The pinned child dispatches requests serially. Waiting here does not
      // delay real work, and it makes the gate check happen at dispatch time.
      await turnDone;
      const part = await requests.next();
      if (!part) break;
      const endsLine = part.bytes[part.bytes.length - 1] === 10;
      if (!part.inspect) {
        // Too large to classify. Forward only when no hold of any kind applies.
        if (part.overflow) {
          disableObserver();
          discarding =
            requiresAppGrants ||
            channel.gate()?.appGrants === true ||
            !gateFullyOpen(channel.gate());
          if (discarding) process.stderr.write("CUA proxy refused an uninspectable request.\n");
        }
        if (!discarding) await link.send(part.bytes);
        if (endsLine) discarding = false;
        continue;
      }
      let message = pinSessionLineage(parsed(part.bytes), pinnedSession);
      let bytes = part.bytes;
      // Before anything looks at the target: authorization, the wait for the
      // user and the driver must all be about the same window.
      const bound = snapshots.bind(message);
      const typed = pacedTyping(bound ?? message) ?? bound;
      // Time to follow the steps of a batch, while someone performs them.
      const watched = channel.gate()?.companion === true;
      const rewritten = pacedBatch(typed ?? message, watched ? stepPauseMs : 0) ?? typed;
      if (rewritten) {
        message = rewritten;
        bytes = line(rewritten);
      }
      const call = toolCall(message);
      const session = call?.sessionIds.at(-1);
      const lane = call ? inputLane(call.name, call.args) : "read";
      if (call && !part.resumed && requests.hold(session ?? "", part, lane === "read")) continue;
      const inputStartedAt = performance.now();
      let aimed: WindowTarget | undefined;
      /** Nothing in this call is for the driver. */
      let cursorOnly = false;
      // Only protocol traffic and classified calls may cross the app grant boundary.
      if (!call) {
        const frame = record(message);
        const method = frame?.method;
        // Acted on when it arrived.
        if (method === "notifications/cancelled") continue;
        const protocol =
          frame?.jsonrpc === "2.0" &&
          (method === "initialize" ||
            method === "tools/list" ||
            method === "ping" ||
            method === "notifications/initialized" ||
            (method === undefined && ("result" in frame || "error" in frame)));
        const gate = protocol ? undefined : (channel.gate() ?? (await channel.waitForGate()));
        if (!protocol && (requiresAppGrants || !gate || gate.appGrants)) {
          if (frame && requestId(frame.id) !== undefined)
            await reply({
              jsonrpc: "2.0",
              id: frame.id,
              error: { code: -32600, message: "Unsupported computer control request" },
            });
          continue;
        }
      }
      if (call?.name === PERFORM_TOOL) {
        const acts = requestedActs(call.args);
        if (!channel.gate()) await channel.waitForGate();
        const onStage = channel.gate()?.companion === true;
        if (acts && onStage) await channel.notice({ kind: "show", acts });
        await reply(performAnswer(call.id, acts, onStage));
        continue;
      }
      if (call) {
        if (
          call.name === "get_window_state" &&
          call.args.browser_tab_search !== undefined &&
          (typeof call.args.browser_tab_search !== "string" ||
            !Number.isSafeInteger(call.args.pid) ||
            Number(call.args.pid) <= 0 ||
            !Number.isSafeInteger(call.args.window_id) ||
            Number(call.args.window_id) <= 0)
        ) {
          await reply({
            jsonrpc: "2.0",
            id: call.id,
            error: {
              code: -32602,
              message:
                "browser_tab_search requires a title string and the pid and window_id from list_windows.",
            },
          });
          continue;
        }
        if (call.name === "launch_app" && call.args.urls != null) {
          const urls = await launchContent(call.args.urls);
          if (!urls) {
            const error = { code: -32602, message: LAUNCH_CONTENT_NOTE };
            await reply({ jsonrpc: "2.0", id: call.id, error });
            continue;
          }
          call.args.urls = urls;
        }
        // The first host push also carries user activity. Read it before deciding
        // whether this input should wait, then check the latest gate after the wait.
        if (!channel.gate()) await channel.waitForGate();
        aimed = inputTarget(call.name, call.args);
        if (aimed && call.name !== "run_steps")
          aimed.windowId ??= tracker.elementWindowId(call.args);
        if (aimed && observing) windows.watch(aimed);
        const seen = aimed ?? readTarget(call.name, call.args);
        if (seen) {
          const key = `${session ?? ""}\u0000${seen.pid}`;
          if (call.name === "bring_to_front") {
            sightTold.add(key);
            remember(sightTold, 512);
          } else if (observing && !sightTold.has(key)) {
            windows.watch(seen);
            sightRequests.set(call.id, { key, target: seen });
            remember(sightRequests, 256);
          }
        }
        const busy = await userBusy(call, aimed);
        if (busy && waitForUser(part, message, call, aimed)) continue;
        const decision = decide(call);
        const refused = busy ?? (decision.allow ? undefined : decision.reason);
        if (refused) {
          if (part.resumed) channel.releaseApp(part.resumed.id);
          // The character shows refusals of real input, not of tools never offered.
          if (refused !== "tool-withheld" && refused !== "tool-not-offered")
            enqueue(() => channel.notice({ kind: "refused", reason: refused, pid: aimed?.pid }));
          await reply(refusalResponse(call.id, { allow: false, lane, reason: refused }));
          continue;
        }
        const gate = channel.gate();
        const target = applicationTarget(call.name, call.args);
        if (target !== null && (requiresAppGrants || gate?.appGrants || !gate)) {
          const id = part.resumed?.id ?? randomUUID();
          const answer = !target
            ? "target-unresolved"
            : !gate?.appGrants
              ? "host-unavailable"
              : (part.resumed?.answer ??
                (session ? await authorize(message, call, id, target, session) : "turn-ended"));
          if (answer === "parked") continue;
          const latest = decide(call);
          const reason = !latest.allow
            ? latest.reason
            : typeof answer === "string"
              ? answer
              : answer()
                ? undefined
                : "host-unavailable";
          if (reason || typeof answer === "string") {
            channel.releaseApp(id);
            await reply(
              refusalResponse(call.id, {
                allow: false,
                lane,
                reason: reason ?? "host-unavailable",
              }),
            );
            continue;
          }
          appOperation = { id, stillAllowed: answer };
        }
        if (call.name === "launch_app") {
          const { args, launch } = launchRequest(call.args);
          launches.set(call.id, { launch, call });
          remember(launches, 256);
          const request = record(call.stripped ?? message)!;
          call.stripped = { ...request, params: { ...record(request.params), arguments: args } };
        }
        if (call.name === "bring_to_front") {
          launches.set(call.id, { launch: { background: false, newInstance: false }, call });
          remember(launches, 256);
        }
        if (call.stripped) bytes = line(call.stripped);
        const tabs = browserTabRequest(call.stripped ?? message);
        if (tabs) {
          tabSearches.set(call.id, call.args.browser_tab_search as string);
          message = browserTabRequest(message) ?? message;
          bytes = line(tabs);
        }
        const whole = tabs ?? call.stripped ?? message;
        const reshaped = withoutCursorSteps(whole);
        cursorOnly = isCursorMove(call.name, call.args) || (!!reshaped && !reshaped.request);
        if (reshaped?.request) {
          bytes = line(reshaped.request);
          cursorMoves.set(call.id, reshaped.moves);
          remember(cursorMoves, 256);
        }
        const base = reshaped?.request ?? whole;
        const shaped = withGeometry(base);
        const budgeted = withReadBudget(shaped?.request ?? base);
        const forwarded = budgeted ?? shaped?.request;
        if (forwarded) bytes = line(forwarded);
        // A deliberately filtered tree may contain an empty web area on a
        // fully loaded page. Repeating the same query cannot expand its view.
        if (
          budgeted &&
          !tabs &&
          !channel.gate()?.appGrants &&
          call.args.display_only !== true &&
          ["query", "max_elements", "max_depth"].every((key) => call.args[key] === undefined)
        ) {
          rereads.set(call.id, budgeted);
          remember(rereads, 16);
        }
        if (shaped) {
          geometryPaths.set(call.id, shaped.path);
          remember(geometryPaths, 256);
        }
        if (
          profiles.profiles.length &&
          (call.name === "get_window_state" || call.name === "launch_app")
        ) {
          noteRequests.set(call.id, call.sessionIds[call.sessionIds.length - 1] ?? "");
          remember(noteRequests, 256);
        }
      }
      const request = record(message);
      if (request?.method === "tools/list" && requestId(request.id) !== undefined)
        toolLists.add(requestId(request.id)!);
      let event: CuaActivityEvent | undefined;
      if (observing) {
        cursor.observeRequest(message);
        event = tracker.begin(message);
        const appId = event?.pid !== undefined ? appByPid.get(event.pid) : undefined;
        if (event && appId) event.appId = appId;
        // A batch step can name its own observed window. Its cue belongs to
        // that window even when the whole batch has no single input target.
        if (
          call?.name === "run_steps" &&
          event?.pid &&
          event.windowId &&
          event.target &&
          (event.pid !== aimed?.pid || event.windowId !== aimed?.windowId)
        ) {
          windows.watch({ pid: event.pid, windowId: event.windowId });
        }
        if (event) await updateCueVisibility(event, inputStartedAt);
        // The character must be hidden before the driver captures desktop pixels.
        if (event?.capture) {
          await channel.send(event);
          delivered.add(event.id);
        }
      }
      if (call) {
        if (event && hasInputTargetCue(event)) {
          const cue = event;
          if (cue.action === "type") windows.setTypingCueActive(true);
          delivered.add(cue.id);
          // Complete earlier operation events first. While the renderer paints,
          // the window tracker must still be able to report a move or cover.
          await emitting;
          await channel.send(cue, targetCueTimeoutMs(cue.action) + 50);
        }
      }
      // All of that took time. Look again, once there is a driver to send this to.
      let busy: InputRefusalReason | undefined;
      do {
        if (!(await link.ready())) return;
        busy = call && (await userBusy(call, aimed));
      } while (!link.up);
      // From here until it is sent nothing waits, so what is found now holds.
      if (call) {
        if (busy && waitForUser(part, message, call, aimed)) {
          // As if it had not been prepared; what a person allowed stays allowed.
          if (part.resumed) appOperation = undefined;
          conclude(cursorAnswer(call.id));
          continue;
        }
        const decision = decide(call);
        const reason: InputRefusalReason | undefined =
          busy ??
          (!decision.allow
            ? decision.reason
            : appOperation && channel.isRevoked(appOperation.id)
              ? "protected-app-denied"
              : appOperation && !appOperation.stillAllowed()
                ? "host-unavailable"
                : !calls.has(call.id)
                  ? "turn-ended"
                  : undefined);
        const answer = reason
          ? refusalResponse(call.id, { allow: false, lane, reason })
          : cursorOnly
            ? cursorAnswer(call.id)
            : undefined;
        if (answer) {
          if (reason) await channel.notice({ kind: "refused", reason, pid: aimed?.pid });
          else if (event && !delivered.has(event.id)) {
            delivered.add(event.id);
            await emitting;
            await channel.post(event);
          }
          conclude(answer);
          await reply(answer);
          continue;
        }
      }
      const id = requestId(request?.id);
      if (request?.jsonrpc === "2.0" && typeof request.method === "string" && id !== undefined) {
        const timer = setTimeout(() => interrupt("timed-out"), limits.callMs);
        turn = { id, call, lane, timer };
        turnDone = new Promise((resolve) => {
          completeTurn = resolve;
        });
      }
      chromeRecovery.sent(call, appByPid);
      await link.send(bytes, request?.method);
      if (observing) {
        if (event && !event.capture) {
          const started = event;
          if (!delivered.has(started.id)) {
            delivered.add(started.id);
            enqueue(() => channel.post(started));
          }
          const drop = call && tracker.dispatched(call.id);
          if (drop) enqueue(() => channel.post(drop));
          cursor.track(started, message);
        }
        void cursor.observeForwarded(message);
      }
    }
    // Let the last turn finish first: it may still need a private re-read.
    await Promise.race([turnDone, link.over]);
    link.end();
  })();
  const outgoing = (async () => {
    for await (const part of link.read(connectionLost)) {
      if (!part.inspect) {
        // Too large to read, so nobody knows what is in it: none of it goes on.
        if (part.overflow && turn) await settle(turn, "unreadable-answer");
        continue;
      }
      let message = parsed(part.bytes);
      // Always consume our late private reply, even after observation is disabled.
      if (cursor.consumeResponse(message)) continue;
      let replaced: Buffer | undefined;
      const answer = record(message);
      // The child's word that it lost the daemon; `connectionLost` then answers the call.
      if (turn?.call && answer?.id === turn.id && record(answer.error)?.code === -32603) {
        link.drop();
        continue;
      }
      if (reread && answer && answer.id === reread.privateId) {
        // The second read stands in for the first, under the caller's id; a
        // failed second read leaves the first answer as it was.
        const second =
          "result" in answer && record(answer.result)?.isError !== true
            ? { ...answer, id: reread.id }
            : reread.first;
        reread = undefined;
        message = second;
        replaced = line(second);
      } else if (answer) {
        const answered = requestId(answer.id);
        const request = answered !== undefined ? rereads.get(answered) : undefined;
        if (answered !== undefined) rereads.delete(answered);
        if (request && !reread && sparseWebArea(answer.result)) {
          reread = {
            id: answer.id,
            privateId: `codeshell-reread-${++rereadSequence}`,
            first: answer,
          };
          await link.send(line({ ...request, id: reread.privateId }));
          continue;
        }
      }
      snapshots.observe(message);
      const response = record(message);
      const id = requestId(response?.id);
      const ended = response && ("result" in response || "error" in response) ? turn : undefined;
      if (ended) {
        ended.answered = true;
        clearTimeout(ended.timer);
      }
      let bytes = replaced ?? part.bytes;
      // The object the model will see; `message` stays whole for the observer.
      let outgoing: unknown = message;
      const recovery = response && chromeRecovery.received(response);
      if (recovery) {
        outgoing = recovery;
        bytes = line(recovery);
      }
      if (id !== undefined && toolLists.delete(id)) {
        stepPauseMs = declaredStepPause(message) ?? stepPauseMs;
        const annotated = annotateToolList(message);
        if (annotated) {
          outgoing = annotated;
          bytes = line(annotated);
        }
      }
      const root = id !== undefined ? noteRequests.get(id) : undefined;
      const search = id !== undefined ? tabSearches.get(id) : undefined;
      if (id !== undefined) tabSearches.delete(id);
      if (id !== undefined && (root !== undefined || search !== undefined) && response) {
        noteRequests.delete(id);
        const app = describedApp(response.result);
        const profile = app && profiles.match(app);
        if (profile && app.pid !== undefined) {
          appByPid.set(app.pid, profile.id);
          remember(appByPid, 128);
        }
        const view =
          search !== undefined
            ? browserTabResponse(
                response,
                search,
                profile?.id === "chrome",
                chromeRecovery.useMenu(root ?? "", response),
              )
            : response;
        if (view !== response) {
          outgoing = view;
          bytes = line(view);
        }
        const key = `${root}\u0000${profile?.id}`;
        const noteful = profile && !noted.has(key) ? withAppNotes(view, profile) : undefined;
        if (noteful) {
          noted.add(key);
          remember(noted, 512);
          outgoing = noteful;
          bytes = line(noteful);
        }
      }
      const launched = id !== undefined ? launches.get(id) : undefined;
      if (id !== undefined) launches.delete(id);
      const failed = record(response?.result)?.isError === true;
      const opened =
        launched &&
        response &&
        (launched.call.name === "launch_app" || failed) &&
        (await showCalledApp(launched, record(outgoing)!));
      if (opened) {
        outgoing = opened;
        bytes = line(opened);
      }
      const moves = id !== undefined ? cursorMoves.get(id) : undefined;
      if (id !== undefined) cursorMoves.delete(id);
      const explained = moves && withCursorNote(outgoing, moves);
      if (explained) {
        outgoing = explained;
        bytes = line(explained);
      }
      const sight = id !== undefined ? sightRequests.get(id) : undefined;
      if (id !== undefined) sightRequests.delete(id);
      if (sight && !sightTold.has(sight.key)) {
        await windows.windows();
        const seen = windows.visibility(sight.target)?.visibility;
        const told =
          seen === "hidden" && response ? hiddenWorkNote(record(outgoing) ?? response) : undefined;
        // Once in sight, a window out of sight is one the user left.
        if (told || seen === "visible" || seen === "moved") {
          sightTold.add(sight.key);
          remember(sightTold, 512);
        }
        if (told) {
          outgoing = told;
          bytes = line(told);
        }
      }
      const geometryPath = id !== undefined ? geometryPaths.get(id) : undefined;
      if (id !== undefined) geometryPaths.delete(id);
      if (geometryPath || dedupeTree) {
        const facing = modelFacingResponse(outgoing, geometryPath, dedupeTree);
        if (facing) bytes = line(facing);
      }
      // A client that gave its request up expects no answer to it.
      const givenUp = !!ended && !calls.end(ended.id) && ended.id === id;
      if (!givenUp) await write(process.stdout, bytes);
      if (ended) {
        // A malformed request may receive a null-ID protocol error. Do not hold
        // later original bytes indefinitely for the advisory observer.
        if (ended.id !== id) disableObserver();
        releaseTurn();
      }
      if (observing) finishEvent(message);
    }
  })();
  // A broken pipe must not leave a proxy client and capture activity alive.
  void incoming.catch(stop);
  void outgoing.catch(stop);
  const exitCode = await link.over;
  calls.clear();
  cursor.close();
  windows.close();
  releaseTurn();
  process.stdin.destroy();
  await Promise.allSettled([incoming, outgoing]);
  await Promise.race([emitting, new Promise((resolve) => setTimeout(resolve, 250))]);
  disableObserver();
  channel.close();
  process.removeListener("SIGTERM", stop);
  process.removeListener("SIGINT", stop);
  return exitCode;
}

// Works for the source Bun entry and the packaged CJS bundle without relying
// on import.meta in a CommonJS build. Importing it from tests has no effects.
if (/(?:^|[/\\])cua-activity-proxy\.(?:[cm]?js|ts)$/.test(process.argv[1] ?? "")) {
  void runCuaActivityProxy().then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.stderr.write("CUA activity proxy failed to start.\n");
      process.exitCode = 1;
    },
  );
}
