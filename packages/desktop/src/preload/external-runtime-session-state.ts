interface ExternalSessionState {
  sessionId: string;
  active: boolean;
}

type Listener = (state: ExternalSessionState) => void;

/** Recover current runtime ownership when a renderer subscribes after start(). */
export function subscribeExternalRuntimeSessionState(
  activeSessions: ReadonlySet<string>,
  listeners: Set<Listener>,
  listener: Listener,
): () => void {
  listeners.add(listener);
  for (const sessionId of activeSessions) listener({ sessionId, active: true });
  return () => {
    listeners.delete(listener);
  };
}

interface InvokeOnly {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
}

export interface StopOptions {
  keepGoal?: boolean;
  /** The run on screen when Stop was pressed; a newer run is left alone. */
  expectedRunId?: string;
}
interface StopFlags {
  keepGoal: boolean;
  ifOwned: boolean;
  expectedRunId?: string;
}

/** The external counterpart of the worker's `stopped: false` reply. */
const RUN_ALREADY_REPLACED = {
  jsonrpc: "2.0" as const,
  id: "external-interrupt",
  result: { ok: true, stopped: false },
};

/**
 * The Stop button. Main owns which sessions run on an external runtime, so ask
 * it first: preload's in-memory set is empty after a renderer reload while the
 * Codex / Claude provider keeps running, and routing that Stop to the native
 * `agent/cancel` would leave it streaming. Only a session Main does not own
 * falls through to the worker.
 */
export async function cancelSessionRun<T>(
  ipc: InvokeOnly,
  nativeCancel: (sessionId: string | undefined, expectedRunId?: string) => Promise<T>,
  sessionId: string | undefined,
  options?: StopOptions,
  interrupt = (id: string, flags: StopFlags) => ipc.invoke("externalRuntime:interrupt", id, flags),
): Promise<T | typeof RUN_ALREADY_REPLACED | undefined> {
  if (sessionId) {
    // `keepGoal` (interrupt-and-send) only matters there: the native Engine
    // never pauses a Goal on cancel.
    const reply = (await interrupt(sessionId, {
      keepGoal: options?.keepGoal === true,
      ifOwned: true,
      ...(options?.expectedRunId ? { expectedRunId: options.expectedRunId } : {}),
    })) as { handled?: unknown; stopped?: unknown } | undefined;
    if (reply?.handled === true) return reply.stopped === false ? RUN_ALREADY_REPLACED : undefined;
  }
  return nativeCancel(sessionId, options?.expectedRunId);
}
