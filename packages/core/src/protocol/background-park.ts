import { logger } from "../logging/logger.js";
import { resolve } from "node:path";
import { backgroundShellManager } from "../runtime/background-shell.js";
import {
  readBackgroundWaitRef,
  resolveBackgroundWait,
  type BackgroundWaitSnapshot,
  type PrepareBackgroundPark,
} from "../runtime/background-wait.js";
import { BackgroundParkLedger, type ParkRecord } from "../session/background-park-ledger.js";
import type { NotificationQueue } from "../tool-system/builtin/agent-notifications.js";

/** The serialized queue checks the lease again immediately before provider dispatch. */
export interface ParkDelivery {
  message: string;
  permissionMode: ParkRecord["permissionMode"];
  begin(): boolean;
  accept(): void;
  finish(): void;
}

export class BackgroundParkHost {
  private readonly ledger: BackgroundParkLedger;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;

  constructor(
    root: string,
    private readonly mailbox: NotificationQueue,
    private readonly wake: (sessionId: string) => void,
  ) {
    this.ledger = new BackgroundParkLedger(root);
  }

  restore(): void {
    const sessions = this.safely("startup", () => this.ledger.sessions()) ?? [];
    for (const sessionId of sessions) this.update(sessionId);
  }

  close(): void {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  prepare(sessionId: string, origin: string): PrepareBackgroundPark {
    return (request) =>
      this.safely(sessionId, () => {
        if (this.closed || request.origin !== origin) return;
        const row = this.ledger.prepare(sessionId, request);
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
    if (revoked) this.clearTimer(sessionId);
    return revoked;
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

  update(sessionId: string): void {
    if (this.closed) return;
    this.clearTimer(sessionId);
    this.safely(sessionId, () => {
      let row = this.ledger.read(sessionId);
      if (!row) return;
      const now = Date.now();
      if (row.stage === "armed") {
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
      if (this.closed) return;
      const row = this.ledger.read(sessionId);
      if (
        !row?.result ||
        !cwd ||
        resolve(cwd) !== resolve(row.cwd) ||
        row.workspaceKey !== workspaceKey
      )
        return;
      const claim = this.ledger.claim(sessionId, row);
      if (!claim) return;
      this.schedule(sessionId, claim.leaseUntil!);
      let dispatch: ParkRecord | undefined;
      return {
        message: `Background wait ${claim.id} reached its boundary.\n${claim.result}`,
        permissionMode: claim.permissionMode,
        begin: () => {
          dispatch = this.safely(sessionId, () => this.ledger.beginDispatch(sessionId, claim));
          if (dispatch) this.clearTimer(sessionId);
          return dispatch !== undefined;
        },
        accept: () => {
          if (dispatch) this.safely(sessionId, () => this.ledger.finish(sessionId, dispatch!));
        },
        // A pre-dispatch crash leaves a recoverable lease. Once dispatch begins,
        // an unproven outcome is held until the user issues a fresh instruction.
        finish() {},
      };
    });
  }

  private snapshot(sessionId: string, reference: string, deadline: number): BackgroundWaitSnapshot {
    const receipt = this.mailbox.observedResult(sessionId, reference)?.payload;
    if (receipt) {
      if (receipt.finishedAt > deadline) return { work_ref: reference, status: "running" };
      return {
        work_ref: reference,
        status: receipt.status,
        ...(receipt.exitCode !== undefined ? { exit_code: receipt.exitCode } : {}),
      };
    }
    const target = readBackgroundWaitRef(reference);
    const live =
      target?.kind === "shell"
        ? backgroundShellManager.waitSnapshot(target.id, sessionId)
        : undefined;
    return live?.work_ref === reference ? live : { work_ref: reference, status: "unavailable" };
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
