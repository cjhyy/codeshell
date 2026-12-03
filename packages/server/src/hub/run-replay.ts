import { OutputCoverage } from "@cjhyy/code-shell-web/output-coverage";
import type { SessionOutputCoverageStore } from "@cjhyy/code-shell-core/internal";
import { randomUUID } from "node:crypto";

export interface HubStreamCursor {
  epoch: string;
  sequence: number;
}

interface RunLog {
  baselineEvents: number;
  events: Array<{ sequence: number; event: unknown }>;
  bytes: number;
  truncated: boolean;
  requests: Set<string>;
}

/**
 * A refresh can happen before the worker persists its current assistant text.
 * Retain that run's stream separately from the durable pre-run transcript.
 * The host takes snapshots synchronously, so its cursor also covers all live
 * notifications sent before the snapshot response, without replaying twice.
 */
export class HubRunReplay {
  private readonly epoch = randomUUID();
  private sequence = 0;
  private totalBytes = 0;
  private readonly sessions = new Map<string, RunLog>();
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
    private readonly limits: { maxBytes: number; maxEvents: number; maxTotalBytes?: number } = {
      maxBytes: 8 * 1024 * 1024,
      maxEvents: 16_000,
      maxTotalBytes: 64 * 1024 * 1024,
    },
    private readonly persistence?: SessionOutputCoverageStore,
  ) {}

  begin(sessionId: string, requestId: string, baselineEvents: number): void {
    let log = this.sessions.get(sessionId);
    if (!log) {
      log = {
        baselineEvents: Number.isSafeInteger(baselineEvents) ? Math.max(0, baselineEvents) : 0,
        events: [],
        bytes: 0,
        truncated: false,
        requests: new Set(),
      };
      this.sessions.set(sessionId, log);
    }
    log.requests.add(requestId);
  }

  /** Only a new, still-tracked conversation can safely replay before disk publication. */
  hasEmptyBaseline(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.baselineEvents === 0;
  }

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
    if (this.coverageBytes + coverage.proof.memoryBytes > 4 * 1024 * 1024)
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
        if (saved.incarnation) {
          coverage.awaitingStorage = undefined;
          coverage.proof.acknowledgeInputs(coverage.proof.inputIds);
          coverage.persistedBlocked = saved.unpaired;
        }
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
    const sequence = ++this.sequence;
    const log = this.sessions.get(sessionId);
    if (log && !log.truncated) {
      const serialized = JSON.stringify(event) ?? "null";
      const bytes = Buffer.byteLength(serialized);
      if (
        log.bytes + bytes > this.limits.maxBytes ||
        log.events.length >= this.limits.maxEvents ||
        this.totalBytes + bytes > (this.limits.maxTotalBytes ?? 64 * 1024 * 1024)
      ) {
        // Never silently present an arbitrary tail as a complete conversation.
        // The caller falls back to the full durable log and exposes this flag.
        log.truncated = true;
        log.events = [];
        this.totalBytes -= log.bytes;
        log.bytes = 0;
      } else {
        // Own the wire value. Later changes to the worker message object must
        // not change a previously captured stream or invalidate its byte limit.
        log.events.push({ sequence, event: JSON.parse(serialized) });
        log.bytes += bytes;
        this.totalBytes += bytes;
      }
    }
    return { epoch: this.epoch, sequence };
  }

  finish(sessionId: string, requestId: string): void {
    const log = this.sessions.get(sessionId);
    if (!log) return;
    log.requests.delete(requestId);
    if (!log.requests.size) {
      this.totalBytes -= log.bytes;
      this.sessions.delete(sessionId);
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
    const log = this.sessions.get(sessionId);
    if (log) this.totalBytes -= log.bytes;
    this.sessions.delete(sessionId);
    const coverage = this.coverage.get(sessionId);
    if (coverage) this.coverageBytes -= coverage.proof.memoryBytes;
    this.coverage.delete(sessionId);
    this.persistence?.forget(sessionId);
  }

  /**
   * `endsBeforeRun` marks events that already stop before the active run (an
   * output journal's legacy base). The pre-run cut exists to drop the run's own
   * durable events, which the live overlay repeats; applied to such a prefix it
   * would instead strip a first run's session_meta written after the baseline.
   */
  snapshot<T>(sessionId: string, durableEvents: readonly T[], endsBeforeRun = false) {
    const log = this.sessions.get(sessionId);
    return {
      transcript:
        log && !log.truncated && !endsBeforeRun
          ? durableEvents.slice(0, log.baselineEvents)
          : durableEvents.slice(),
      streamCursor: { epoch: this.epoch, sequence: this.sequence },
      outputCoverage: this.outputCoverage(sessionId),
      ...(log
        ? { liveStream: { events: structuredClone(log.events), truncated: log.truncated } }
        : {}),
    };
  }

  clear(): void {
    this.sessions.clear();
    this.totalBytes = 0;
    for (const sessionId of this.coverage.keys()) this.retireCoverage(sessionId);
  }
}
