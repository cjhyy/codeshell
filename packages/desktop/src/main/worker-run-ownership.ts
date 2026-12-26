interface RunIdentity {
  runId?: string;
  clientMessageId?: string;
}

function topLevelEvent(value: unknown): (RunIdentity & { type?: string }) | undefined {
  if (!value || typeof value !== "object") return undefined;
  const event = value as Record<string, unknown>;
  if (event.agentId) return undefined;
  return {
    type: typeof event.type === "string" ? event.type : undefined,
    runId: typeof event.runId === "string" ? event.runId : undefined,
    clientMessageId: typeof event.clientMessageId === "string" ? event.clientMessageId : undefined,
  };
}

/** The running Sessions owned by the current stdio worker, independent of other producers. */
export class WorkerRunOwnership {
  private readonly running = new Map<
    string,
    // `behind`: this submission waits in the queue of a run that already started.
    RunIdentity & { pending?: boolean; behind?: boolean }
  >();

  // A queued admission replaces the pending bookkeeping, not the input currently owning native effects.
  private readonly observed = new Map<string, RunIdentity>();

  beginWorker(): void {
    this.observed.clear();
    this.running.clear();
  }

  endWorker(): string[] {
    const sessionIds = this.sessionIds();
    this.observed.clear();
    this.running.clear();
    return sessionIds;
  }

  /** Admission can fail before session_started, so claim the submitted run first. */
  beginRun(sessionId: string, clientMessageId?: string): void {
    const behind = this.hasStarted(sessionId);
    this.running.set(sessionId, { clientMessageId, pending: true, behind });
  }

  observeWorker(sessionId: string, value: unknown): void {
    const event = topLevelEvent(value);
    if (!event) return;
    const current = this.running.get(sessionId);
    if (event.type === "session_started") {
      this.observed.set(sessionId, { runId: event.runId, clientMessageId: event.clientMessageId });
      if (
        current?.pending &&
        current.clientMessageId &&
        event.clientMessageId &&
        current.clientMessageId !== event.clientMessageId
      ) {
        current.behind = true;
        return;
      }
      this.running.set(sessionId, {
        runId: event.runId,
        clientMessageId: event.clientMessageId ?? current?.clientMessageId,
      });
    } else if (event.type === "turn_complete" || event.type === "error") {
      const observed = this.observed.get(sessionId);
      if (
        observed &&
        (!observed.runId || event.runId === observed.runId) &&
        (!observed.clientMessageId || event.clientMessageId === observed.clientMessageId)
      )
        this.observed.delete(sessionId);
      if (
        current?.pending &&
        current.clientMessageId &&
        event.clientMessageId !== current.clientMessageId
      )
        return;
      if (
        current?.clientMessageId &&
        event.clientMessageId &&
        current.clientMessageId !== event.clientMessageId
      )
        return;
      if (current?.runId && event.runId && current.runId !== event.runId) return;
      this.running.delete(sessionId);
    }
  }

  /** A new Main/external run owns this Session even if its old worker is still alive. */
  observeExternal(sessionId: string, value: unknown): void {
    if (topLevelEvent(value)?.type === "session_started") {
      this.running.delete(sessionId);
      this.observed.delete(sessionId);
    }
  }

  /** Consume the private worker receipt even when its original turn has already ended. */
  consumeScopedStop(
    message: { method?: unknown; params?: unknown; id?: unknown } | undefined,
    interrupt: (sessionId: string) => void,
    stopSession: (sessionId: string) => void = interrupt,
  ): boolean {
    if (message?.method !== "host/scopedRunStopped") return false;
    const receipt = message.params as
      | {
          sessionId?: unknown;
          clientMessageId?: unknown;
          runId?: unknown;
          sessionWide?: unknown;
        }
      | undefined;
    if (receipt?.sessionWide === true) {
      if (message.id === undefined && typeof receipt.sessionId === "string")
        stopSession(receipt.sessionId);
      return true;
    }
    if (
      message.id === undefined &&
      typeof receipt?.sessionId === "string" &&
      typeof receipt.clientMessageId === "string" &&
      (receipt.runId === undefined || typeof receipt.runId === "string") &&
      this.matches(receipt.sessionId, receipt.clientMessageId, receipt.runId)
    )
      interrupt(receipt.sessionId);
    return true;
  }

  matches(sessionId: string, clientMessageId: string, runId?: string): boolean {
    const active = this.observed.get(sessionId);
    return (
      !!active && active.clientMessageId === clientMessageId && (!runId || active.runId === runId)
    );
  }

  /** A run that announced itself. A mere submission may still be refused without any event. */
  hasStarted(sessionId: string): boolean {
    const run = this.running.get(sessionId);
    // A queued submission replaces the bookkeeping of the run it waits behind.
    return !!run && (!run.pending || (!!run.behind && this.observed.has(sessionId)));
  }

  sessionIds(): string[] {
    return [...this.running.keys()];
  }
}
