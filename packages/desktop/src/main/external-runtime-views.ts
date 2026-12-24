import { dlog } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { sameView, type ExternalRuntimeSessionView } from "./external-runtime-control.js";

interface LiveEntry {
  modelKey?: string;
  ownerWebContentsId?: number;
  cwd: string;
  runtimeEpoch: number;
  goalToolsAvailable: boolean;
  queuedAtTerminal: number;
  lifecycle: { active: boolean; turnActive: boolean; goalRunActive: boolean; faulted: boolean };
  recorder: { hasOpenRun: boolean; outputRunId?: string };
}

interface RetainedOwner {
  ownerWebContentsId?: number;
  cwd: string;
}

/** Lifecycle flags change in many places; every changed write republishes the view. */
export function observedLifecycle<T extends object>(lifecycle: T, changed: () => void): T {
  return new Proxy(lifecycle, {
    set(target, key, value) {
      const different = Reflect.get(target, key) !== value;
      Reflect.set(target, key, value);
      if (different) changed();
      return true;
    },
  });
}

export function sessionView(
  entry: LiveEntry | undefined,
  retained: RetainedOwner | undefined,
  goal: unknown,
): ExternalRuntimeSessionView | undefined {
  const goalField = goal !== undefined ? { goal } : {};
  if (!entry) {
    if (!retained) return undefined;
    return {
      live: false,
      retained: true,
      ...(retained.ownerWebContentsId !== undefined
        ? { ownerWebContentsId: retained.ownerWebContentsId }
        : {}),
      cwd: retained.cwd,
      active: false,
      running: false,
      runActive: false,
      faulted: false,
      goalToolsAvailable: false,
      queuedAtTerminal: 0,
      ...goalField,
    };
  }
  const { lifecycle, recorder } = entry;
  const runActive = lifecycle.active && recorder.hasOpenRun;
  const runId = runActive ? recorder.outputRunId : undefined;
  return {
    live: true,
    ...(entry.modelKey && { modelKey: entry.modelKey }),
    retained: false,
    ...(entry.ownerWebContentsId !== undefined
      ? { ownerWebContentsId: entry.ownerWebContentsId }
      : {}),
    cwd: entry.cwd,
    runtimeEpoch: entry.runtimeEpoch,
    active: lifecycle.active,
    running: lifecycle.active && (lifecycle.turnActive || lifecycle.goalRunActive),
    runActive,
    ...(runId ? { runId } : {}),
    faulted: lifecycle.faulted,
    goalToolsAvailable: entry.goalToolsAvailable,
    queuedAtTerminal: entry.queuedAtTerminal,
    ...goalField,
  };
}

/**
 * Publishes `ExternalRuntimeSessionView`s synchronously, so in-process readers
 * see the same state as the service at every point. Unchanged views are not
 * re-sent; Goal summaries are refreshed on Goal events and starts only.
 */
export class ExternalRuntimeViews {
  private readonly listeners = new Set<
    (sessionId: string, view: ExternalRuntimeSessionView | undefined) => void
  >();
  private readonly published = new Map<string, ExternalRuntimeSessionView>();
  private readonly goals = new Map<string, unknown>();

  constructor(
    private readonly lookup: (sessionId: string) => {
      entry: LiveEntry | undefined;
      retained: RetainedOwner | undefined;
    },
  ) {}

  subscribe(
    listener: (sessionId: string, view: ExternalRuntimeSessionView | undefined) => void,
  ): () => void {
    this.listeners.add(listener);
    for (const [sessionId, view] of this.published) listener(sessionId, view);
    return () => this.listeners.delete(listener);
  }

  view(sessionId: string): ExternalRuntimeSessionView | undefined {
    const { entry, retained } = this.lookup(sessionId);
    return sessionView(entry, retained, this.goals.get(sessionId));
  }

  publish(sessionId: string): void {
    const view = this.view(sessionId);
    if (sameView(this.published.get(sessionId), view)) return;
    if (view) this.published.set(sessionId, view);
    else this.published.delete(sessionId);
    for (const listener of [...this.listeners]) {
      try {
        listener(sessionId, view);
      } catch (error) {
        dlog("external-runtime", "view.listener_failed", {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  refreshGoal(sessionId: string, read: () => unknown): void {
    try {
      this.goals.set(sessionId, read());
    } catch {
      this.goals.delete(sessionId);
    }
    this.publish(sessionId);
  }
}
