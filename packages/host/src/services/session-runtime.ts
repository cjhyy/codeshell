import { createHash } from "node:crypto";
import type {
  SessionControl,
  SessionControlResult,
  SessionRuntimeCapabilities,
} from "@cjhyy/code-shell-core/session-v2";

type Append = Extract<SessionControl, { kind: "append" }>;
type Controls<T> = Pick<SessionRuntimeAdapter<T>, "capabilities" | "control">;
/** `stale`: the turn is over and nothing was delivered. */
type Delivery = "inserted" | "pending" | "unsupported" | "stale" | "unknown";

/** A binding is captured by the authenticated transport, never selected by a control request. */
export interface SessionRuntimeAdapter<T, Result = unknown> {
  capabilities: SessionRuntimeCapabilities;
  send(input: T): Promise<Result>;
  control(action: Exclude<SessionControl, Append>): Promise<SessionControlResult>;
  /** Recheck the physical turn before acting, including before a queue fallback. */
  current(turnId: string): boolean;
  append(action: Append): Promise<Delivery>;
  queue(action: Append): void;
}

/** Reuse the native Stop fence for guides on both Desktop and Hub. Unknown
 * outcomes never permit a second cancellation or a replay of the input. */
export async function interruptSessionTurn(
  sessionId: string,
  expectedRunId: string,
  lane: { beginStop(params: Record<string, unknown>): ((reply: unknown) => void) | undefined } | undefined,
  cancel: (params: { sessionId: string; expectedRunId: string; keepGoal: true }) =>
    Promise<{ status: string; result?: unknown }>,
) {
  const params = { sessionId, expectedRunId, keepGoal: true as const };
  const settle = lane?.beginStop(params);
  let confirmed = false;
  try {
    const reply = await cancel(params);
    const result = reply.result as { ok?: boolean; stopped?: boolean } | undefined;
    confirmed = reply.status === "result" && result?.ok === true && result.stopped === true;
    return confirmed;
  } finally {
    settle?.({ stopped: confirmed });
  }
}

export function nativeSessionCapabilities(): SessionRuntimeCapabilities {
  return {
    permissionModes: ["default", "acceptEdits", "dontAsk", "bypassPermissions", "auto", "plan"],
    goal: true, answerRunningGoal: false, append: true, quickChat: true,
    effort: true, compact: true, handoff: false,
  };
}

/** One reservation ledger per Host. Keep decisions, never prompts or attachment bytes.
 * Queue storage remains with the existing transports until the queue migration. */
export class SessionRuntime {
  // A selection is an authenticated, revocable lifetime. Collapse duplicate
  // gestures only while its one physical stop is outstanding.
  private readonly stops = new WeakMap<AbortSignal, Map<string, Promise<SessionControlResult>>>();
  private readonly appends = new Map<string, {
    sessionId: string;
    turnId: string;
    digest: string;
    decision: Promise<SessionControlResult>;
  }>();

  finish(sessionId: string, turnId: string) {
    for (const [key, entry] of this.appends)
      if (entry.sessionId === sessionId && entry.turnId === turnId) this.appends.delete(key);
  }

  send<T, R>(
    adapter: Pick<SessionRuntimeAdapter<T, R>, "capabilities" | "send">,
    input: T,
    options: { goal: boolean; permission?: string; effort?: unknown },
  ) {
    const caps = adapter.capabilities;
    if ((options.goal && !caps.goal) ||
        (options.effort && !caps.effort) ||
        (options.permission && !caps.permissionModes.some((mode) => mode === options.permission)))
      throw new Error("Unsupported Session runtime operation or permission");
    return adapter.send(input);
  }

  async control<T>(
    sessionId: string,
    adapter: Controls<T> | Omit<SessionRuntimeAdapter<T>, "send">,
    action: SessionControl,
    selection?: AbortSignal,
  ): Promise<SessionControlResult> {
    if (action.kind === "stop" && action.expectedRunId && selection) {
      if (selection.aborted) return { kind: "unsupported" };
      const key = JSON.stringify([sessionId, action.expectedRunId, !!action.keepGoal]);
      const pending = this.stops.get(selection) ?? new Map<string, Promise<SessionControlResult>>();
      const prior = pending.get(key);
      if (prior) return prior;
      const result = adapter.control(action);
      this.stops.set(selection, pending);
      pending.set(key, result);
      try {
        return await result;
      } finally {
        pending.delete(key);
      }
    }
    if (action.kind !== "append") {
      if (action.kind.startsWith("goal") && !adapter.capabilities.goal)
        return { kind: "unsupported" };
      return adapter.control(action);
    }
    if (!("append" in adapter)) return { kind: "unsupported" };
    const key = JSON.stringify([sessionId, action.inputId]);
    const digest = createHash("sha256").update(JSON.stringify(action)).digest("hex");
    const prior = this.appends.get(key);
    // The earlier request under this key may have been delivered.
    if (prior) return prior.digest === digest ? prior.decision : { kind: "unknown" };
    // Do not evict a live operation just to admit another one. The terminal
    // event retires the binding, after which the worker also fences the run.
    if (!adapter.current(action.expectedRunId)) return { kind: "stale" };
    if (this.appends.size >= 4096) return { kind: "unknown" };
    const entry = {
      sessionId, turnId: action.expectedRunId, digest,
      decision: Promise.resolve().then(() => this.decide(adapter, action)),
    };
    this.appends.set(key, entry);
    const result = await entry.decision;
    // Nothing was delivered, so a later attempt under this key is a new one.
    if (result.kind === "stale" && this.appends.get(key) === entry) this.appends.delete(key);
    return result;
  }

  private async decide<T>(adapter: Omit<SessionRuntimeAdapter<T>, "send">, action: Append): Promise<SessionControlResult> {
    const turnId = action.expectedRunId;
    try {
      if (!adapter.current(turnId)) return { kind: "stale" };
      const kind = !action.queueOnly && action.text.trim() && adapter.capabilities.append
        ? await adapter.append(action) : "unsupported";
      if (kind === "stale" || kind === "unknown") return { kind };
      if (kind === "inserted" || kind === "pending") return { kind, turnId };
      // A malformed reply from an out-of-process adapter is not proof of non-delivery.
      if (kind !== "unsupported") return { kind: "unknown" };
      if (!adapter.current(turnId)) return { kind: "stale" };
      adapter.queue(action);
      return { kind: "queued", turnId };
    } catch {
      // A thrown transport/provider error never proves non-delivery.
      return { kind: "unknown" };
    }
  }
}
