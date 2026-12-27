/**
 * Routing tool approvals for externally-driven sessions to the renderer.
 *
 * On the native path an approval travels worker → preload → renderer, and the
 * renderer answers over `agent/approve` back into the worker. An external
 * runtime has no worker, so without this the `SessionToolHost` gets no
 * `approvalBackend` at all — and an `ask` decision then fails closed with no
 * prompt. That is safe, but it reads to the user as "Codex just can't do
 * anything": the model tries to run a command, is silently refused, and gives
 * up. Safe and unusable is still a defect.
 *
 * The design goal here is that the RENDERER CANNOT TELL THE DIFFERENCE. It
 * receives the same `{ sessionId, requestId, request }` envelope, renders the
 * same dialog, and answers with the same `approve(...)` call. Only the
 * transport underneath differs, so there is exactly one approval UI to keep
 * correct — a second one would drift, and the drift would be silent.
 */
import { SessionApprovals } from "@cjhyy/code-shell-host/session-v2";
import type {
  ExternalPromptOrigin,
  ExternalApprovalDecision,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type { BrowserWindow } from "electron";
import { randomUUID } from "node:crypto";
import { validStructuredQuestionAnswer } from "../shared/structured-question-answer.js";
import { dlog } from "./desktop-logger.js";
import {
  approvalLogEntry,
  approvalLogSubject,
  deliveredDecision,
  recordAfterDelivery,
  type ApprovalLogEntry,
  type ApprovalLogRuntime,
  type ApprovalLogSink,
  type ApprovalLogVia,
  type ApprovalLogViaSource,
} from "../shared/approval-log.js";

/** Mirrors core's ApprovalRequest closely enough for the wire. */
export interface ExternalApprovalRequest {
  toolName: string;
  riskLevel?: "low" | "medium" | "high";
  /** Private Host requester wants withdrawal and delivery failures as typed outcomes. */
  reportFailure?: true;
  /**
   * Only a person's own click in a window of this app may approve it: never a
   * phone, an IM reply or an automatic answer. Those surfaces are not shown it.
   */
  windowOnly?: true;
  [key: string]: unknown;
}

/** Every external request id starts with this, so no native (worker) request id can collide. */
export const EXTERNAL_APPROVAL_ID_PREFIX = "external-approval-";

/** A request id minted here (a desktop external runtime's approval or question). */
export function isExternalApprovalRequestId(requestId: string): boolean {
  return requestId.startsWith(EXTERNAL_APPROVAL_ID_PREFIX);
}

/** Why a prompt stopped waiting: someone answered it, its deadline passed, or its runtime/window went away. */
export type ExternalApprovalCause = "answered" | "timed_out" | "cancelled";

/** One unresolved prompt, as Main reads it (Mimi's IM decision prompts). */
export interface ExternalPendingApproval {
  sessionId: string;
  requestId: string;
  request: ExternalApprovalRequest;
  createdAt: number;
  /** When it is denied unanswered. */
  expiresAt: number;
}

/** Main-owned notifications; consumers still authorize each receiving viewer. */
export type ExternalApprovalEvent =
  | {
      type: "requested";
      origin?: ExternalPromptOrigin;
      expiresAt?: number;
      sessionId: string;
      requestId: string;
      ownerWebContentsId?: number;
      request: ExternalApprovalRequest;
    }
  | {
      type: "resolved";
      origin?: ExternalPromptOrigin;
      sessionId: string;
      requestId: string;
      ownerWebContentsId?: number;
      cause: ExternalApprovalCause;
      approved?: boolean;
      answer?: string;
      /** Where a person answered, when the caller already knew. */
      via?: ApprovalLogVia["kind"];
    };

const MAX_APPROVAL_RESPONSE_CHARS = 512 * 1024;

function boundedResponseText(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_APPROVAL_RESPONSE_CHARS;
}

export function parseExternalApprovalDecision(
  payload: Record<string, unknown> | null | undefined,
): ExternalApprovalDecision {
  const approved = payload?.approved === true;
  return {
    approved,
    ...(boundedResponseText(payload?.reason) ? { reason: payload.reason } : {}),
    ...(boundedResponseText(payload?.answer) ? { answer: payload.answer } : {}),
    // The native transport's preload turns a session/project choice into
    // `always`; without it the scope is answered and never remembered.
    ...(approved && (payload?.scope === "session" || payload?.scope === "project")
      ? { always: true }
      : {}),
    ...(payload?.scope === "once" || payload?.scope === "session" || payload?.scope === "project"
      ? { scope: payload.scope }
      : {}),
    ...(payload?.pathScope === "file" ||
    payload?.pathScope === "dir" ||
    payload?.pathScope === "tool"
      ? { pathScope: payload.pathScope }
      : {}),
  };
}

/** The runtime start a prompt came from, as the approval log names it. */
export interface ExternalApprovalRuntime {
  /** Absent for a runtime the log has no name for. */
  kind?: ApprovalLogRuntime;
  cwd: string;
}

/** Each runtime kind the log names. Any other is kept without one, never as a guess. */
const LOG_RUNTIMES: Readonly<Record<string, ApprovalLogRuntime>> = Object.freeze({
  "claude-code": "claude",
  codex: "codex",
});

interface Pending {
  requestId: string;
  origin?: ExternalPromptOrigin;
  sessionId: string;
  request: ExternalApprovalRequest;
  reportFailure?: true;
  runtime?: ExternalApprovalRuntime;
  /** Only desktop delivery can move. A paired selection cannot follow it. */
  targetWebContentsId?: number;
  originalWebContentsId?: number;
  createdAt: number;
  expiresAt: number;
  resolve: (decision: ExternalApprovalDecision) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  /** Asked by background work that outlives the turn. */
  detached?: true;
  withdraw(): void;
}

/**
 * How long a prompt waits before failing closed.
 *
 * Long, because the user may genuinely be away — but NOT unbounded: an
 * abandoned prompt otherwise pins the runtime's turn forever, and the tool call
 * behind it holds whatever resources it acquired.
 */
export const APPROVAL_TIMEOUT_MS = 10 * 60_000;

const WITHDRAWN_REASON = "the request was withdrawn before the prompt was answered";

/**
 * A window's answer (`externalRuntime:approvalDecision`). Only a person's own
 * click is marked `manual` and logged; full access answering for them is not.
 */
export function settleWindowDecision(
  approvals: Pick<ExternalRuntimeApprovals, "settle"> | null | undefined,
  payload: Record<string, unknown> | null | undefined,
  senderWebContentsId: number,
): boolean {
  const requestId = typeof payload?.requestId === "string" ? payload.requestId : "";
  const decision = parseExternalApprovalDecision(payload);
  return (
    !!requestId &&
    !!approvals?.settle(
      requestId,
      decision,
      senderWebContentsId,
      payload?.manual === true ? { kind: "desktop" } : undefined,
      decision.answer === undefined && typeof payload?.answer === "string"
        ? payload.answer
        : undefined,
    )
  );
}

export class ExternalRuntimeApprovals {
  private readonly pending = new SessionApprovals<Pending>("producer");
  private readonly observers = new Set<(event: ExternalApprovalEvent) => void>();

  hasPendingSession(sessionId: string): boolean {
    return this.pending.snapshot().some((entry) => entry.sessionId === sessionId);
  }

  constructor(
    private readonly deps: {
      /** Windows that may display a prompt. */
      windows: () => Iterable<BrowserWindow>;
      /** The window owning a session, when one is known. */
      ownerWebContentsId?: (sessionId: string) => number | undefined;
      /** Test seam; production prompts retain the ten-minute deadline. */
      timeoutMs?: number;
      /** Mirrors successful prompts and their retirement without granting response authority. */
      onPendingChange?: (event: ExternalApprovalEvent) => void;
      /** Test seam: the clock a prompt's `createdAt` / deadline is read from. */
      now?: () => number;
      /** Desktop's local log of people's answers; a record that fails is only reported. */
      approvalLog: ApprovalLogSink;
    },
  ) {}

  /**
   * This router as one runtime start asks: every prompt it raises names that
   * runtime and its workspace in the approval log. Runtime starts get only this.
   */
  forRuntime(kind: string, cwd: string): Pick<ExternalRuntimeApprovals, "request"> {
    const name = Object.hasOwn(LOG_RUNTIMES, kind) ? LOG_RUNTIMES[kind] : undefined;
    const runtime: ExternalApprovalRuntime = { ...(name ? { kind: name } : {}), cwd };
    return {
      request: (sessionId, request, options) =>
        this.request(sessionId, request, { ...options, runtime }),
    };
  }

  /**
   * Runtime prompts wait up to their original deadline for a workbench.
   * Window-specific requests still require immediate delivery.
   *
   * Every failure path denies rather than allows. An approval prompt that
   * cannot be shown must never be treated as consent — that inverts the whole
   * point of asking.
   */
  request(
    sessionId: string,
    { reportFailure, ...request }: ExternalApprovalRequest,
    /**
     * `signal`: abort withdraws the prompt (its asker, a delegated worker, ended).
     * `detached`: a background worker asks, so only `signal` or the Session's end does that.
     * `runtime`: the runtime start that asked, named in the approval log.
     */
    options?: {
      signal?: AbortSignal;
      detached?: boolean;
      runtime?: ExternalApprovalRuntime;
      promptOrigin?: ExternalPromptOrigin;
    },
  ): Promise<ExternalApprovalDecision> {
    const signal = options?.signal;
    const withdrawn: ExternalApprovalDecision = {
      approved: false,
      reason: WITHDRAWN_REASON,
      ...(reportFailure && { failure: "cancelled" as const }),
    };
    if (signal?.aborted) return Promise.resolve(withdrawn);
    const target = this.resolveTarget(sessionId);
    if (signal?.aborted) return Promise.resolve(withdrawn);
    if (!target && (!options?.runtime || request.windowOnly)) {
      dlog("external-runtime", "approval.no_window", { sessionId, tool: request.toolName });
      return Promise.resolve({
        approved: false,
        ...(reportFailure && { failure: "unavailable" as const }),
        reason:
          "This session has no window that can show an approval prompt, so the " +
          "call was refused rather than auto-approved.",
      });
    }

    // A renderer may restore old transcript cards after Main restarts. Never
    // reuse their ids for an unrelated new prompt.
    const requestId = `${EXTERNAL_APPROVAL_ID_PREFIX}${randomUUID()}`;
    const timeoutMs = this.deps.timeoutMs ?? APPROVAL_TIMEOUT_MS;
    const createdAt = this.deps.now?.() ?? Date.now();
    const targetWebContentsId = target?.webContents.id;
    if (signal?.aborted) return Promise.resolve(withdrawn);
    return new Promise<ExternalApprovalDecision>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.finish(requestId, { approved: false, reason: "approval timed out" }, "timed_out"))
          return;
        dlog("external-runtime", "approval.timed_out", { sessionId, tool: request.toolName });
      }, timeoutMs);
      // `unref` so a parked prompt cannot keep the process alive at quit.
      (timer as unknown as { unref?: () => void }).unref?.();

      const withdraw = () => {
        if (this.finish(requestId, withdrawn, "cancelled"))
          dlog("external-runtime", "approval.withdrawn", { sessionId, requestId });
      };
      this.pending.open({ sessionId, requestId }, {
        requestId,
        sessionId,
        request,
        reportFailure,
        origin: options?.promptOrigin,
        ...(options?.runtime ? { runtime: options.runtime } : {}),
        targetWebContentsId,
        originalWebContentsId: targetWebContentsId,
        createdAt,
        expiresAt: createdAt + timeoutMs,
        resolve,
        timer,
        signal,
        ...(options?.detached && signal ? { detached: true as const } : {}),
        withdraw,
      });
      // Delivery and requested observers may synchronously settle or withdraw this prompt.
      signal?.addEventListener("abort", withdraw, { once: true });
      if (signal?.aborted) {
        this.takePending(requestId)?.resolve(withdrawn);
        return;
      }
      try {
        target?.webContents.send("externalRuntime:approvalRequest", {
          sessionId,
          requestId,
          request,
        });
      } catch (error) {
        dlog("external-runtime", "approval.delivery_failed", {
          sessionId,
          requestId,
          error: error instanceof Error ? error.message : String(error),
        });
        this.takePending(requestId)?.resolve({
          approved: false,
          reason: "approval prompt could not be delivered",
          ...(reportFailure && { failure: "unavailable" as const }),
        });
        return;
      }
      if (!this.pending.byRequest(requestId)) return;
      dlog("external-runtime", "approval.requested", {
        sessionId,
        requestId,
        tool: request.toolName,
      });
      this.notify({
        type: "requested",
        ...(options?.promptOrigin && {
          origin: options.promptOrigin,
          expiresAt: createdAt + timeoutMs,
        }),
        sessionId,
        requestId,
        ownerWebContentsId: targetWebContentsId,
        request,
      });
    });
  }

  /**
   * Answer a pending prompt. Unknown ids are ignored: a decision arriving after
   * a timeout (or twice) must not throw at the renderer, which cannot know the
   * prompt already settled. `via` names the person who answered, for the
   * approval log (a phone is named once the answer is delivered); full access
   * answering for them passes none.
   */
  settle(
    requestId: string,
    decision: ExternalApprovalDecision,
    callerWebContentsId?: number,
    via?: ApprovalLogViaSource,
    unparsedAnswer?: string,
  ): boolean {
    const entry = this.pending.byRequest(requestId);
    if (!entry) return false;
    // The card is shown wherever the Session is open, not only where it was sent.
    if (callerWebContentsId !== undefined && !this.isPromptWindow(callerWebContentsId)) {
      dlog("external-runtime", "approval.wrong_window", { requestId });
      return false;
    }
    if (
      entry.request.windowOnly &&
      decision.approved &&
      (callerWebContentsId === undefined || typeof via === "function" || via?.kind !== "desktop")
    ) {
      dlog("external-runtime", "approval.window_only", { requestId });
      return false;
    }
    const args = entry.request.args as Record<string, unknown> | undefined;
    if (entry.request.toolName === "__ask_user__" && args?.structuredQuestion === "acp") {
      const answer = decision.answer ?? unparsedAnswer;
      if (decision.approved && answer !== undefined && !validStructuredQuestionAnswer(answer, args))
        return false;
      if (!decision.approved || decision.answer === undefined)
        decision = { approved: false, reason: decision.reason };
    }
    if (!this.finish(requestId, decision, "answered", via)) return false;
    dlog("external-runtime", "approval.settled", { requestId, approved: decision.approved });
    return true;
  }

  /**
   * Deny a prompt as timed out, as its own timer does: Main's other deadline
   * keeper (Mimi's IM prompt) fired first. Desktop and phone see a timeout.
   */
  expire(requestId: string): boolean {
    if (!this.finish(requestId, { approved: false, reason: "approval timed out" }, "timed_out"))
      return false;
    dlog("external-runtime", "approval.timed_out", { requestId, by: "main" });
    return true;
  }

  /** Paired clients may answer only the selected Session's current owner prompt. */
  settleForSession(
    sessionId: string,
    requestId: string,
    decision: ExternalApprovalDecision,
    ownerWebContentsId: number,
    via?: ApprovalLogViaSource,
  ): boolean {
    const entry = this.pending.byRequest(requestId);
    if (
      !entry ||
      entry.request.windowOnly ||
      entry.sessionId !== sessionId ||
      entry.originalWebContentsId !== ownerWebContentsId ||
      entry.targetWebContentsId !== ownerWebContentsId
    )
      return false;
    return this.settle(requestId, decision, ownerWebContentsId, via);
  }

  /**
   * Deny and clear every prompt for a session. Called when the session stops:
   * the runtime is gone, so nothing can consume the answer, and leaving the
   * promises pending would hold the tool calls open indefinitely. With
   * `keepDetached` only a turn stopped: background workers still wait.
   */
  cancelSession(sessionId: string, options?: { keepDetached?: boolean }): void {
    for (const entry of this.pending.snapshot()) {
      const { requestId } = entry;
      if (entry.sessionId !== sessionId) continue;
      if (options?.keepDetached && entry.detached) continue;
      this.finish(
        requestId,
        { approved: false, reason: "session closed before the prompt was answered" },
        "cancelled",
      );
    }
  }

  /** A runtime question keeps its id, producer and deadline across window
   * changes. A protected, window-only confirmation is never transferred. */
  releaseWindow(webContentsId: number): void {
    for (const entry of this.pending.snapshot()) {
      if (entry.targetWebContentsId !== webContentsId) continue;
      if (entry.runtime && !entry.request.windowOnly) {
        entry.targetWebContentsId = undefined;
        const next = this.resolveTarget(entry.sessionId, webContentsId);
        if (next) this.redeliver(entry, next);
      } else {
        this.finish(
          entry.requestId,
          { approved: false, reason: "window closed before the prompt was answered" },
          "cancelled",
        );
      }
    }
  }

  /** Only the workbench's authenticated replay may claim unshown prompts.
   * A phone reading a selection does not acquire them. */
  restoreForWindow(webContentsId: number) {
    if (!this.isPromptWindow(webContentsId)) return [];
    for (const entry of this.pending.snapshot())
      entry.targetWebContentsId ??= webContentsId;
    return this.pendingForWindow(webContentsId);
  }

  private redeliver(entry: Pending, target: BrowserWindow): void {
    const { sessionId, requestId, request } = entry;
    if (!this.pending.byRequest(requestId)) return;
    try {
      entry.targetWebContentsId = target.webContents.id;
      target.webContents.send("externalRuntime:approvalRequest", { sessionId, requestId, request });
    } catch {
      // Retain the original timeout and let a later workbench recover it.
      entry.targetWebContentsId = undefined;
      dlog("external-runtime", "approval.redelivery_failed", { sessionId, requestId });
    }
  }

  /** Reload recovery exposes only unresolved requests delivered to this window. */
  pendingForWindow(webContentsId: number) {
    return this.pending.snapshot().flatMap((entry) =>
      entry.targetWebContentsId === webContentsId
        ? [
            {
              sessionId: entry.sessionId,
              requestId: entry.requestId,
              request: entry.request,
              source: "external-runtime" as const,
            },
          ]
        : [],
    );
  }

  /**
   * Every unresolved prompt, for Main itself (Mimi's IM decision prompts, which
   * answer through {@link settle} without a window id). Never handed to a
   * renderer or a paired client: those see only their own window's prompts.
   * A `windowOnly` prompt is left out: it cannot be answered from here.
   */
  pendingAll(): ExternalPendingApproval[] {
    return this.pending.snapshot().flatMap((entry) =>
      entry.request.windowOnly
        ? []
        : [
            {
              sessionId: entry.sessionId,
              requestId: entry.requestId,
              request: entry.request,
              createdAt: entry.createdAt,
              expiresAt: entry.expiresAt,
            },
          ],
    );
  }

  /**
   * Hear every prompt appear and retire, besides `onPendingChange`. Each
   * observer is isolated: one that throws cannot keep another from hearing.
   */
  subscribe(listener: (event: ExternalApprovalEvent) => void): () => void {
    this.observers.add(listener);
    return () => this.observers.delete(listener);
  }

  /** A phone's view, scoped to both the selected Session and its owner. */
  pendingForSession(sessionId: string, ownerWebContentsId: number) {
    return this.pendingForWindow(ownerWebContentsId).filter(
      (entry) =>
        entry.sessionId === sessionId &&
        !entry.request.windowOnly &&
        this.pending.byRequest(entry.requestId)?.originalWebContentsId === ownerWebContentsId,
    );
  }

  private takePending(requestId: string): Pending | undefined {
    const entry = this.pending.byRequest(requestId);
    if (!entry || !this.pending.take(entry)) return undefined;
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener("abort", entry.withdraw);
    return entry;
  }

  private finish(
    requestId: string,
    decision: ExternalApprovalDecision,
    cause: ExternalApprovalCause,
    via?: ApprovalLogViaSource,
  ): boolean {
    const timedOut = cause === "timed_out";
    const entry = this.pending.byRequest(requestId);
    if (!entry) return false;
    if (cause !== "cancelled" && entry.signal?.aborted) {
      // An earlier abort listener can reenter before this prompt's listener runs.
      entry.withdraw();
      return false;
    }
    if (!this.takePending(requestId)) return false;
    entry.resolve(
      deliveredDecision(
        entry.reportFailure && cause !== "answered" ? { ...decision, failure: cause } : decision,
      ),
    );
    // Only an answer a person gave is kept; deadlines and withdrawals name nobody.
    // It is written after the answer is delivered.
    if (cause === "answered" && via) {
      const log = this.deps.approvalLog;
      const at = this.deps.now?.() ?? Date.now();
      const runtime = entry.runtime;
      recordAfterDelivery(
        (record: ApprovalLogEntry) => log.append(record),
        () =>
          approvalLogEntry({
            at,
            via: typeof via === "function" ? via() : via,
            decision,
            subject: approvalLogSubject(entry.request),
            sessionId: entry.sessionId,
            requestId,
            ...(runtime?.kind ? { runtime: runtime.kind } : {}),
            ...(runtime ? { cwd: runtime.cwd } : {}),
          }),
        (error) => log.failed(error),
      );
    }
    const target = [...this.deps.windows()].find(
      (window) => !window.isDestroyed() && window.webContents.id === entry.targetWebContentsId,
    );
    try {
      target?.webContents.send("externalRuntime:approvalResolved", {
        sessionId: entry.sessionId,
        requestId,
        // The existing shared channel uses an absent decision for a timeout.
        ...(timedOut ? {} : { approved: decision.approved }),
        ...(decision.answer !== undefined ? { answer: decision.answer } : {}),
      });
    } catch (error) {
      dlog("external-runtime", "approval.resolution_delivery_failed", {
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    this.notify({
      type: "resolved",
      ...(entry.origin && { origin: entry.origin }),
      sessionId: entry.sessionId,
      requestId,
      ownerWebContentsId: entry.originalWebContentsId,
      cause,
      ...(timedOut ? {} : { approved: decision.approved }),
      ...(decision.answer !== undefined ? { answer: decision.answer } : {}),
      ...(cause === "answered" && via && typeof via !== "function" ? { via: via.kind } : {}),
    });
    return true;
  }

  private notify(event: ExternalApprovalEvent): void {
    const first = this.deps.onPendingChange;
    for (const observer of first ? [first, ...this.observers] : [...this.observers]) {
      if (event.type === "requested" && !this.pending.byRequest(event.requestId)) break;
      try {
        observer(event);
      } catch (error) {
        // A disconnected phone cannot strand or change the original approval.
        dlog("external-runtime", "approval.observer_failed", {
          requestId: event.requestId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /** Live prompt count — for teardown assertions. */
  get pendingCount(): number {
    return this.pending.size;
  }

  private isPromptWindow(webContentsId: number): boolean {
    for (const window of this.deps.windows())
      if (!window.isDestroyed() && window.webContents.id === webContentsId) return true;
    return false;
  }

  /**
   * Prefer the session's owning window; fall back to any live window.
   *
   * The fallback is deliberate and differs from `Panel.invoke`'s fail-closed
   * broadcast rule: showing a prompt in the wrong window is a UX annoyance the
   * user can decline, whereas broadcasting a mutating Panel App tool would
   * EXECUTE it once per window. Different blast radius, different rule.
   */
  private resolveTarget(sessionId: string, exclude?: number): BrowserWindow | null {
    const windows = [...this.deps.windows()].filter(
      (window) => !window.isDestroyed() && window.webContents.id !== exclude,
    );
    const ownerId = this.deps.ownerWebContentsId?.(sessionId);
    if (ownerId !== undefined) {
      const owner = windows.find((window) => window.webContents.id === ownerId);
      if (owner) return owner;
    }
    return windows[0] ?? null;
  }
}
