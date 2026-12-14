import { OutputCoverage } from "@cjhyy/code-shell-web/output-coverage";
import type { SessionOutputCoverageStore } from "@cjhyy/code-shell-core/internal";
import { randomUUID } from "node:crypto";

export interface HubStreamCursor {
  epoch: string;
  sequence: number;
}

/** The durable proof store; a narrow view so pure-memory fixtures can stand in. */
export type HubCoveragePersistence = Pick<SessionOutputCoverageStore, "record" | "read" | "forget">;

interface TrackedRun {
  /** True when the run started on a Session with no durable history yet. */
  emptyBaseline: boolean;
  requests: Set<string>;
}

/**
 * Hub-wide notification sequence plus the per-Session display-coverage proof.
 * This replaces the former HubRunReplay: it keeps the stream cursor, gap and
 * publication semantics, but holds no copy of any stream event.
 */
export class HubStreamCoverage {
  private readonly epoch: string = randomUUID();
  private sequence = 0;
  private readonly runs = new Map<string, TrackedRun>();
  private readonly coverage = new Map<
    string,
    {
      proof: OutputCoverage;
      outputCursor?: string;
      persistedBlocked?: boolean;
      publicationFailed?: boolean;
      /** Visible output was withheld because the Session storage does not exist yet. */
      awaitingStorage?: boolean;
    }
  >();
  private coverageBytes = 0;

  constructor(
    private readonly persistence?: HubCoveragePersistence,
    private readonly maxCoverageBytes = 4 * 1024 * 1024,
  ) {}

  begin(sessionId: string, requestId: string, emptyBaseline: boolean): void {
    let run = this.runs.get(sessionId);
    if (!run) {
      // The earliest overlapping request decides whether this is a new Session.
      run = { emptyBaseline, requests: new Set() };
      this.runs.set(sessionId, run);
    }
    run.requests.add(requestId);
  }

  /** Only a new, still-tracked conversation may answer before disk publication. */
  hasEmptyBaseline(sessionId: string): boolean {
    return this.runs.get(sessionId)?.emptyBaseline === true;
  }

  tracked(sessionId: string): boolean {
    return this.runs.has(sessionId);
  }

  /**
   * Observe one event before it is published. Throws when the event cannot be
   * covered (storage absent for a live-only delta, or proof persistence failed);
   * the caller must then withhold the notification.
   */
  append(sessionId: string, event: unknown): HubStreamCursor {
    let coverage = this.coverage.get(sessionId);
    if (!coverage) {
      coverage = { proof: new OutputCoverage() };
      this.coverage.set(sessionId, coverage);
    }
    this.coverageBytes -= coverage.proof.memoryBytes;
    const previousProof = coverage.proof;
    coverage.proof = previousProof.copy();
    coverage.proof.observe(event);
    if (this.coverageBytes + coverage.proof.memoryBytes > this.maxCoverageBytes)
      coverage.proof.discardProof();
    let withheldBeforeSession = false;
    const type = (event as { type?: unknown } | null)?.type;
    try {
      // A live-only delta must not run ahead of the input it answers.
      if (
        coverage.awaitingStorage &&
        (type === "text_delta" || type === "thinking_delta" || type === "tool_use_args_delta")
      ) {
        withheldBeforeSession = true;
        throw new Error("Session output coverage is unavailable before publication");
      }
      if (
        this.persistence &&
        ((coverage.proof.incomplete && !coverage.persistedBlocked) ||
          coverage.proof.inputIds.length)
      ) {
        const saved = this.persistence.record(sessionId, {
          unpaired: coverage.proof.incomplete,
          inputIds: coverage.proof.inputIds,
        });
        if (!saved.incarnation) {
          withheldBeforeSession = saved.status === "unavailable";
          if (withheldBeforeSession) coverage.awaitingStorage = true;
          throw new Error("Session output coverage is unavailable before publication");
        }
        coverage.awaitingStorage = undefined;
        coverage.proof.acknowledgeInputs(coverage.proof.inputIds);
        coverage.persistedBlocked = saved.unpaired;
      }
    } catch (cause) {
      coverage.proof = previousProof;
      if (!withheldBeforeSession) coverage.publicationFailed = true;
      throw cause;
    } finally {
      this.coverageBytes += coverage.proof.memoryBytes;
    }
    const outputCursor = (event as { outputCursor?: unknown } | null)?.outputCursor;
    if (typeof outputCursor === "string") {
      coverage.outputCursor = outputCursor;
      coverage.awaitingStorage = undefined; // a journal cursor proves the storage exists
    }
    return { epoch: this.epoch, sequence: ++this.sequence };
  }

  finish(sessionId: string, requestId: string): void {
    const run = this.runs.get(sessionId);
    if (!run) return;
    run.requests.delete(requestId);
    if (!run.requests.size) {
      this.runs.delete(sessionId);
      this.retireCoverage(sessionId);
    }
  }

  private retireCoverage(sessionId: string): void {
    const live = this.coverage.get(sessionId);
    if (!live || !this.persistence || live.publicationFailed) return;
    const saved = this.persistence.read(sessionId);
    // Only disk-owned proof can outlive RAM. In-memory-only embedders retain
    // their existing gap barrier, and an unknown publication failure stays live.
    if (
      saved.status === "incomplete" ||
      !saved.incarnation ||
      live.proof.inputIds.length ||
      (live.proof.incomplete && !saved.unpaired)
    )
      return;
    this.coverageBytes -= live.proof.memoryBytes;
    this.coverage.delete(sessionId);
  }

  outputCoverage(sessionId: string) {
    const saved = this.persistence?.read(sessionId);
    const live = this.coverage.get(sessionId);
    return {
      unpaired: !!saved?.unpaired || !!live?.proof.incomplete || !!live?.publicationFailed,
      inputIds: [...new Set([...(saved?.inputIds ?? []), ...(live?.proof.inputIds ?? [])])],
      ...(saved?.incarnation ? { incarnation: saved.incarnation } : {}),
      ...(saved?.journalIdentity ? { journalIdentity: saved.journalIdentity } : {}),
      ...(live?.outputCursor ? { outputCursor: live.outputCursor } : {}),
      streamCursor: { epoch: this.epoch, sequence: this.sequence },
    };
  }

  forget(sessionId: string): void {
    this.runs.delete(sessionId);
    const coverage = this.coverage.get(sessionId);
    if (coverage) this.coverageBytes -= coverage.proof.memoryBytes;
    this.coverage.delete(sessionId);
    this.persistence?.forget(sessionId);
  }

  /**
   * A durable-only Session snapshot. The cursor covers every notification sent
   * before this synchronous call; later notifications have a higher sequence.
   * Durable output is the Session's own transcript and output journal. While a
   * run is tracked, its live-only tail (uncursored deltas) was not retained:
   * say so through the existing `liveStream.truncated` contract that Web and
   * Desktop cloud clients already treat as "durable data only, incomplete",
   * instead of cutting the prefix and replaying a Hub-owned copy of the stream.
   */
  snapshot<T>(sessionId: string, durableEvents: readonly T[]) {
    return {
      transcript: durableEvents.slice(),
      streamCursor: { epoch: this.epoch, sequence: this.sequence },
      outputCoverage: this.outputCoverage(sessionId),
      ...(this.runs.has(sessionId)
        ? {
            liveStream: {
              events: [] as Array<{ sequence: number; event: unknown }>,
              truncated: true,
            },
          }
        : {}),
    };
  }

  /** Worker exit: release tracked runs; the stream epoch and sequence never restart. */
  clear(): void {
    this.runs.clear();
    for (const sessionId of this.coverage.keys()) this.retireCoverage(sessionId);
  }
}
