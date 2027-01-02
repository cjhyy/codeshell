import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { SessionOutputPublisher } from "@cjhyy/code-shell-core/internal";
import type { sessionPending } from "@cjhyy/code-shell-core/session-v2";

/** `sessions/open` and the directory row read these; nothing else decides "can still be answered". */
export type SessionPending = ReturnType<typeof sessionPending.parse>;
export type DecisionItem = { turnId: string; itemId: string };

/** One request somebody is still waiting on, as its producer announced it. */
export type LiveDecision = {
  sessionId: string;
  requestId: string;
  kind: "question" | "approval";
  /** The lifetime of whoever can still deliver an answer (a worker, a runtime start). */
  generation: number;
  runId?: string;
  toolCallId?: string;
  agentId?: string;
  sourceSessionId?: string;
  connectionId?: string;
  routeGeneration?: number;
  /** Same prompt, excluding the one flag Core clears on keepWaiting. */
  promptDigest?: string;
  keepWaitable?: boolean;
  continuation?: boolean;
  /** An ACK is outstanding. The ending is still owed. */
  submitted?: boolean;
  /** Private Host check for an external wait across the Main callback. */
  current?: () => boolean;
  promptToken?: string;
  /** Where the fold put this request. Absent until its producer or the index says. */
  item?: DecisionItem;
  /** After this the producer has ended it on its own. */
  expiresAt?: number;
  /** True when an `approval_requested` event is in the Session's history. */
  recorded?: boolean;
  /** A question that waits across turns, ended only by an answer or `question_closed`. */
  asynchronous?: boolean;
};

/** The event that completes a recorded request in its Session's history. */
export type DecisionTerminalEvent =
  | {
      type: "approval_resolved";
      requestId: string;
      decision: "approved" | "denied" | "expired" | "cancelled";
      decidedBy: { kind: "host" | "timeout" } | { kind: "user"; surface: string };
      runId?: string;
    }
  | {
      type: "question_closed";
      requestId: string;
      outcome: "cancelled" | "withdrawn" | "session_closed";
      runId?: string;
    };

type LedgerEntry = Pick<LiveDecision, "sessionId" | "requestId" | "kind" | "runId"> & {
  /** The producer's own ending, when that is what could not be written. */
  ending?: DecisionTerminalEvent;
};
/** Requests whose history still lacks an ending, kept across a Host restart. */
export type DecisionLedger = { read(): string | undefined; write(text: string): void };

const LEDGER_LIMIT = 4096;
const key = (sessionId: string, requestId: string) => JSON.stringify([sessionId, requestId]);
/** Only these leave a `waiting` item that nothing but a terminal event completes. */
const needsEnding = (decision: Pick<LiveDecision, "kind" | "recorded" | "asynchronous">) =>
  decision.kind === "approval" ? decision.recorded === true : decision.asynchronous === true;

/** Without a known ending, the waiting side is gone and nothing ended the request. */
function terminal({ kind, requestId, runId, ending }: LedgerEntry): DecisionTerminalEvent {
  if (ending) return ending;
  const run = runId ? { runId } : {};
  return kind === "approval"
    ? {
        type: "approval_resolved",
        requestId,
        decision: "expired",
        decidedBy: { kind: "host" },
        ...run,
      }
    : { type: "question_closed", requestId, outcome: "session_closed", ...run };
}

const DECISIONS = ["approved", "denied", "expired", "cancelled"];
const OUTCOMES = ["withdrawn", "cancelled", "session_closed"];
/** A producer's ending of exactly this request, or nothing. */
function endingOf(
  value: unknown,
  kind: LiveDecision["kind"],
  requestId: string,
): DecisionTerminalEvent | undefined {
  const event = value as Record<string, unknown> | null | undefined;
  if (!event || typeof event !== "object" || event.requestId !== requestId) return undefined;
  const known =
    kind === "approval"
      ? event.type === "approval_resolved" &&
        DECISIONS.includes(event.decision as string) &&
        !!event.decidedBy &&
        typeof event.decidedBy === "object"
      : event.type === "question_closed" && OUTCOMES.includes(event.outcome as string);
  return known ? (event as DecisionTerminalEvent) : undefined;
}

function parseLedger(text: string | undefined): LedgerEntry[] {
  if (!text) return [];
  let rows: unknown;
  try {
    rows = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row): LedgerEntry[] => {
    const { sessionId, requestId, kind, runId, ending } = (row ?? {}) as Record<string, unknown>;
    if (
      typeof sessionId !== "string" ||
      typeof requestId !== "string" ||
      (kind !== "approval" && kind !== "question") ||
      (runId !== undefined && typeof runId !== "string")
    )
      return [];
    const known = endingOf(ending, kind, requestId);
    return [
      { sessionId, requestId, kind, ...(runId ? { runId } : {}), ...(known && { ending: known }) },
    ];
  });
}

/**
 * The requests that still have a waiting side. Producers end their own
 * requests and write that ending themselves; this set only follows them. It
 * writes an ending itself in one case: the waiting side vanished (its worker
 * or runtime exited, or the Host restarted) and left a recorded request open.
 */
export class SessionLiveDecisions {
  private readonly live = new Map<string, LiveDecision>();
  /** Recorded requests without a known ending, including those still live. */
  private readonly owed = new Map<string, LedgerEntry>();
  private changes = 0;
  private readonly listeners = new Set<(id: string) => void>();
  onChange(listener: (id: string) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private changed(sessionId: string) {
    this.changes++;
    for (const listener of this.listeners) listener(sessionId);
  }
  private readonly retired = new Map<string, number>();
  private closedGeneration = -1;
  private ledgerUnreadable = false;

  constructor(
    private readonly options: {
      /** Appends to the Session's history. False when that Session no longer has one. */
      publish(sessionId: string, event: DecisionTerminalEvent): boolean;
      ledger?: DecisionLedger;
      now?: () => number;
    },
  ) {
    let stored: string | undefined;
    try {
      stored = options.ledger?.read();
    } catch {
      // A ledger that cannot be read is left as it is: nothing is written over it.
      this.ledgerUnreadable = true;
    }
    for (const entry of parseLedger(stored))
      this.owed.set(key(entry.sessionId, entry.requestId), entry);
  }

  /** Moves on every change of the live set, so a reader can tell its snapshot aged. */
  get revision(): number {
    this.prune();
    return this.changes;
  }

  /**
   * A producer announced a request. A repeated announcement of a live request
   * (a replay to a reconnecting client) changes nothing, and one that is
   * already past its deadline is never admitted.
   */
  open(decision: LiveDecision): boolean {
    const id = key(decision.sessionId, decision.requestId);
    this.prune();
    const previous = this.live.get(id);
    if (previous) {
      // Only Core's dated -> indefinite keepWaiting transition can change a live card.
      if (
        !previous.keepWaitable ||
        !decision.continuation ||
        previous.promptDigest !== decision.promptDigest ||
        previous.expiresAt === undefined ||
        decision.expiresAt !== undefined ||
        previous.generation !== decision.generation ||
        previous.connectionId !== decision.connectionId ||
        previous.routeGeneration !== decision.routeGeneration ||
        previous.runId !== decision.runId ||
        previous.agentId !== decision.agentId ||
        previous.sourceSessionId !== decision.sourceSessionId ||
        previous.toolCallId !== decision.toolCallId
      )
        return false;
      const { expiresAt: _deadline, keepWaitable: _extend, ...continued } = previous;
      this.live.set(id, continued);
      this.changed(decision.sessionId);
      return true;
    }
    if (
      decision.continuation ||
      decision.generation <= this.closedGeneration ||
      this.retired.get(id) === decision.generation
    )
      return false;
    if (
      decision.expiresAt !== undefined &&
      (!Number.isFinite(decision.expiresAt) || decision.expiresAt <= this.now())
    )
      return false;
    this.live.set(id, { ...decision });
    this.changed(decision.sessionId);
    if (needsEnding(decision)) {
      // Its producer could write just now, so an earlier ending may fit too.
      this.recover();
      const { sessionId, requestId, kind, runId } = decision;
      this.owed.set(id, { sessionId, requestId, kind, ...(runId ? { runId } : {}) });
      this.save();
    }
    return true;
  }

  /** Do not retire the ledger entry before ACK or unlock it on lease timeout. */
  submitted(sessionId: string, requestId: string, value: boolean) {
    this.prune();
    const decision = this.live.get(key(sessionId, requestId));
    if (!decision || !!decision.submitted === value) return;
    this.live.set(key(sessionId, requestId), { ...decision, submitted: value });
    this.changed(decision.sessionId);
  }

  private retire(id: string) {
    const decision = this.live.get(id);
    if (!decision) return false;
    if (!decision.promptToken) this.retired.set(id, decision.generation);
    return this.live.delete(id);
  }

  /** Take copies. Storage can refine addresses but cannot write back over a newer waiter. */
  snapshot(sessionId: string) {
    this.prune();
    // Entries are replaced on change. Compare identities so a reused requestId
    // cannot revive a reply. No revision table survives the last reader.
    const selected = [...this.live.values()].filter(
      (d) => d.sessionId === sessionId && !d.submitted,
    );
    const current = () => {
      this.prune();
      let i = 0;
      for (const decision of this.live.values()) {
        if (decision.sessionId === sessionId && !decision.submitted && decision !== selected[i++])
          return false;
      }
      return i === selected.length;
    };
    return { revision: this.changes, waiters: selected.map((d) => ({ ...d })), current };
  }

  /**
   * The producer ended the request. It recorded that itself, unless it hands
   * over the ending it could not write: that one stays owed, with its real
   * outcome, until this Host has written it. Safe to repeat.
   */
  settle(sessionId: string, requestId: string, unwritten?: unknown): boolean {
    const id = key(sessionId, requestId);
    const known = this.retire(id);
    if (known) this.changed(sessionId);
    const entry = this.owed.get(id);
    if (!entry) return known;
    const ending = endingOf(unwritten, entry.kind, requestId);
    // A repeated notice without the event must not drop an ending still owed.
    if (!ending && entry.ending) return known;
    if (ending) {
      const owed = { ...entry, ending };
      this.owed.set(id, owed);
      if (!this.end(owed)) {
        this.save();
        return known;
      }
    }
    this.owed.delete(id);
    this.save();
    return known;
  }

  /** The index found where a request without an announced address was folded. */
  locate(sessionId: string, requestId: string, item: DecisionItem): boolean {
    const decision = this.live.get(key(sessionId, requestId));
    if (!decision) return false;
    if (decision.item?.turnId === item.turnId && decision.item.itemId === item.itemId) return true;
    this.live.set(key(sessionId, requestId), { ...decision, item: { ...item } });
    this.changed(decision.sessionId);
    return true;
  }

  /**
   * The Session is being removed or handed to a producer that ends its own
   * requests: stop tracking it and write nothing.
   */
  forgetSession(sessionId: string): void {
    this.drop((decision) => decision.sessionId === sessionId, false);
  }

  /** Nobody of this Session can answer any more; its open requests get their ending. */
  closeSession(sessionId: string): void {
    this.drop((decision) => decision.sessionId === sessionId, true);
  }

  /** Everything raised up to this generation lost its waiting side. */
  closeGeneration(generation: number): void {
    this.drop((decision) => decision.generation <= generation, true);
    this.closedGeneration = Math.max(this.closedGeneration, generation);
    for (const [id, epoch] of this.retired) if (epoch <= generation) this.retired.delete(id);
  }

  /**
   * After a restart nothing is waiting. Give every request the previous Host
   * left open its ending, once: an entry leaves the ledger only after its
   * event is written or its Session is gone, and a failed write is retried
   * by the next call. A newly recorded request also calls this.
   */
  recover(): void {
    let changed = false;
    for (const [id, entry] of [...this.owed]) {
      if (this.live.has(id)) continue;
      if (this.end(entry)) {
        this.owed.delete(id);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  /** Requests of one Session that can be answered now. `unlocated` have no address yet. */
  pending(sessionId: string): {
    pending: SessionPending;
    unlocated: string[];
    revision: number;
  } {
    this.prune();
    const pending: SessionPending = { questions: [], approvals: [] };
    const unlocated: string[] = [];
    for (const decision of this.live.values()) {
      if (decision.sessionId !== sessionId || decision.submitted) continue;
      if (!decision.item) {
        unlocated.push(decision.requestId);
        continue;
      }
      (decision.kind === "question" ? pending.questions : pending.approvals).push({
        requestId: decision.requestId,
        ...decision.item,
      });
    }
    return { pending, unlocated, revision: this.changes };
  }

  /** The directory row's counts: every waiting request, located or not. */
  counts(sessionId: string): { pendingQuestions: number; pendingApprovals: number } {
    this.prune();
    const counts = { pendingQuestions: 0, pendingApprovals: 0 };
    for (const decision of this.live.values())
      if (decision.sessionId === sessionId && !decision.submitted)
        counts[decision.kind === "question" ? "pendingQuestions" : "pendingApprovals"]++;
    return counts;
  }

  find(sessionId: string, requestId: string): LiveDecision | undefined {
    this.prune();
    const decision = this.live.get(key(sessionId, requestId));
    return decision && { ...decision };
  }

  private now() {
    return (this.options.now ?? Date.now)();
  }

  /** A deadline is the producer's: it records the expiry, this only stops offering it. */
  private prune() {
    const now = this.now();
    let changed = false;
    for (const [id, decision] of this.live) {
      const expired = decision.expiresAt !== undefined && decision.expiresAt <= now;
      if (decision.current) {
        // Main still owns the terminal decision. Do not discard the ledger
        // between withdrawal/timeout and the mirrored ending.
        if (!decision.submitted && (expired || !decision.current())) {
          // Drop references to the runtime while a late mirror still owes the ending.
          const { current: _gone, ...rest } = decision;
          this.live.set(id, { ...rest, submitted: true });
          this.changed(decision.sessionId);
        }
      } else if (expired && !decision.submitted) {
        this.retire(id);
        this.changed(decision.sessionId);
        changed = this.owed.delete(id) || changed;
      }
    }
    if (changed) this.save();
  }

  private drop(matches: (decision: LiveDecision) => boolean, write: boolean) {
    // A deadline that passed while its producer lived was recorded by that producer.
    this.prune();
    let changed = false;
    for (const [id, decision] of [...this.live]) {
      if (!matches(decision)) continue;
      this.retire(id);
      this.changed(decision.sessionId);
      const entry = this.owed.get(id);
      if (!entry) continue;
      // An ending that could not be written stays owed for `recover`.
      if (!write || this.end(entry)) {
        this.owed.delete(id);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  /** True when the entry needs no further attempt. */
  private end(entry: LedgerEntry): boolean {
    try {
      this.options.publish(entry.sessionId, terminal(entry));
      return true;
    } catch {
      return false;
    }
  }

  private save() {
    if (!this.options.ledger || this.ledgerUnreadable) return;
    // Oldest first out: an entry dropped here only loses its late ending.
    const rows = [...this.owed.values()].slice(-LEDGER_LIMIT);
    try {
      this.options.ledger.write(JSON.stringify(rows));
    } catch {
      // The ledger only serves the next start; the live set stays correct.
    }
  }
}

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

/**
 * Core's `agent/approvalRequest` parameters as a waiting request, with the
 * address Core announced. Undefined for a host loopback: every reserved tool
 * name but the question channel is answered by a host, never by a person.
 */
export function announcedDecision(
  params: Record<string, unknown>,
  generation: number,
): LiveDecision | undefined {
  const sessionId = text(params.sessionId);
  const requestId = text(params.requestId);
  const request = (params.request ?? {}) as { toolName?: unknown; args?: unknown };
  const toolName = text(request.toolName);
  if (!sessionId || !requestId || !toolName) return undefined;
  const question = toolName === "__ask_user__";
  if (!question && toolName.startsWith("__")) return undefined;
  const args = (request.args ?? {}) as Record<string, unknown>;
  const { turnId, itemId } = (params.item ?? {}) as Record<string, unknown>;
  const item =
    typeof turnId === "string" && typeof itemId === "string" ? { turnId, itemId } : undefined;
  const toolCallId = question ? text(args.toolCallId) : text(params.toolCallId);
  const runId = text(params.runId) ?? item?.turnId;
  const continuation =
    question &&
    args.skippable === true &&
    args.asynchronous !== true &&
    args.keepWaitable !== true &&
    params.expiresAt === undefined;
  const keepWaitable = question && args.keepWaitable === true;
  const promptDigest =
    (continuation || keepWaitable) &&
    createHash("sha256")
      .update(JSON.stringify({ ...request, args: { ...args, keepWaitable: undefined } }))
      .digest("hex");

  return {
    sessionId,
    requestId,
    kind: question ? "question" : "approval",
    generation,
    ...(item && { item }),
    ...(runId && { runId }),
    ...(text(params.sourceSessionId) && { sourceSessionId: text(params.sourceSessionId) }),
    ...(text(params.agentId) && { agentId: text(params.agentId) }),
    ...(text(params.connectionId) && { connectionId: text(params.connectionId) }),
    ...(typeof params.generation === "number" && { routeGeneration: params.generation }),
    ...(promptDigest && { promptDigest }),
    ...(keepWaitable && { keepWaitable: true }),
    ...(continuation && { continuation: true }),
    ...(toolCallId ? { toolCallId } : {}),
    ...(typeof params.expiresAt === "number" ? { expiresAt: params.expiresAt } : {}),
    ...(params.recorded === true ? { recorded: true } : {}),
    ...(question && args.asynchronous === true ? { asynchronous: true } : {}),
  };
}

/**
 * Appends a Host-written decision event to a Session's history with this
 * Host's own producer. Returns false for a Session that has no history to
 * write to; any other failure throws.
 */
export function decisionEventPublisher(root: (sessionId: string) => string) {
  const publisher = new SessionOutputPublisher(root, "host");
  return (sessionId: string, event: DecisionTerminalEvent | Record<string, unknown>): boolean => {
    const published = publisher.project(sessionId, event) as { outputCursor?: unknown };
    return typeof published.outputCursor === "string";
  };
}

/** The ledger as one private file, replaced whole so a crash leaves the old or the new list. */
export function fileDecisionLedger(path: string): DecisionLedger {
  return {
    read() {
      try {
        return readFileSync(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    write(text) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const next = `${path}.${process.pid}.tmp`;
      writeFileSync(next, text, { mode: 0o600 });
      renameSync(next, path);
    },
  };
}
