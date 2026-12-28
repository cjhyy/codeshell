import type { ApplicationGrants, ApplicationTarget } from "./app-grants.js";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isMimiScrollDirection,
  type MimiClickVariant,
  type MimiCompanionAction,
  type MimiPerformance,
  type MimiScrollDirection,
} from "../../shared/mimi-companion.js";
import {
  CUA_ELEMENT_KINDS,
  isDragDurationMs,
  MAX_ACTIVITY_LINE_BYTES,
  parseCuaAvoidRect,
  type CuaAvoidRect,
  type CuaElementKind,
} from "./cua-activity.js";
import { APP_PROFILE_ID } from "./app-profiles.js";
import { requestedActs } from "./perform-tool.js";
import { MAX_STEP_MS, STEP_ACTIONS, type CuaStepCue } from "./batch-plan.js";
import {
  inputLane,
  MAX_BATCH_STEPS,
  type InputGateState,
  type InputLane,
  type InputRefusalReason,
} from "./input-gate-policy.js";

export interface CompanionOperation {
  id: string;
  action: MimiCompanionAction;
  clickVariant?: MimiClickVariant;
  scrollDirection?: MimiScrollDirection;
  /** Requested duration of the dispatched pixel drag, in milliseconds. */
  dragDurationMs?: number;
  phase: "start" | "update" | "end";
  target?: { x: number; y: number };
  targetSource?: "native-cursor" | "element" | "pixel";
  avoidRect?: CuaAvoidRect;
  capture: boolean;
  failed?: boolean;
  lane?: InputLane;
  /** Root Session of the call, when the caller declared one. */
  sessionId?: string;
  /** Start only: target process, its window frame and the control category. */
  pid?: number;
  windowId?: number;
  window?: CuaAvoidRect;
  element?: CuaElementKind;
  /** Start only: CodeShell app profile id of the target app. */
  appId?: string;
  /** Start only: the target window is covered/minimized/elsewhere, or closed. */
  visibility?: "hidden" | "closed";
  /** Start only: action steps in a batch. */
  batch?: { total: number };
  /** Start only: what each step of the batch does, in order. */
  steps?: CuaStepCue[];
  /** Start only: the pause the driver makes between two steps. */
  stepDelayMs?: number;
  /** End only: the batch step that failed. */
  failedStep?: number;
}

/** Execution-side facts that are not one operation: the gate held, released
 * or refused input, or a watched window changed. Content-free. */
export interface CompanionNotice {
  kind: "held" | "released" | "refused" | "window" | "show";
  /** The show the user asked the character for. */
  acts?: MimiPerformance[];
  pid?: number;
  windowId?: number;
  reason?: InputRefusalReason;
  visibility?: "visible" | "moved" | "hidden" | "closed";
  frame?: CuaAvoidRect;
  sessionId?: string;
}

const NOTICE_KINDS = new Set(["held", "released", "refused", "window", "show"]);
const VISIBILITIES = new Set(["visible", "moved", "hidden", "closed"]);
const REASONS = new Set<InputRefusalReason>([
  "user-stop",
  "chat-open",
  "user-active",
  "session-cancelled",
  "host-unavailable",
  "tool-withheld",
  "tool-not-offered",
  "user-in-target",
  "target-unresolved",
  "turn-ended",
  "app-busy",
  "app-unidentified",
  "protected-app-denied",
  "protected-app-timed-out",
  "protected-app-unanswered",
]);
const positiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value < 2 ** 53;

export function parseCompanionNotice(value: unknown): CompanionNotice | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (typeof input.kind !== "string" || !NOTICE_KINDS.has(input.kind)) return null;
  const frame = parseCuaAvoidRect(input.frame);
  if (input.frame !== undefined && !frame) return null;
  const acts = input.kind === "show" ? requestedActs(input) : undefined;
  if (input.kind === "show" && !acts) return null;
  if (input.kind === "window" && (!positiveId(input.pid) || !positiveId(input.windowId)))
    return null;
  if (
    input.kind === "window" &&
    (typeof input.visibility !== "string" || !VISIBILITIES.has(input.visibility))
  )
    return null;
  return {
    kind: input.kind as CompanionNotice["kind"],
    ...(acts ? { acts } : {}),
    ...(positiveId(input.pid) ? { pid: input.pid } : {}),
    ...(positiveId(input.windowId) ? { windowId: input.windowId } : {}),
    ...(typeof input.reason === "string" && REASONS.has(input.reason as InputRefusalReason)
      ? { reason: input.reason as InputRefusalReason }
      : {}),
    ...(input.kind === "window"
      ? { visibility: input.visibility as CompanionNotice["visibility"] }
      : {}),
    ...(frame ? { frame } : {}),
    ...(typeof input.sessionId === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(input.sessionId)
      ? { sessionId: input.sessionId }
      : {}),
  };
}

const STEP_KINDS = new Set<unknown>(STEP_ACTIONS);
const whole = (value: unknown, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;

function parsePoint(value: unknown): { x: number; y: number } | undefined {
  const point = value as { x?: unknown; y?: unknown } | null | undefined;
  const { x, y } = point ?? {};
  const fits = (axis: unknown): axis is number =>
    typeof axis === "number" && Number.isFinite(axis) && Math.abs(axis) <= 100_000;
  return fits(x) && fits(y) ? { x, y } : undefined;
}

/** The steps of a batch, or nothing at all when any of them cannot be read:
 * a show with a hole in it would put the character out of step. */
function parseSteps(value: unknown): CuaStepCue[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > MAX_BATCH_STEPS) return;
  const steps: CuaStepCue[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") return;
    const step = raw as Record<string, unknown>;
    const { index, action, ms, waitMs } = step;
    const target = parsePoint(step.target);
    const drop = parsePoint(step.drop);
    const avoidRect = parseCuaAvoidRect(step.avoidRect);
    if (
      !whole(index, MAX_BATCH_STEPS - 1) ||
      index <= (steps.at(-1)?.index ?? -1) ||
      !STEP_KINDS.has(action) ||
      !whole(ms, MAX_STEP_MS) ||
      (waitMs !== undefined && !whole(waitMs, MAX_STEP_MS)) ||
      (step.target !== undefined && !target) ||
      (step.drop !== undefined && !drop) ||
      (step.avoidRect !== undefined && !avoidRect)
    )
      return;
    steps.push({
      index,
      action: action as CuaStepCue["action"],
      ...(action === "click" && (step.clickVariant === "double" || step.clickVariant === "context")
        ? { clickVariant: step.clickVariant }
        : {}),
      ...(action === "scroll" && isMimiScrollDirection(step.scrollDirection)
        ? { scrollDirection: step.scrollDirection }
        : {}),
      ...(typeof step.element === "string" && CUA_ELEMENT_KINDS.has(step.element)
        ? { element: step.element as CuaElementKind }
        : {}),
      ...(target ? { target } : {}),
      ...(target && (step.targetSource === "element" || step.targetSource === "pixel")
        ? { targetSource: step.targetSource }
        : {}),
      ...(avoidRect ? { avoidRect } : {}),
      ...(action === "drag" && drop && isDragDurationMs(step.dropMs)
        ? { drop, dropMs: step.dropMs }
        : {}),
      ...(step.elsewhere === true ? { elsewhere: true as const } : {}),
      ...(waitMs ? { waitMs } : {}),
      ms,
    });
  }
  return steps;
}

const ACTIONS = new Set(["observe", "click", "type", "scroll", "drag", "key", "working", "error"]);

export function parseCompanionOperation(value: unknown): CompanionOperation | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (
    typeof input.id !== "string" ||
    input.id.length < 1 ||
    input.id.length > 160 ||
    typeof input.action !== "string" ||
    !ACTIONS.has(input.action) ||
    (input.phase !== "start" && input.phase !== "update" && input.phase !== "end") ||
    typeof input.capture !== "boolean"
  )
    return null;
  const target = parsePoint(input.target);
  if (input.target !== undefined && !target) return null;
  const dragDestination =
    input.phase === "update" && input.action === "drag" && input.targetSource === "pixel";
  if (
    input.phase === "update" &&
    (!target || input.capture || (!dragDestination && input.targetSource !== "native-cursor"))
  )
    return null;
  const dragDurationMs = input.dragDurationMs;
  if (dragDurationMs !== undefined && (!dragDestination || !isDragDurationMs(dragDurationMs)))
    return null;
  const avoidRect = parseCuaAvoidRect(input.avoidRect);
  if (input.avoidRect !== undefined && !avoidRect) return null;
  const start = input.phase === "start";
  const batchTotal =
    input.batch && typeof input.batch === "object"
      ? (input.batch as { total?: unknown }).total
      : undefined;
  const frame = start || dragDestination ? parseCuaAvoidRect(input.window) : undefined;
  if ((dragDestination || (start && input.window !== undefined)) && !frame) return null;
  const steps = start && !input.capture ? parseSteps(input.steps) : undefined;
  return {
    id: input.id,
    action: input.action as MimiCompanionAction,
    ...(start &&
    input.action === "click" &&
    (input.clickVariant === "double" || input.clickVariant === "context")
      ? { clickVariant: input.clickVariant }
      : {}),
    ...(start && input.action === "scroll" && isMimiScrollDirection(input.scrollDirection)
      ? { scrollDirection: input.scrollDirection }
      : {}),
    phase: input.phase,
    capture: input.capture,
    ...(dragDurationMs !== undefined ? { dragDurationMs } : {}),
    ...(target ? { target } : {}),
    ...(avoidRect ? { avoidRect } : {}),
    ...(input.targetSource === "native-cursor" ||
    (input.targetSource === "element" && start) ||
    (input.targetSource === "pixel" && (start || dragDestination))
      ? { targetSource: input.targetSource }
      : {}),
    ...(input.failed === true ? { failed: true } : {}),
    ...(input.lane === "read" || input.lane === "background" || input.lane === "foreground"
      ? { lane: input.lane }
      : {}),
    ...(typeof input.sessionId === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(input.sessionId)
      ? { sessionId: input.sessionId }
      : {}),
    ...(start &&
    typeof input.pid === "number" &&
    Number.isSafeInteger(input.pid) &&
    input.pid > 0 &&
    input.pid < 2 ** 31
      ? { pid: input.pid }
      : {}),
    ...(start && positiveId(input.windowId) ? { windowId: input.windowId } : {}),
    ...(frame ? { window: frame } : {}),
    ...(start && (input.visibility === "hidden" || input.visibility === "closed")
      ? { visibility: input.visibility }
      : {}),
    ...(start && positiveId(batchTotal) && batchTotal <= MAX_BATCH_STEPS
      ? { batch: { total: batchTotal } }
      : {}),
    ...(steps ? { steps } : {}),
    ...(steps && whole(input.stepDelayMs, 2_000) && input.stepDelayMs
      ? { stepDelayMs: input.stepDelayMs }
      : {}),
    ...(input.phase === "end" && whole(input.failedStep, MAX_BATCH_STEPS - 1)
      ? { failedStep: input.failedStep }
      : {}),
    ...(start && typeof input.element === "string" && CUA_ELEMENT_KINDS.has(input.element)
      ? { element: input.element as CuaElementKind }
      : {}),
    ...(start && typeof input.appId === "string" && APP_PROFILE_ID.test(input.appId)
      ? { appId: input.appId }
      : {}),
  };
}

export interface CuaActivityServerOptions {
  grants?: ApplicationGrants;
  onOperation(event: CompanionOperation): void | Promise<void>;
  /** Gate holds/refusals and watched-window changes. Presentation only. */
  onNotice?(notice: CompanionNotice): void;
  /** Execution gate pushed to every authenticated proxy. Without one the gate is open. */
  gate?: {
    snapshot(): InputGateState;
    subscribe(listener: (state: InputGateState) => void): () => void;
  };
  /** Number of authenticated proxy connections changed. */
  onConnections?(count: number): void;
  /** Number of allowed inputs that are not over yet, on all connections. */
  onInputs?(count: number): void;
  /** The driver goes on with an input it was told to end. */
  onDriverStuck?(): void;
}

interface HostedOperation {
  op: string;
  withdrawn: AbortController;
  asked?: boolean;
}

const OPEN_GATE: InputGateState = { version: 0, userActive: false, cancelledSessions: [] };

/** Content-free local channel. Activity flows in for presentation; the input
 * gate flows out to the proxy, which enforces it. It grants no input authority. */
export async function createCuaActivityServer(
  config: CuaActivityServerOptions | CuaActivityServerOptions["onOperation"],
): Promise<{
  socketPath: string;
  token: string;
  /** Refuses all further input of every proxy, whatever the gate says later. */
  hold(): void;
  close(): Promise<void>;
}> {
  const options: CuaActivityServerOptions =
    typeof config === "function" ? { onOperation: config } : config;
  const onOperation = options.onOperation;
  const authenticated = new Set<Socket>();
  let held = false;
  const gateLine = (state: InputGateState) => {
    const gate: InputGateState = { ...state };
    if (options.grants) gate.appGrants = true;
    if (held) gate.holdAll = "user-stop";
    return JSON.stringify({ type: "gate", gate }) + "\n";
  };
  const pushGate = (state: InputGateState) => {
    const line = gateLine(state);
    for (const socket of authenticated) if (!socket.destroyed) socket.write(line);
  };
  const unsubscribeGate = options.gate?.subscribe(pushGate);
  const connectionsChanged = () => options.onConnections?.(authenticated.size);
  const inputs = new Set<string>();
  const release = (op: string) => {
    options.grants?.release(op);
    if (inputs.delete(op)) options.onInputs?.(inputs.size);
  };
  const directory = await mkdtemp(join(tmpdir().length < 60 ? tmpdir() : "/tmp", "cs-actor-"));
  await chmod(directory, 0o700);
  const socketPath = join(directory, "activity.sock");
  const token = randomBytes(32).toString("hex");
  const sockets = new Set<Socket>();
  const cleanups = new Set<Promise<void>>();
  // Resolved after a socket's close handler has registered its cleanup, so
  // `close()` cannot observe an empty cleanup set before that handler ran.
  const socketClosures = new Set<Promise<void>>();
  const server = createServer((socket) => {
    sockets.add(socket);
    const lifetime = new AbortController();
    // One at a time, except those a person was asked about: they may take
    // minutes, and other Sessions share this connection.
    const operations = new Map<string, HostedOperation>();
    const active = new Map<string, CompanionOperation>();
    let buffer = "";
    let queue = Promise.resolve();
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_ACTIVITY_LINE_BYTES * 2) return socket.destroy();
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.length > MAX_ACTIVITY_LINE_BYTES) return socket.destroy();
        let input: Record<string, unknown>;
        try {
          input = JSON.parse(line);
        } catch {
          return socket.destroy();
        }
        if (input?.token !== token) return socket.destroy();
        if (input.type === "hello") {
          if (!authenticated.has(socket)) {
            authenticated.add(socket);
            connectionsChanged();
          }
          socket.write(gateLine(options.gate?.snapshot() ?? OPEN_GATE));
          continue;
        }
        if (input.type === "notice") {
          if (!authenticated.has(socket)) return socket.destroy();
          const notice = parseCompanionNotice(input.notice);
          if (!notice) return socket.destroy();
          try {
            options.onNotice?.(notice);
          } catch {
            /* Presentation only. */
          }
          continue;
        }
        if (input.type === "driverStuck") {
          if (!authenticated.has(socket)) return socket.destroy();
          options.onDriverStuck?.();
          continue;
        }
        if (input.type === "application" || input.type === "releaseApp") {
          if (
            !authenticated.has(socket) ||
            !options.grants ||
            typeof input.id !== "string" ||
            !/^[a-f0-9-]{36}$/.test(input.id)
          )
            return socket.destroy();
          const id = input.id;
          if (input.type === "releaseApp") {
            const current = operations.get(id);
            // A caller that gave up while a person was being asked takes the question back.
            current?.withdrawn.abort();
            if (current) release(current.op);
            operations.delete(id);
            continue;
          }
          const target = input.target as Partial<ApplicationTarget> | undefined;
          if (
            (target !== undefined &&
              ((target?.kind !== "pid" && target?.kind !== "name" && target?.kind !== "bundle") ||
                typeof target.value !== "string" ||
                !target.value ||
                target.value.length > 256)) ||
            typeof input.session !== "string" ||
            !input.session ||
            input.session.length > 160 ||
            (input.action !== undefined &&
              (typeof input.action !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(input.action))) ||
            operations.size >= 64 ||
            [...operations.values()].some(({ asked }) => !asked) ||
            lifetime.signal.aborted
          )
            return socket.destroy();
          const { action } = input;
          const op = randomBytes(24).toString("hex");
          const withdrawn = new AbortController();
          const operation: HostedOperation = { op, withdrawn };
          operations.set(id, operation);
          const tell = (message: object) => {
            if (!socket.destroyed) socket.write(JSON.stringify({ id, ...message }) + "\n");
          };
          void options.grants
            .authorize(
              target as ApplicationTarget | undefined,
              input.session,
              op,
              AbortSignal.any([lifetime.signal, withdrawn.signal]),
              {
                ...(action ? { action } : {}),
                onWaiting: () => {
                  operation.asked = true;
                  tell({ phase: "authorizeWaiting" });
                },
                onRevoked: () => tell({ phase: "revoked" }),
              },
            )
            .catch(() => "app-unidentified" as const)
            .then((result) => {
              const ok = !socket.destroyed && operations.get(id)?.op === op && result === "allowed";
              if (!ok) {
                release(op);
                if (operations.get(id)?.op === op) operations.delete(id);
              } else if (inputLane(action ?? "", {}) !== "read") {
                inputs.add(op);
                options.onInputs?.(inputs.size);
              }
              tell({
                phase: "authorize",
                ok,
                ...(result === "allowed" ? {} : { reason: result }),
              });
            });
          continue;
        }
        const parsed = parseCompanionOperation(input);
        if (!parsed) return socket.destroy();
        queue = queue
          .then(async () => {
            if (socket.destroyed) return;
            if (parsed.phase === "start") {
              if (active.has(parsed.id) || active.size >= 64) return;
              active.set(parsed.id, parsed);
              await onOperation(parsed);
            } else if (parsed.phase === "update") {
              const started = active.get(parsed.id);
              if (
                started &&
                !started.capture &&
                parsed.action === started.action &&
                parsed.capture === started.capture
              ) {
                const updated = {
                  ...started,
                  target: parsed.target,
                  targetSource: parsed.targetSource,
                  dragDurationMs: parsed.dragDurationMs,
                  // An absent rectangle revokes the previous candidate rather
                  // than letting a stale input field survive an updated point.
                  avoidRect: parsed.avoidRect,
                };
                active.set(parsed.id, updated);
                await onOperation({ ...updated, phase: "update" });
              }
            } else {
              const started = active.get(parsed.id);
              if (started) {
                active.delete(parsed.id);
                await onOperation({
                  ...started,
                  phase: "end",
                  failed: parsed.failed,
                  ...(parsed.failedStep !== undefined ? { failedStep: parsed.failedStep } : {}),
                });
              }
            }
            if (!socket.destroyed)
              socket.write(JSON.stringify({ id: parsed.id, phase: parsed.phase, ok: true }) + "\n");
          })
          .catch(() => {
            socket.destroy();
          });
      }
    });
    socket.on("close", () => {
      lifetime.abort();
      for (const { op } of operations.values()) release(op);
      operations.clear();
      sockets.delete(socket);
      if (authenticated.delete(socket)) connectionsChanged();
      // Queue cleanup after a pending hide has completed, so a dying proxy cannot
      // leave the companion permanently hidden or working.
      const cleanup = queue
        .finally(async () => {
          for (const event of active.values()) {
            try {
              await onOperation({ ...event, phase: "end", failed: true });
            } catch {
              /* Release every operation independently. */
            }
          }
          active.clear();
        })
        .catch(() => {});
      cleanups.add(cleanup);
      void cleanup.finally(() => cleanups.delete(cleanup));
      releaseClosure();
    });
    let releaseClosure!: () => void;
    const closure = new Promise<void>((resolve) => (releaseClosure = resolve));
    socketClosures.add(closure);
    void closure.finally(() => socketClosures.delete(closure));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    await chmod(socketPath, 0o600);
  } catch (error) {
    server.close();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    socketPath,
    token,
    hold() {
      held = true;
      pushGate(options.gate?.snapshot() ?? OPEN_GATE);
    },
    async close() {
      unsubscribeGate?.();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.all([...socketClosures]);
      await Promise.allSettled(cleanups);
      await rm(directory, { recursive: true, force: true });
    },
  };
}
