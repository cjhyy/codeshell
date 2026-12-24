import { createHash } from "node:crypto";
import type { PetLongTask } from "@cjhyy/code-shell-pet";
import type {
  ImDecision,
  ImDecisionDeliveryResolver,
  ImDecisionVia,
  PetImDecisionsOptions,
} from "./pet-im-decisions.js";

/**
 * Decision prompts for desktop external runtimes (Codex / Claude Code run in
 * Main). Their tool approvals and questions never reach the worker: they wait
 * in `ExternalRuntimeApprovals`, which denies each one unanswered after ten
 * minutes. This module turns those pending prompts into the same `ImDecision`s
 * the worker's requests become, so `PetImDecisions` prompts, escalates,
 * expires and answers both alike; only where a decision is read from, how it
 * is answered and how its liveness is judged differ, and that is decided by
 * the request id (`ExternalDecisionSource.isExternalRequest`), never by worker state.
 */

/** What an external runtime asks, as its approval router keeps it. */
export interface PetExternalApprovalRequest {
  toolName: string;
  [key: string]: unknown;
}

/** One unresolved prompt of the router. */
export interface PetExternalPendingApproval {
  sessionId: string;
  requestId: string;
  request: PetExternalApprovalRequest;
  createdAt: number;
  /** When it is denied unanswered. */
  expiresAt: number;
}

/** A prompt appeared, or stopped waiting and why. */
export type PetExternalApprovalEvent =
  | {
      type: "requested";
      sessionId: string;
      requestId: string;
      request: PetExternalApprovalRequest;
    }
  | {
      type: "resolved";
      sessionId: string;
      requestId: string;
      cause: "answered" | "timed_out" | "cancelled";
    };

type PresentCodexApproval = (
  method: string,
  params: unknown,
) => { description: string; args: Record<string, unknown> };

/** The approval router as Main reads and answers it (`ExternalRuntimeApprovals`). */
export interface ExternalDecisionApprovals {
  pendingAll(): PetExternalPendingApproval[];
  /** Answer without a window id, as Main; false when it is no longer pending. `via`: who answered. */
  settle(
    requestId: string,
    decision: { approved: boolean; answer?: string; reason?: string; explanation?: string },
    callerWebContentsId?: number,
    via?: ImDecisionVia,
  ): boolean;
  /** Deny it as timed out (its deadline passed), exactly as the router's own timer would. */
  expire(requestId: string): boolean;
}

/** What main hands the notice wiring: the router once it started, and its changes. */
export interface ExternalDecisionSource {
  approvals(): ExternalDecisionApprovals | null | undefined;
  /** The router minted this request id; no worker request id is ever one of them. */
  isExternalRequest(requestId: string): boolean;
  /** Readable text for a Codex native approval that came without its own. */
  presentCodexApproval: PresentCodexApproval;
  /** Every prompt appearing and retiring (`ExternalRuntimeModule.subscribeApprovals`). */
  subscribe(listener: (event: PetExternalApprovalEvent) => void): () => void;
}

/**
 * Where an external decision stands, in `PetImDecisions`' terms: still
 * waiting, answered (anywhere), denied at its deadline, or dropped because
 * its runtime or window went away. Undefined: not known here (Main restarted).
 */
export type ExternalDecisionStatus = "pending" | "resolved" | "expired" | "cancelled";

type ImAnswer = Parameters<PetImDecisionsOptions["approve"]>[1];

export interface PetExternalDecisions {
  /** A desktop external runtime's request (not the worker's). */
  isExternal(sessionId: string, requestId: string): boolean;
  status(sessionId: string, requestId: string): ExternalDecisionStatus | undefined;
  /** The pending external decisions that have somewhere to be prompted. */
  read(): Promise<ImDecision[]>;
  /** Settle the prompt in the router; throws when it is no longer pending. `via`: who answered. */
  approve(entry: ImDecision, decision: ImAnswer, via?: ImDecisionVia): Promise<void>;
  dispose(): void;
}

/** How long a retired prompt's outcome is remembered, for the prompt's own ending. */
const RESOLUTION_MEMORY_MS = 30 * 60_000;
const RESOLUTION_MEMORY_MAX = 500;

/** Codex's native approvals carry `{ method, params }`; the service adds description/args. */
const CODEX_NATIVE_TOOL = "Codex native tool";

export function createExternalDecisions(deps: {
  source?: ExternalDecisionSource;
  tasks: () => readonly PetLongTask[] | Promise<readonly PetLongTask[]>;
  deliveryFor: ImDecisionDeliveryResolver;
  title: (sessionId: string) => string | undefined;
  /** A prompt appeared or retired (after its outcome is recorded here). */
  onChange: (event: PetExternalApprovalEvent) => void;
  now?: () => number;
}): PetExternalDecisions {
  const now = deps.now ?? Date.now;
  const resolutions = new Map<
    string,
    { sessionId: string; status: ExternalDecisionStatus; at: number }
  >();
  const remember = (event: Extract<PetExternalApprovalEvent, { type: "resolved" }>): void => {
    const at = now();
    for (const [id, entry] of resolutions)
      if (at - entry.at > RESOLUTION_MEMORY_MS || resolutions.size >= RESOLUTION_MEMORY_MAX)
        resolutions.delete(id);
    resolutions.set(event.requestId, {
      sessionId: event.sessionId,
      status:
        event.cause === "timed_out"
          ? "expired"
          : event.cause === "cancelled"
            ? "cancelled"
            : "resolved",
      at,
    });
  };
  const pending = (): PetExternalPendingApproval[] => {
    try {
      return deps.source?.approvals()?.pendingAll() ?? [];
    } catch {
      return [];
    }
  };
  // Without a source there is no external runtime, so no request is one of its own.
  const isExternalRequest = (requestId: string): boolean =>
    deps.source?.isExternalRequest(requestId) === true;
  const find = (sessionId: string, requestId: string) =>
    pending().find((entry) => entry.sessionId === sessionId && entry.requestId === requestId);
  const unsubscribe = deps.source?.subscribe((event) => {
    if (event.type === "resolved") remember(event);
    deps.onChange(event);
  });

  return {
    isExternal: (_sessionId, requestId) => isExternalRequest(requestId),
    status(sessionId, requestId) {
      if (!isExternalRequest(requestId)) return undefined;
      if (find(sessionId, requestId)) return "pending";
      const resolved = resolutions.get(requestId);
      return resolved?.sessionId === sessionId ? resolved.status : undefined;
    },
    async read() {
      const source = deps.source;
      if (!source) return [];
      const tasks = await deps.tasks();
      const result: ImDecision[] = [];
      for (const item of pending()) {
        const task = tasks.find(
          (entry) =>
            entry.sessionId === item.sessionId &&
            !["completed", "failed", "cancelled"].includes(entry.status),
        );
        const entry = await deps.deliveryFor(item.sessionId, task);
        if (!entry) continue;
        const title = deps.title(item.sessionId);
        result.push({
          code: externalDecisionCode(item.sessionId, item.requestId),
          createdAt: item.createdAt,
          expiresAt: item.expiresAt,
          ...(title ? { title } : {}),
          ...(task ? { task } : {}),
          delivery: {
            ruleIds: entry.ruleIds,
            attention: entry.attention,
            channel: entry.channel,
            target: entry.target,
            ...(entry.requiresAway ? { requiresAway: true } : {}),
            reply: entry.reply,
          },
          envelope: {
            sessionId: item.sessionId,
            requestId: item.requestId,
            expiresAt: item.expiresAt,
            request: externalDecisionRequest(item.request, source.presentCodexApproval),
          },
        });
      }
      return result;
    },
    async approve(entry, decision, via) {
      const { sessionId, requestId } = entry.envelope;
      const approvals = deps.source?.approvals();
      // By request id alone the router would settle any Session's prompt.
      if (!approvals || !find(sessionId, requestId))
        throw new Error("the external runtime's prompt is no longer pending");
      // Mimi's deadline timer won the race: a timeout, so desktop and phone say so.
      const settled =
        decision.failure === "timed_out"
          ? approvals.expire(requestId)
          : approvals.settle(
              requestId,
              {
                approved: decision.approved,
                ...(decision.answer !== undefined ? { answer: decision.answer } : {}),
                ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
                ...(decision.explanation !== undefined
                  ? { explanation: decision.explanation }
                  : {}),
              },
              undefined,
              via,
            );
      if (!settled) throw new Error("the external runtime's prompt is no longer pending");
    },
    dispose() {
      unsubscribe?.();
    },
  };
}

/** Bound to the Session and the router's request id; never equal to a worker request's code. */
export function externalDecisionCode(sessionId: string, requestId: string): string {
  return createHash("sha256")
    .update(JSON.stringify(["external", sessionId, requestId]))
    .digest("hex")
    .slice(0, 12)
    .toUpperCase();
}

/**
 * The request as a prompt reads it. A question is never skippable or kept
 * open here (the runtime denies it at its deadline). A Codex native approval
 * already carries a description and readable args (`ExternalDecisionSource.presentCodexApproval`).
 */
export function externalDecisionRequest(
  request: PetExternalApprovalRequest,
  presentCodexApproval: PresentCodexApproval,
): ImDecision["envelope"]["request"] {
  const description = typeof request.description === "string" ? request.description : undefined;
  const args = record(request.args);
  if (request.toolName === "__ask_user__") {
    const { skippable: _skippable, autoResolveMs: _autoResolveMs, ...rest } = args ?? {};
    const question =
      typeof rest.question === "string" && rest.question.trim()
        ? rest.question
        : (description ?? "需要你的回答");
    return {
      toolName: "__ask_user__",
      ...(description ? { description } : {}),
      args: { ...rest, question },
    };
  }
  // A request raised without the service's presentation (description/args).
  if (!args && request.toolName === CODEX_NATIVE_TOOL && typeof request.method === "string")
    return {
      toolName: CODEX_NATIVE_TOOL,
      ...presentCodexApproval(request.method, request.params),
    };
  return {
    toolName: request.toolName,
    ...(description ? { description } : {}),
    args: args ?? {},
  };
}

/**
 * `PetImDecisions`' read and answer, over both the worker's decisions and the
 * external runtimes': each answer goes back to where its decision waits. One
 * source that cannot be read leaves the other's decisions in the read (and is
 * logged); its own are then unseen, not ended (`unreadDecisions`).
 */
export function withExternalDecisions(
  external: Pick<PetExternalDecisions, "approve" | "isExternal"> &
    Pick<PetImDecisionsOptions, "read">,
  native: Pick<PetImDecisionsOptions, "read" | "approve" | "keepWaiting">,
  onReadError?: (source: "native" | "external", error: unknown) => void,
): Pick<
  PetImDecisionsOptions,
  "read" | "approve" | "keepWaiting" | "isExternal" | "unreadDecisions"
> {
  const owns = (entry: ImDecision) =>
    external.isExternal(entry.envelope.sessionId, entry.envelope.requestId);
  const keepWaiting = native.keepWaiting;
  /** The sources the last read could not see. */
  let unread = { native: false, external: false };
  const observations = new WeakMap<ImDecision[], typeof unread>();
  const readSource = async (
    missed: typeof unread,
    source: "native" | "external",
    read: () => ImDecision[] | Promise<ImDecision[]>,
  ) => {
    try {
      return await read();
    } catch (error) {
      missed[source] = true;
      try {
        onReadError?.(source, error);
      } catch {
        // Logging must not cost the other source its decisions.
      }
      return [];
    }
  };
  return {
    read: async () => {
      const missed = { native: false, external: false };
      const rows = (
        await Promise.all([
          readSource(missed, "native", () => native.read()),
          readSource(missed, "external", () => external.read()),
        ])
      ).flat();
      unread = missed;
      observations.set(rows, missed);
      return rows;
    },
    unreadDecisions: (items) => {
      const missed = items ? (observations.get(items) ?? unread) : unread;
      if (!missed.native && !missed.external) return undefined;
      return (sessionId, requestId) =>
        external.isExternal(sessionId, requestId) ? missed.external : missed.native;
    },
    approve: (entry, decision, via) =>
      owns(entry) ? external.approve(entry, decision, via) : native.approve(entry, decision, via),
    ...(keepWaiting
      ? {
          keepWaiting: (entry: ImDecision) =>
            owns(entry)
              ? Promise.reject(new Error("an external runtime's prompt cannot wait longer"))
              : keepWaiting(entry),
        }
      : {}),
    isExternal: external.isExternal,
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
