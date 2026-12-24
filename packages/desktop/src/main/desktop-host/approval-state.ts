import { bindExternalPrompt } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type { BusinessMethods } from "../../host/composition/business-calls.js";
import type { PendingApprovalOperations } from "../../shared/pending-approvals.js";
import { randomUUID } from "node:crypto";
import { workerApprovalDispatch } from "./worker-approvals.js";
import { classifyHostRequest } from "@cjhyy/code-shell-host";
import {
  approvalLogEntry,
  approvalLogSubject,
  type ApprovalLogDecision,
  type ApprovalLogEntry,
} from "../../shared/approval-log.js";
import type { ApprovalRequestEnvelope } from "../../preload/types.js";
import type { DesktopHostIdentity } from "../../shared/desktop-host-protocol.js";
import type { ParsedWorkerLine } from "../worker-line.js";
import type { DesktopHostMethod } from "./server.js";
import { announcedDecision, isHostQuickChatId, SessionWorkerApprovals } from "@cjhyy/code-shell-host/session-v2";
import type { HostLiveDecisions } from "./live-decisions.js";
import type { ExternalDecisionChange } from "../../shared/pending-approvals.js";

interface CallerView {
  epoch: string;
  stateVersion: number;
  lines: string[];
}

/** What the approval log needs of a request after Core has resolved and dropped it. */
interface SeenRequest {
  sessionId: string;
  requestId: string;
  declineSent?: boolean;
  subject: { toolName: string; summary: string };
  settledAt?: number;
}
const SEEN_LIMIT = 1_000;
const SETTLED_MEMORY_MS = 10 * 60_000;
const seenKey = (sessionId: string, requestId: string) => JSON.stringify([sessionId, requestId]);
/** An external runtime outlives native workers; only its own endings and a Host restart close it. */
const EXTERNAL_GENERATION = Number.MAX_SAFE_INTEGER;
/** Pending decisions live for one worker generation. Each bound document gets
 * a revision for just the sessions it can currently see. Journal cursors play
 * no role in restoring approval state. */
export class HostApprovalState {
  private readonly pending: SessionWorkerApprovals;
  private callers = new WeakMap<Readonly<DesktopHostIdentity>, CallerView>();
  private readonly seen = new Map<string, SeenRequest>();

  /** Native requests belong to the worker that raised them; this counts its exits. */
  private generation = 0;

  constructor(
    private readonly visible: (session: string, owner: number) => boolean,
    private readonly now = Date.now,
    /** Waiting requests as `sessions/open` and the directory read them. */
    private readonly live?: HostLiveDecisions,
    private readonly quick?: {
      views(): Pick<
        ReturnType<typeof import("./session-v2-methods.js").sessionV2Methods>,
        "hasQuickChatView" | "withQuickChatAccess"
      >;
      decline(route: NonNullable<ReturnType<SessionWorkerApprovals["find"]>>): void;
      publish(
        ...args: Parameters<import("./server.js").DesktopHostServer["notifyQuickChatApproval"]>
      ): void;
    },
    /** A person is now needed for this ordinary Session's request. */
    private readonly requested?: (sessionId: string) => void,
  ) {
    this.pending = new SessionWorkerApprovals(now);
  }

  /** The native queue verifies the producer route, including legacy unrouted endings. */
  private endNative(sessionId: string, requestId: string) {
    if (this.pending.find(sessionId, requestId)) return;
    const seen = this.seen.get(seenKey(sessionId, requestId));
    if (seen) seen.settledAt ??= this.now();
    const decisions = this.live?.decisions;
    if (decisions?.find(sessionId, requestId)?.generation === this.generation)
      decisions.settle(sessionId, requestId);
  }

  observe({ message, line }: ParsedWorkerLine): void | "stale" {
    const method = (message as { method?: unknown } | null)?.method;
    if (method !== "agent/approvalRequest" && method !== "agent/approvalResolved") return;

    const params = (message as { params?: Record<string, unknown> | null }).params;
    const sessionId = params?.sessionId;
    const requestId = params?.requestId;
    if (typeof requestId !== "string") return;
    if (method === "agent/approvalResolved") {
      if (this.pending.observeOutboundLine(line) === "stale") return "stale";
      if (typeof sessionId === "string") {
        const key = seenKey(sessionId, requestId);
        const seen = this.seen.get(key);
        this.endNative(sessionId, requestId);
        if (seen && isHostQuickChatId(sessionId) && seen.settledAt !== undefined)
          this.quick?.publish(sessionId, method, params!, () => this.seen.get(key) === seen);
      } else
        for (const [key, seen] of this.seen)
          if (key === seenKey(seen.sessionId, requestId)) this.endNative(seen.sessionId, requestId);
      return;
    }
    if (typeof sessionId !== "string") return;
    // The Host answers its own browser, panel and workspace requests: nobody
    // decides them, so they are not kept and never take a person's place.
    if (classifyHostRequest(message, line)) return;
    if (this.live) {
      const announced = announcedDecision(params ?? {}, this.generation);
      if (announced && !this.live.decisions.open(announced)) return "stale";
    }
    if (this.pending.observeOutboundLine(line) === "stale") return "stale";
    const key = seenKey(sessionId, requestId);
    this.seen.delete(key);
    const seen: SeenRequest = { sessionId, requestId, subject: approvalLogSubject(params?.request as never) };
    this.seen.set(key, seen);
    this.prune();
    if (isHostQuickChatId(sessionId))
      this.quick?.publish(
        sessionId,
        method,
        params!,
        () => this.seen.get(key) === seen && !seen.declineSent && !!this.pending.find(sessionId, requestId),
        () => this.declinePrivate(seen),
      );
    else this.requested?.(sessionId);
  }

  /** Whether an ordinary Session has a request a person can still answer. */
  waiting(sessionId: string): boolean {
    return !isHostQuickChatId(sessionId) && this.pending.pendingSessions([sessionId]).length > 0;
  }

  private declinePrivate(seen: SeenRequest) {
    const { sessionId, requestId } = seen;
    if (!this.quick || seen.declineSent || seen.settledAt !== undefined ||
        this.seen.get(seenKey(sessionId, requestId)) !== seen) return;
    const route = this.pending.find(sessionId, requestId);
    if (!route) return;
    seen.declineSent = true;
    this.quick.decline(route);
  }

  /** Phone views cannot answer private prompts, even if the desktop
   * successfully received the prompt before its last view detached. */
  declineUnattendedQuickChat(sessionId: string) {
    if (!isHostQuickChatId(sessionId)) return;
    for (const seen of this.seen.values())
      if (seen.sessionId === sessionId) this.declinePrivate(seen);
  }

  /** Main reports an external runtime's prompt; this Host records and keeps it. */
  private external(change: ExternalDecisionChange) {
    const live = this.live;
    if (!live) return;
    const { sessionId, requestId } = change;
    if (change.type === "requested") {
      if (live.decisions.find(sessionId, requestId)) return;
      const { origin, expiresAt } = change;
      const current = origin && bindExternalPrompt(sessionId, requestId, origin);
      if (origin && (!current || !current() || expiresAt === undefined || expiresAt <= this.now()))
        return;
      let recorded = false;
      if (!change.question)
        try {
          recorded = live.publish(sessionId, {
            type: "approval_requested",
            ...(origin && { runId: origin.runId }),
            requestId,
            toolName: change.toolName,
            action: change.action,
            ...(change.risk ? { risk: change.risk } : {}),
          });
        } catch {
          // Without its request in history, the prompt gets no ending there either.
        }
      live.decisions.open({
        sessionId,
        requestId,
        kind: change.question ? "question" : "approval",
        generation: EXTERNAL_GENERATION,
        ...(origin && { runId: origin.runId, current, expiresAt, promptToken: origin.token }),
        ...(change.question?.toolCallId ? { toolCallId: change.question.toolCallId } : {}),
        ...(recorded ? { recorded: true } : {}),
      });
      return;
    }
    const known = live.decisions.find(sessionId, requestId);
    if (
      !known ||
      known.generation !== EXTERNAL_GENERATION ||
      known.promptToken !== change.origin?.token
    )
      return;
    if (known.recorded) {
      const { decision, surface } = change;
      try {
        live.publish(sessionId, {
          type: "approval_resolved",
          ...(known.runId && { runId: known.runId }),
          requestId,
          decision,
          decidedBy:
            decision === "expired"
              ? { kind: "timeout" }
              : decision === "cancelled"
                ? { kind: "host" }
                : { kind: "user", surface: surface ?? "other" },
        });
      } catch {
        // It no longer waits, and its ending stays owed until the next start.
        return live.decisions.abandon(sessionId, requestId);
      }
    }
    live.decisions.settle(sessionId, requestId);
  }
  forgetSession(id: string) {
    this.pending.forgetSession(id);
    this.live?.decisions.forgetSession(id);
    for (const [key, seen] of this.seen) if (seen.sessionId === id) this.seen.delete(key);
  }
  reset(generation: number) {
    this.pending.setWorkerState(generation, false);
    this.callers = new WeakMap();
    // Nobody can answer the exited worker's requests; those it recorded get their ending.
    this.live?.decisions.closeGeneration(this.generation++);
    // The exited worker's decisions may still be reported as accepted for a moment.
    for (const seen of this.seen.values()) seen.settledAt ??= this.now();
  }

  /**
   * The worker observers that keep this table and log each decision a person
   * made in the window (`log`: the Host's kernel decision log).
   */
  workerObservers(
    log: {
      recordWindowDecision(params: Record<string, unknown>, failed: (error: unknown) => void): void;
    },
    failed: (error: unknown) => void,
  ) {
    return {
      dispatchApproval: workerApprovalDispatch(this.pending, this.live),
      observeWorkerLine: (line: ParsedWorkerLine) => this.observe(line),
      workerExited: (generation: number) => this.reset(generation),
      approvalAccepted: (params: Record<string, unknown>) =>
        log.recordWindowDecision(params, failed),
    };
  }

  /**
   * The log entry for a decision Core accepted, with what the Host saw of its
   * request. Undefined when a host or deadline decided it.
   */
  logEntry({
    sessionId,
    requestId,
    decision,
    via,
    at,
  }: ApprovalLogDecision): ApprovalLogEntry | undefined {
    this.prune();
    const seen = this.seen.get(seenKey(sessionId, requestId));
    return approvalLogEntry({ at, via, decision, sessionId, requestId, subject: seen?.subject });
  }

  private prune() {
    const cutoff = this.now() - SETTLED_MEMORY_MS;
    for (const [key, seen] of this.seen)
      if (seen.settledAt !== undefined && seen.settledAt <= cutoff) this.seen.delete(key);
    // Over the limit, the request settled the earliest goes first; a request
    // someone may still decide goes only when none is settled, oldest first.
    while (this.seen.size > SEEN_LIMIT) {
      let victim = this.seen.keys().next().value!;
      let earliest = Infinity;
      for (const [key, seen] of this.seen)
        if (seen.settledAt !== undefined && seen.settledAt < earliest) {
          victim = key;
          earliest = seen.settledAt;
        }
      this.seen.delete(victim);
    }
  }

  /** A paired device, Mimi and the legacy desktop IPC read the same live queue
   * observed by the generation-bound worker port. These are private Main calls. */
  readonly native = {
    "approvals/pendingSessions": ({ sessionIds }) =>
      this.pending.pendingSessions(sessionIds).filter((id) => !isHostQuickChatId(id)),
    "approvals/find": ({ sessionId, requestId }) =>
      isHostQuickChatId(sessionId) ? undefined : this.pending.find(sessionId, requestId),
    "approvals/replay": (input) => {
      if (input.scope === "session")
        return isHostQuickChatId(input.sessionId) ? [] : this.pending.replayLines(input.sessionId);
      const lines = this.pending
        .replayAllLines()
        .filter((line) => !isHostQuickChatId(JSON.parse(line).params.sessionId));
      if (input.scope === "mimi") return lines;
      if (input.scope === "window" && Number.isSafeInteger(input.owner))
        return lines.filter((line) => this.visible(JSON.parse(line).params.sessionId, input.owner));
      throw Error("Invalid approval recipient");
    },
    "approvals/resolve": ({ requestId, owner, ...route }, grant) => {
      grant.assertCurrent();
      if (owner !== undefined) {
        const pending = route.sessionId && this.pending.find(route.sessionId, requestId);
        if (
          !route.sessionId ||
          !this.visible(route.sessionId, owner) ||
          !pending ||
          pending.connectionId !== undefined ||
          pending.generation !== undefined
        )
          throw Error("Approval no longer belongs to the requesting document");
      }
      this.pending.resolve(requestId, route);
      if (route.sessionId) this.endNative(route.sessionId, requestId);
    },
    "approvals/forget": ({ sessionId }, grant) => {
      grant.assertCurrent();
      this.forgetSession(sessionId);
    },
    "approvals/external": (change, grant) => {
      grant.assertCurrent();
      this.external(change);
    },
  } satisfies Pick<BusinessMethods, keyof PendingApprovalOperations>;

  readonly method: DesktopHostMethod = {
    run: async (ctx, params) => {
      const since = params?.since;
      if (
        Object.keys(params ?? {}).some((k) => k !== "since") ||
        (since !== undefined &&
          (!since ||
            typeof since !== "object" ||
            Array.isArray(since) ||
            Object.keys(since).some((k) => k !== "epoch" && k !== "stateVersion") ||
            !("epoch" in since) ||
            typeof since.epoch !== "string" ||
            since.epoch.length > 128 ||
            !("stateVersion" in since) ||
            typeof since.stateVersion !== "number" ||
            !Number.isSafeInteger(since.stateVersion) ||
            since.stateVersion < 0))
      )
        throw new Error("Invalid approval cursor");
      ctx.assertCurrent();
      // A view can outlive the parent's trust or archive state. Verify each
      // child once, then read the live queue again so settled prompts stay gone.
      const views = this.quick?.views();
      const allowed = new Set<string>();
      if (views) {
        const privateIds = this.pending
          .pendingSessions()
          .filter((id) => isHostQuickChatId(id) && views.hasQuickChatView(ctx, id));
        if (privateIds.length) {
          await Promise.all(
            privateIds.map(async (id) => {
              try {
                await views.withQuickChatAccess(ctx, id, async (_cwd, current) => current());
                allowed.add(id);
              } catch {
                // A failed grant hides only this child's prompts.
              }
            }),
          );
          ctx.assertCurrent();
        }
      }
      const lines = this.pending.replayAllLines().filter((line) => {
        const { sessionId } = JSON.parse(line).params;
        return isHostQuickChatId(sessionId)
          ? allowed.has(sessionId) && views?.hasQuickChatView(ctx, sessionId)
          : this.visible(sessionId, ctx.identity.webContentsId);
      });
      let view = this.callers.get(ctx.identity);
      if (!view) {
        view = { epoch: randomUUID(), stateVersion: 0, lines };
        this.callers.set(ctx.identity, view);
      } else if (
        view.lines.length !== lines.length ||
        lines.some((line, i) => view!.lines[i] !== line)
      ) {
        view.lines = lines;
        view.stateVersion++;
      }
      const { epoch, stateVersion } = view;
      if (since && since.epoch === epoch && since.stateVersion === stateVersion)
        return { epoch, stateVersion };
      return {
        epoch,
        stateVersion,
        pending: lines.map((line) => JSON.parse(line).params as ApprovalRequestEnvelope),
      };
    },
  };
}
