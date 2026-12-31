import { logger } from "../logging/logger.js";
import { resolve } from "node:path";
import { backgroundShellManager } from "../runtime/background-shell.js";
import {
  readBackgroundWaitRef,
  resolveBackgroundWait,
  type BackgroundWaitResult,
  type BackgroundWaitSnapshot,
  type PrepareBackgroundPark,
} from "../runtime/background-wait.js";
import { BackgroundParkLedger, type ParkRecord } from "../session/background-park-ledger.js";
import type { NotificationQueue } from "../tool-system/builtin/agent-notifications.js";
import { readLiveObservedBackgroundWait } from "../tool-system/builtin/background-wait.js";

/** The serialized queue checks the lease again immediately before provider dispatch. */
export interface ParkDelivery {
  origin: string;
  message: string;
  permissionMode: ParkRecord["permissionMode"];
  begin(): boolean;
  accept(): void;
  finish(): void;
}

export class BackgroundParkHost {
  private readonly ledger: BackgroundParkLedger;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly checks = new Map<string, AbortController>();
  private closed = false;

  constructor(
    root: string,
    private readonly mailbox: NotificationQueue,
    private readonly wake: (sessionId: string) => void,
    private readonly allowsReadiness: (sessionId: string, cwd: string) => boolean = () => false,
  ) {
    this.ledger = new BackgroundParkLedger(root);
  }

  restore(): void {
    const sessions = this.safely("startup", () => this.ledger.sessions()) ?? [];
    for (const sessionId of sessions) {
      // A dispatch that was in flight when the previous owner died never
      // proved provider acceptance; like a mailbox claim, it stays deliverable.
      this.safely(sessionId, () => {
        const row = this.ledger.read(sessionId);
        if (row?.stage === "dispatching") this.ledger.release(sessionId, row);
      });
      this.update(sessionId);
    }
  }

  close(): void {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const check of this.checks.values()) check.abort();
    this.checks.clear();
  }

  /** `chained` marks a turn that is itself delivering a parked result. */
  prepare(sessionId: string, origin: string, chained = false): PrepareBackgroundPark {
    return (request) =>
      this.safely(sessionId, () => {
        if (this.closed || request.origin !== origin) return;
        const row = this.ledger.prepare(sessionId, request, chained);
        if (!row) return;
        return {
          id: row.id,
          activate: () =>
            this.safely(sessionId, () => {
              if (this.closed || !this.ledger.activate(sessionId, row)) return false;
              queueMicrotask(() => this.update(sessionId));
              return true;
            }) ?? false,
        };
      });
  }

  revoke(sessionId: string, origin?: string): boolean {
    if (this.closed) return false;
    const revoked = this.safely(sessionId, () => this.ledger.revoke(sessionId, origin)) === true;
    if (revoked) {
      this.clearTimer(sessionId);
      this.checks.get(sessionId)?.abort();
      this.checks.delete(sessionId);
    }
    return revoked;
  }

  waitingFor(sessionId: string, origin: string) {
    const row = this.ledger.read(sessionId);
    return (
      row?.origin === origin && ["armed", "ready", "claimed", "dispatching"].includes(row.stage)
    );
  }

  status(sessionId: string): "inactive" | "waiting" | "ready" {
    return (
      this.safely(sessionId, () => {
        const row = this.ledger.read(sessionId);
        if (!row) return "inactive";
        if (
          row.stage === "ready" ||
          (row.stage === "claimed" && (row.leaseUntil ?? 0) <= Date.now())
        )
          return "ready";
        if (row.stage === "armed" || row.stage === "claimed" || row.stage === "dispatching")
          return "waiting";
        return "inactive";
      }) ?? "inactive"
    );
  }

  /** Whether the wait is for a service to answer: only the Session's Engine allows that check. */
  needsEngine(sessionId: string): boolean {
    const row = this.safely(sessionId, () => this.ledger.read(sessionId));
    return row?.stage === "armed" && row.readiness !== undefined;
  }

  update(sessionId: string): void {
    if (this.closed) return;
    this.clearTimer(sessionId);
    this.safely(sessionId, () => {
      let row = this.ledger.read(sessionId);
      if (!row) return;
      const now = Date.now();
      if (row.stage === "armed") {
        if (row.readiness) {
          void this.pollReadiness(sessionId, row);
          return;
        }
        const deadline = row.deadline;
        const outcome = resolveBackgroundWait(
          row.refs.map((reference) => this.snapshot(sessionId, reference, deadline)),
          row.match,
          now >= deadline,
        );
        if (!outcome) {
          this.schedule(sessionId, row.deadline);
          return;
        }
        row = this.ledger.ready(sessionId, row, JSON.stringify(outcome));
      }
      if (row?.stage === "ready" || (row?.stage === "claimed" && (row.leaseUntil ?? 0) <= now)) {
        this.wake(sessionId);
      } else if (row?.stage === "claimed" && row.leaseUntil !== undefined) {
        this.schedule(sessionId, row.leaseUntil);
      }
    });
  }

  claim(
    sessionId: string,
    cwd: string | undefined,
    workspaceKey?: string,
  ): ParkDelivery | undefined {
    return this.safely(sessionId, () => {
      const row = this.deliverable(sessionId);
      if (!row || row.readiness) return;
      const claim = this.ledger.claim(sessionId, row);
      if (claim) return this.delivery(sessionId, claim, cwd, workspaceKey);
    });
  }

  claimForWake(
    sessionId: string,
    cwd: string | undefined,
    workspaceKey: string | undefined,
    isCurrent: () => boolean,
  ): ParkDelivery | Promise<ParkDelivery | undefined> | undefined {
    const row = this.safely(sessionId, () => this.deliverable(sessionId));
    if (!row || !isCurrent()) return;
    if (row.readiness) return this.claimReadiness(sessionId, row, cwd, workspaceKey, isCurrent);
    return this.claim(sessionId, cwd, workspaceKey);
  }

  /**
   * The ledger already binds a row to this Session incarnation. A workspace
   * that moved during a long wait does not void the observed outcome: the wake
   * runs in the current workspace and is told where the wait began.
   */
  private deliverable(sessionId: string) {
    if (this.closed) return;
    const row = this.ledger.read(sessionId);
    if (
      row?.result &&
      (row.stage === "ready" || (row.stage === "claimed" && (row.leaseUntil ?? 0) <= Date.now()))
    )
      return row;
  }

  private delivery(
    sessionId: string,
    claim: ParkRecord,
    cwd: string | undefined,
    workspaceKey: string | undefined,
    outcome?: BackgroundWaitResult,
  ): ParkDelivery {
    this.schedule(sessionId, claim.leaseUntil!);
    const confirmed = outcome?.targets.filter(({ status }) => status === "ready") ?? [];
    const moved =
      !cwd || resolve(cwd) !== resolve(claim.cwd) || claim.workspaceKey !== workspaceKey;
    let dispatch: ParkRecord | undefined;
    return {
      origin: claim.origin,
      message:
        `Background wait ${claim.id} reached its boundary.\n${claim.result}` +
        (moved
          ? `\nThe workspace changed while this wait was parked; it began in ${JSON.stringify(claim.cwd)}.`
          : ""),
      permissionMode: claim.permissionMode,
      begin: () => {
        dispatch = this.safely(sessionId, () => {
          if (this.closed) return;
          if (
            confirmed.some(
              ({ work_ref }) =>
                this.readinessBoundary(sessionId, claim, work_ref).status !== "running",
            )
          ) {
            this.rearmReadiness(sessionId, claim);
            return;
          }
          return this.ledger.beginDispatch(sessionId, claim);
        });
        if (dispatch) this.clearTimer(sessionId);
        return dispatch !== undefined;
      },
      accept: () => {
        if (dispatch) this.safely(sessionId, () => this.ledger.finish(sessionId, dispatch!));
      },
      // A pre-dispatch crash leaves a recoverable lease. A dispatch without
      // proven provider acceptance returns to ready: holding it would report
      // the Session as waiting and swallow every later background result.
      finish: () => {
        if (dispatch) this.safely(sessionId, () => this.ledger.release(sessionId, dispatch!));
      },
    };
  }

  private async pollReadiness(sessionId: string, row: ParkRecord): Promise<void> {
    const interval = () => {
      const age = Date.now() - row.createdAt;
      return age < 5_000 ? 250 : age < 60_000 ? 2_000 : 5_000;
    };
    await this.checkReadiness(
      sessionId,
      row,
      new Set(),
      (outcome) => {
        if (!outcome) {
          this.schedule(sessionId, Math.min(row.deadline, Date.now() + interval()));
        } else if (this.ledger.ready(sessionId, row, JSON.stringify(outcome))) {
          this.wake(sessionId);
        }
      },
      // An overlapping or failed check must not leave the row armed without a timer.
      () => this.schedule(sessionId, Date.now() + interval()),
    );
  }

  private async claimReadiness(
    sessionId: string,
    row: ParkRecord,
    cwd: string | undefined,
    workspaceKey: string | undefined,
    isCurrent: () => boolean,
  ): Promise<ParkDelivery | undefined> {
    // Every path that does not claim returns the row to polling, which wakes
    // the Session again once the target is (still) ready.
    const rearm = () => this.safely(sessionId, () => this.rearmReadiness(sessionId, row));
    const previous = this.safely(
      sessionId,
      () =>
        new Set(
          (JSON.parse(row.result!) as BackgroundWaitResult).targets
            .filter(({ status }) => status === "ready")
            .map(({ work_ref }) => work_ref),
        ),
    );
    if (!previous) {
      rearm();
      return;
    }
    return this.checkReadiness(
      sessionId,
      row,
      previous,
      (outcome) => {
        if (!isCurrent() || !outcome) {
          rearm();
          return;
        }
        const claim = this.ledger.claim(sessionId, row, JSON.stringify(outcome));
        if (claim) return this.delivery(sessionId, claim, cwd, workspaceKey, outcome);
      },
      rearm,
    );
  }

  private rearmReadiness(sessionId: string, row: ParkRecord): void {
    if (this.ledger.rearmReadiness(sessionId, row)) this.schedule(sessionId, Date.now());
  }

  private readinessBoundary(
    sessionId: string,
    row: ParkRecord,
    ref: string,
  ): BackgroundWaitSnapshot {
    const target = readBackgroundWaitRef(ref);
    const readinessRef = row.readiness?.[ref];
    if (
      target?.kind !== "shell" ||
      !readinessRef ||
      this.safely(sessionId, () => this.allowsReadiness(sessionId, row.cwd)) !== true
    )
      return { work_ref: ref, status: "unavailable" };
    return backgroundShellManager.readinessBoundary(target.id, sessionId, ref, readinessRef);
  }

  private async checkReadiness<T>(
    sessionId: string,
    row: ParkRecord,
    previouslyReady: Set<string>,
    apply: (outcome: BackgroundWaitResult | undefined) => T,
    retry: () => void,
  ): Promise<T | undefined> {
    if (this.closed) return;
    if (this.checks.has(sessionId)) {
      retry();
      return;
    }
    const controller = new AbortController();
    this.checks.set(sessionId, controller);
    try {
      const remaining = row.deadline - Date.now();
      const timeout = previouslyReady.size ? 1_200 : Math.max(1, Math.min(1_200, remaining));
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]);
      const targets = await Promise.all(
        row.refs.map(async (ref) => {
          const readinessRef = row.readiness?.[ref];
          if (!readinessRef) return;
          const boundary = this.readinessBoundary(sessionId, row, ref);
          if (
            boundary.status !== "running" ||
            (Date.now() >= row.deadline && !previouslyReady.has(ref))
          )
            return boundary;
          return backgroundShellManager.checkReadiness(
            readBackgroundWaitRef(ref)!.id,
            sessionId,
            ref,
            readinessRef,
            signal,
          );
        }),
      );
      if (controller.signal.aborted || this.closed) return;
      const expired = Date.now() >= row.deadline;
      const latest = row.refs.map((ref, index): BackgroundWaitSnapshot => {
        const target = targets[index];
        if (!target) return this.snapshot(sessionId, ref, row.deadline);
        if (target.status !== "ready") return target;
        const boundary = this.readinessBoundary(sessionId, row, target.work_ref);
        if (boundary.status !== "running" || (expired && !previouslyReady.has(target.work_ref)))
          return boundary;
        return target;
      });
      this.checks.delete(sessionId);
      // A changed revision means another transition owns the row now.
      const current = this.ledger.read(sessionId);
      if (current?.id === row.id && current.revision === row.revision)
        return apply(resolveBackgroundWait(latest, row.match, expired));
    } catch (error) {
      if (controller.signal.aborted || this.closed) return;
      logger.warn("background_park.readiness_unavailable", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      retry();
    } finally {
      if (this.checks.get(sessionId) === controller) this.checks.delete(sessionId);
    }
  }

  private snapshot(sessionId: string, reference: string, deadline: number): BackgroundWaitSnapshot {
    const receipt = this.mailbox.observedResult(sessionId, reference)?.payload;
    if (receipt) {
      if (receipt.finishedAt > deadline) return { work_ref: reference, status: "running" };
      return {
        work_ref: reference,
        status: receipt.status,
        ...(receipt.exitCode !== undefined ? { exit_code: receipt.exitCode } : {}),
        ...(receipt.signal ? { signal: receipt.signal } : {}),
      };
    }
    return (
      readLiveObservedBackgroundWait(sessionId, reference) ?? {
        work_ref: reference,
        status: "unavailable",
      }
    );
  }

  private schedule(sessionId: string, time: number): void {
    this.clearTimer(sessionId);
    const timer = setTimeout(() => this.update(sessionId), Math.max(1, time - Date.now()));
    timer.unref();
    this.timers.set(sessionId, timer);
  }

  private clearTimer(sessionId: string): void {
    const timer = this.timers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.timers.delete(sessionId);
  }

  private safely<T>(sessionId: string, operation: () => T): T | undefined {
    try {
      return operation();
    } catch (error) {
      logger.warn("background_park.storage_unavailable", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
