import { endedShell } from "@cjhyy/code-shell-core/internal";
import type { FoldState } from "@cjhyy/code-shell-core/session-v2";

/**
 * A background command whose owner died with it (a crash, a forced quit) never
 * recorded its end, so every client would show it running forever. When a
 * Session is read, record the end of the commands proved gone.
 *
 * Only commands older than this Host qualify: a newer one still has a live
 * owner that records its real outcome.
 */
export class EndedShells {
  private readonly tried = new Set<string>();

  constructor(
    private readonly options: {
      publish(sessionId: string, event: Record<string, unknown>): boolean;
      /** The Session's history gained an end that its readers have not seen. */
      advanced(sessionId: string): void;
      ended?: typeof endedShell;
      startedAt?: number;
      log?(event: string, data: Record<string, unknown>): void;
    },
  ) {}

  /** After the read that found them: writing must not change a reply in flight. */
  observe(sessionId: string, state: Pick<FoldState, "works"> | undefined): void {
    if (!Object.values(state?.works ?? {}).some((work) => !work.done)) return;
    setImmediate(() => {
      if (this.settle(sessionId, state)) this.options.advanced(sessionId);
    });
  }

  /** Returns whether the Session's history advanced. */
  settle(sessionId: string, state: Pick<FoldState, "works"> | undefined): boolean {
    const { publish, ended = endedShell, log } = this.options;
    const startedAt = this.options.startedAt ?? Date.now() - process.uptime() * 1000;
    let settled = false;
    for (const [workId, work] of Object.entries(state?.works ?? {})) {
      // Its own log is what proves a shell; the item may be any kind of tool call.
      if (work.done || work.foreground || work.itemType === "subAgent") continue;
      const key = JSON.stringify([sessionId, workId]);
      if (this.tried.has(key)) continue;
      const end = ended(sessionId, workId, startedAt);
      if (!end) continue;
      // One attempt per Host: a refused write must not repeat on every read.
      this.tried.add(key);
      try {
        const recorded = publish(sessionId, {
          type: "background_agent_completed",
          agentId: workId,
          workKind: "shell",
          description: "Background shell ended without a recorded result",
          status: "cancelled",
          enqueuedAt: end.lastOutputAt,
        });
        settled ||= recorded;
        log?.("background_shell.end_recorded", { sessionId, workId, recorded });
      } catch (error) {
        log?.("background_shell.end_not_recorded", { sessionId, workId, error: String(error) });
      }
    }
    return settled;
  }
}
