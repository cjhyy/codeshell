/**
 * The durable record of approvals a person was asked for, and of questions
 * that ended without an answer. Requests answered by policy never reach this.
 */
import type { ApprovalRequest, ApprovalResult } from "../types.js";
import type {
  ApprovalDecider,
  ApprovalDecision,
  SessionItemEvent,
} from "../session/item-fold/events.js";

/** A person's surface, or `host` for an answer no person gave. */
export type DecisionSurface = Extract<ApprovalDecider, { kind: "user" }>["surface"] | "host";
const SURFACES: readonly DecisionSurface[] = [
  "desktop",
  "mobile",
  "hub",
  "tui",
  "im",
  "other",
  "host",
];

export function decisionSurface(value: unknown): DecisionSurface | undefined {
  return SURFACES.find((surface) => surface === value);
}

/** Arguments that say what a call acts on, most telling first. */
const TARGETS = ["command", "file_path", "path", "url", "pattern", "query"];

/** The recorded text of a request: its description, and what it acts on if that is not in it. */
function recordedAction({ description, args }: ApprovalRequest): string {
  const target = TARGETS.map((key) => args?.[key]).find(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
  if (!target || description.includes(target)) return description;
  return description ? `${target}\n\n${description}` : target;
}

/** What the asking tool call is, when its executor said so. */
export type DecisionOrigin = { toolCallId?: string };

type DecisionEvent = Extract<
  SessionItemEvent,
  { type: "approval_requested" | "approval_resolved" | "question_closed" }
>;

/** Where the fold puts a top-level request of the run `runId`. */
export type DecisionItem = { turnId: string; itemId: string };

type Failure = Extract<ApprovalResult, { approved: false }>["failure"];

function settled(
  decision: unknown,
  surface: DecisionSurface,
): { decision: ApprovalDecision; decidedBy: ApprovalDecider } {
  const result = decision as ApprovalResult | null;
  const user: ApprovalDecider = surface === "host" ? { kind: "host" } : { kind: "user", surface };
  if (result && typeof result === "object" && result.approved)
    return { decision: "approved", decidedBy: user };
  const failure: Failure =
    result && typeof result === "object" && !result.approved ? result.failure : undefined;
  if (failure === "timed_out") return { decision: "expired", decidedBy: { kind: "timeout" } };
  if (failure === undefined || failure === "denied") return { decision: "denied", decidedBy: user };
  return { decision: "cancelled", decidedBy: { kind: "host" } };
}

/**
 * The address of a request's item for the notification that announces it.
 * A tool approval is its own item, keyed by the request. A question is the
 * item of the tool call that asked it. Only a run that has been observed and a
 * request raised by the Session itself can be addressed: an event without a
 * run falls to the latest turn, and a call inside a sub-agent is keyed by that
 * agent, neither of which is known here.
 */
export function decisionItem(input: {
  kind: "approval" | "question";
  requestId: string;
  runId?: string;
  toolCallId?: string;
}): DecisionItem | undefined {
  if (!input.runId) return undefined;
  if (input.kind === "approval") return { turnId: input.runId, itemId: input.requestId };
  return input.toolCallId ? { turnId: input.runId, itemId: input.toolCallId } : undefined;
}

export class DecisionJournal {
  private readonly open = new Map<string, { sessionId: string; runId?: string }>();
  private readonly surfaces = new Map<string, DecisionSurface>();
  private readonly unwritten = new Map<string, DecisionEvent>();

  constructor(private readonly publish: (sessionId: string, event: DecisionEvent) => void) {}

  /** A person is now being asked. Returns whether the request was recorded. */
  requested(
    sessionId: string,
    requestId: string,
    request: ApprovalRequest,
    link: { runId?: string; agentId?: string } & DecisionOrigin,
  ): boolean {
    if (this.open.has(requestId)) return false;
    this.open.set(requestId, { sessionId, ...(link.runId ? { runId: link.runId } : {}) });
    const written = this.write(sessionId, {
      type: "approval_requested",
      requestId,
      toolName: request.toolName,
      action: recordedAction(request),
      risk: request.riskLevel,
      ...(link.agentId && { agentId: link.agentId }),
      ...(link.toolCallId ? { toolCallId: link.toolCallId } : {}),
      ...(link.runId ? { runId: link.runId } : {}),
    });
    // An unrecorded request gets no ending either.
    if (!written) this.open.delete(requestId);
    return written;
  }

  /** The client that carried a person's answer said where it was given. */
  decidedOn(requestId: string, surface: DecisionSurface | undefined): void {
    if (surface && this.open.has(requestId)) this.surfaces.set(requestId, surface);
  }

  /** Any end of a recorded request. A second end, or an unrecorded one, writes nothing. */
  resolved(requestId: string, decision: unknown) {
    const request = this.open.get(requestId);
    if (!request) return;
    this.open.delete(requestId);
    const surface = this.surfaces.get(requestId) ?? "other";
    this.surfaces.delete(requestId);
    const outcome = settled(decision, surface);
    const written = this.end(request.sessionId, {
      type: "approval_resolved",
      requestId,
      ...outcome,
      ...(request.runId ? { runId: request.runId } : {}),
    });
    if (written && outcome.decidedBy.kind === "user") return outcome.decision;
  }

  /** A question that waits across turns ended without an answer. */
  questionClosed(sessionId: string, requestId: string, decision: unknown, runId?: string): void {
    const result = decision as ApprovalResult | null;
    const failure: Failure =
      result && typeof result === "object" && !result.approved ? result.failure : undefined;
    this.end(sessionId, {
      type: "question_closed",
      requestId,
      outcome:
        failure === "session_closed"
          ? "session_closed"
          : failure === "cancelled"
            ? "cancelled"
            : "withdrawn",
      ...(runId ? { runId } : {}),
    });
  }

  /**
   * An ending that could not be written, once. The notification that ends the
   * request carries it, so whoever keeps the record can still write it.
   */
  takeUnwritten(requestId: string): DecisionEvent | undefined {
    const event = this.unwritten.get(requestId);
    this.unwritten.delete(requestId);
    return event;
  }

  private end(sessionId: string, event: DecisionEvent): boolean {
    if (this.write(sessionId, event)) return true;
    this.unwritten.set(event.requestId, event);
    return false;
  }

  private write(sessionId: string, event: DecisionEvent): boolean {
    try {
      this.publish(sessionId, event);
      return true;
    } catch {
      // The record follows the decision; it never decides or blocks it.
      return false;
    }
  }
}
