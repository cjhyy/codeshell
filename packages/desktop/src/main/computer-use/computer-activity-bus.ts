import type { BrowserPanelPointer } from "../../shared/browser-panel-pointer.js";
import type { CompanionNotice, CompanionOperation } from "./cua-activity-server.js";
import { hasInputTargetCue } from "./cua-activity.js";

export type RunOutcome = "completed" | "failed" | "cancelled";

export interface ComputerActivityListener {
  onOperation(event: CompanionOperation): void | Promise<void>;
  onRun?(run: { sessionId: string; outcome: RunOutcome }): void;
  onNotice?(notice: CompanionNotice): void;
}

const MAX_QUEUED = 64;
const MAX_TRACKED_SESSIONS = 32;

/** Bounded, ordered presentation queue between the execution side and any
 * character. Updates coalesce per operation; an operation that ends before its
 * start was delivered is dropped whole; ends are never dropped otherwise. */
export class ComputerActivityBus {
  private listener?: ComputerActivityListener;
  private panelPointer?: (pointer: BrowserPanelPointer | undefined, sessionId?: string) => void;

  observePanelPointer(listener: NonNullable<ComputerActivityBus["panelPointer"]>): () => void {
    this.panelPointer = listener;
    return () => {
      if (this.panelPointer === listener) this.panelPointer = undefined;
    };
  }

  publishPanelPointer(pointer?: BrowserPanelPointer, sessionId?: string): void {
    try {
      this.panelPointer?.(pointer, sessionId);
    } catch {
      /* Presentation cannot block input. */
    }
  }

  private readonly queue: Array<{ event: CompanionOperation; done?: () => void }> = [];
  private readonly delivered = new Set<string>();
  private readonly sessions = new Set<string>();
  private draining = false;

  subscribe(listener: ComputerActivityListener): () => void {
    this.listener = listener;
    return () => {
      if (this.listener === listener) this.listener = undefined;
    };
  }

  /** Captures wait for hiding. Targeted inputs wait for a visible cue. */
  publish(event: CompanionOperation): Promise<void> {
    if (event.sessionId) this.trackSession(event.sessionId);
    if (event.phase === "update") {
      const queued = this.queue.find(
        (item) => item.event.id === event.id && item.event.phase === "update",
      );
      if (queued) {
        queued.event = event;
        return Promise.resolve();
      }
    }
    if (event.phase === "end" && !this.delivered.has(event.id)) {
      const before = this.queue.length;
      for (let i = this.queue.length - 1; i >= 0; i--) {
        if (this.queue[i]!.event.id !== event.id) continue;
        this.queue[i]!.done?.();
        this.queue.splice(i, 1);
      }
      // Neither the start nor anything else of it was shown: drop it whole.
      if (this.queue.length !== before) return Promise.resolve();
    }
    while (this.queue.length >= MAX_QUEUED) {
      const index = this.queue.findIndex((item) => item.event.phase !== "end");
      if (index < 0) break;
      this.queue[index]!.done?.();
      this.queue.splice(index, 1);
    }
    const waitForPresentation =
      (event.phase === "start" && event.capture) || hasInputTargetCue(event);
    const settled = waitForPresentation
      ? new Promise<void>((resolve) => this.queue.push({ event, done: resolve }))
      : (this.queue.push({ event }), Promise.resolve());
    void this.drain();
    return settled;
  }

  /** Gate holds/refusals and window changes: unordered, latest wins, never queued. */
  publishNotice(notice: CompanionNotice): void {
    if (notice.kind === "held" || notice.kind === "refused")
      this.publishPanelPointer(undefined, notice.sessionId);
    try {
      this.listener?.onNotice?.(notice);
    } catch {
      /* Presentation failure never affects execution. */
    }
  }

  /** Only runs that actually used the computer are presented. */
  publishRun(sessionId: string, outcome: RunOutcome): void {
    if (!this.sessions.delete(sessionId)) return;
    try {
      this.listener?.onRun?.({ sessionId, outcome });
    } catch {
      /* Presentation failure never affects the run. */
    }
  }

  private trackSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.sessions.add(sessionId);
    while (this.sessions.size > MAX_TRACKED_SESSIONS)
      this.sessions.delete(this.sessions.values().next().value!);
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length) {
        const item = this.queue.shift()!;
        const { event } = item;
        if (event.phase === "start") this.delivered.add(event.id);
        if (event.phase === "end") this.delivered.delete(event.id);
        while (this.delivered.size > 256)
          this.delivered.delete(this.delivered.values().next().value!);
        try {
          await this.listener?.onOperation(event);
        } catch {
          /* Presentation failure never affects execution. */
        } finally {
          item.done?.();
        }
      }
    } finally {
      this.draining = false;
    }
  }
}
