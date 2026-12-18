import {
  SessionManager,
  sessionsRoot,
  type OutputHistoryRecoveryAcceptance,
  type OutputHistoryRecoveryPlan,
  type OutputHistoryRecoveryResult,
} from "@cjhyy/code-shell-core";
import {
  OutputHistoryRecovery,
  listBackgroundWorkForUI,
  notificationQueue,
  type OutputHistoryRecoveryEvidence,
} from "@cjhyy/code-shell-core/internal";
import { outputHistoryCacheEvidence } from "./session-output-history-evidence.js";
import type { AgentBridge } from "./agent-bridge.js";
import type { ExternalRuntimeControl } from "./external-runtime-control.js";
import {
  acquireOutputHistoryRecovery,
  assertOutputHistoryWriteAvailable,
} from "./session-output-history-lease.js";

export type OutputHistoryRecoveryCaller =
  | { kind: "desktop"; webContentsId: number }
  | { kind: "mobile"; viewerId: string; deviceId: string };
export interface OutputHistoryRecoveryAuthorization {
  key: string;
  /** The actual pre-existing Session owner; absent for a legitimate cold Session. */
  ownerWebContentsId?: number;
  projectId: string | null;
  assertCurrent(): void;
}
type RecoveryBridge = Pick<
  AgentBridge,
  "isSessionRunning" | "readSnapshot" | "quiesceForOutputRecovery" | "resetOutputHistoryRecovery"
>;
type RecoveryExternal = Pick<
  ExternalRuntimeControl,
  "assertOutputRecoveryIdle" | "quiesceForOutputRecovery"
>;

/** Shared trusted Desktop/mobile endpoint. Client payloads never supply storage paths or authority. */
export class SessionOutputHistoryRecovery {
  private readonly evidenceFiles = new Map<string, OutputHistoryRecoveryEvidence[]>();
  private readonly recovery: OutputHistoryRecovery;
  private readonly pendingRetirement = new Map<string, () => void>();
  /** Prepared registrations whose settle is still owed under the held fence. */
  private readonly pendingRegistration = new Map<string, string | null>();
  constructor(
    private readonly deps: {
      acquireFence?: (sessionId: string) => Promise<() => void>;
      bridge: () => RecoveryBridge | null;
      external: () => RecoveryExternal | null;
      authorize: (
        sessionId: string,
        caller: OutputHistoryRecoveryCaller,
      ) => Promise<OutputHistoryRecoveryAuthorization>;
      /** All viewers/approvals for this Session, not only the caller's tab. */
      retire: (sessionId: string) => void | Promise<void>;
      /** Only for synthetic tests; production always checks the actual registries. */
      assertBackgroundIdle?: (sessionId: string) => void;
      /**
       * The Session v2 registration of this exact recovery. Prepare and
       * settle run only while this service holds the Session's write fence.
       */
      registration?: {
        pending(sessionId: string): Promise<boolean>;
        change(
          action: "prepare" | "settle",
          sessionId: string,
          projectId: string | null,
          planId?: string,
        ): Promise<string>;
      };
    },
  ) {
    this.recovery = new OutputHistoryRecovery(() => sessionsRoot(), {
      evidence: (sessionId) => this.evidenceFiles.get(sessionId) ?? [],
    });
  }
  private async assertIdle(sessionId: string, owner?: number) {
    const bridge = this.deps.bridge();
    if (
      (await bridge?.readSnapshot(sessionId))?.topLevelRunning ||
      bridge?.isSessionRunning(sessionId)
    )
      throw new Error("busy");
    await this.deps.external()?.assertOutputRecoveryIdle(sessionId, owner);
    if (this.deps.assertBackgroundIdle) this.deps.assertBackgroundIdle(sessionId);
    else {
      const active = listBackgroundWorkForUI(sessionId).some((entry) =>
        ["starting", "running", "cancelling", "unknown"].includes(
          entry.kind === "shell" ? entry.shell.status : entry.status,
        ),
      );
      if (active || notificationQueue.hasPendingDelivery(sessionId)) throw new Error("busy");
    }
  }
  private authority(sessionId: string, authorized: OutputHistoryRecoveryAuthorization) {
    const manager = new SessionManager();
    const generation = manager.registerSessionGeneration(sessionId);
    return {
      key: JSON.stringify([authorized.key, generation]),
      assertCurrent: () => {
        authorized.assertCurrent();
        if (!manager.isSessionGenerationCurrent(sessionId)) throw new Error("stale");
      },
    };
  }
  private async retire(sessionId: string): Promise<boolean> {
    // The registration moves first, so reopened views find the new identity.
    if (this.pendingRegistration.has(sessionId)) {
      try {
        const result = await this.deps.registration!.change(
          "settle",
          sessionId,
          this.pendingRegistration.get(sessionId)!,
        );
        if (result !== "rebound") return false;
        this.pendingRegistration.delete(sessionId);
      } catch {
        return false;
      }
    }
    let complete = true;
    try {
      await this.deps.bridge()?.resetOutputHistoryRecovery(sessionId);
    } catch {
      complete = false;
    }
    try {
      await this.deps.retire(sessionId);
    } catch {
      complete = false;
    }
    if (!complete) return false;
    this.pendingRetirement.get(sessionId)?.();
    this.pendingRetirement.delete(sessionId);
    return true;
  }
  /**
   * A checkpoint published before this process lost its in-memory recovery
   * (Main restart) still owes the registration change prepared for it. Only
   * finishes that durable preparation, under the same authorization and a
   * newly held write fence; it never prepares, registers or accepts anything.
   */
  private async finishRegistration(
    sessionId: string,
    authorized: OutputHistoryRecoveryAuthorization,
  ): Promise<void> {
    const registration = this.deps.registration;
    if (!registration || this.pendingRetirement.has(sessionId)) return;
    if (!(await registration.pending(sessionId))) return;
    authorized.assertCurrent();
    await this.assertIdle(sessionId, authorized.ownerWebContentsId);
    authorized.assertCurrent();
    const release = this.deps.acquireFence
      ? await this.deps.acquireFence(sessionId)
      : acquireOutputHistoryRecovery(sessionId);
    try {
      authorized.assertCurrent();
      await this.assertIdle(sessionId, authorized.ownerWebContentsId);
      authorized.assertCurrent();
      const result = await registration.change("settle", sessionId, authorized.projectId);
      authorized.assertCurrent();
      if (result === "rebound") await this.deps.retire(sessionId);
    } finally {
      release();
    }
  }
  // Recovery state is not part of a v3 chat page. Return flags only, under
  // the same caller and physical workspace checks as a recovery review.
  async status(sessionId: string, caller: OutputHistoryRecoveryCaller) {
    const authorized = await this.deps.authorize(sessionId, caller);
    authorized.assertCurrent();
    let state = new SessionManager().readSessionState(sessionId);
    authorized.assertCurrent();
    if (state?.outputHistoryRecovery?.historicalGap === true) {
      await this.finishRegistration(sessionId, authorized).catch(() => {});
      authorized.assertCurrent();
      state = new SessionManager().readSessionState(sessionId);
      authorized.assertCurrent();
    }
    return {
      projectId: authorized.projectId,
      incomplete:
        state?.outputCoverage?.unpaired === true || state?.outputRecoveryIncomplete === true,
      historicalGap: state?.outputHistoryRecovery?.historicalGap === true,
    };
  }
  async plan(
    sessionId: string,
    caller: OutputHistoryRecoveryCaller,
  ): Promise<OutputHistoryRecoveryPlan> {
    let authorized: OutputHistoryRecoveryAuthorization;
    try {
      authorized = await this.deps.authorize(sessionId, caller);
      authorized.assertCurrent();
    } catch {
      return { status: "blocked", sessionId, reason: "unavailable" };
    }
    if (this.pendingRetirement.has(sessionId))
      return {
        status: "blocked",
        sessionId,
        reason: (await this.retire(sessionId)) ? "not_needed" : "storage_error",
      };
    try {
      assertOutputHistoryWriteAvailable(sessionId);
      await this.assertIdle(sessionId, authorized.ownerWebContentsId);
      authorized.assertCurrent();
    } catch {
      return { status: "blocked", sessionId, reason: "busy" };
    }
    try {
      const files = await outputHistoryCacheEvidence(sessionId, authorized.projectId);
      authorized.assertCurrent();
      assertOutputHistoryWriteAvailable(sessionId);
      await this.assertIdle(sessionId, authorized.ownerWebContentsId);
      authorized.assertCurrent();
      this.evidenceFiles.set(sessionId, files);
      return this.recovery.plan(sessionId, this.authority(sessionId, authorized));
    } catch {
      return { status: "blocked", sessionId, reason: "unavailable" };
    } finally {
      this.evidenceFiles.delete(sessionId);
    }
  }
  async apply(
    sessionId: string,
    input: OutputHistoryRecoveryAcceptance,
    caller: OutputHistoryRecoveryCaller,
  ): Promise<OutputHistoryRecoveryResult> {
    if (input?.acceptHistoricalGap !== true)
      return { status: "blocked", sessionId, reason: "confirmation_required" };
    let authorized: OutputHistoryRecoveryAuthorization;
    try {
      authorized = await this.deps.authorize(sessionId, caller);
      authorized.assertCurrent();
    } catch {
      return { status: "blocked", sessionId, reason: "unavailable" };
    }
    let release: (() => void) | undefined;
    try {
      await this.assertIdle(sessionId, authorized.ownerWebContentsId);
      authorized.assertCurrent();
      const files = await outputHistoryCacheEvidence(sessionId, authorized.projectId);
      authorized.assertCurrent();
      await this.assertIdle(sessionId, authorized.ownerWebContentsId);
      authorized.assertCurrent();
      this.evidenceFiles.set(sessionId, files);
      const authority = this.authority(sessionId, authorized);
      const validated = this.recovery.validate(sessionId, input, authority);
      if (validated) {
        if (validated.status === "applied") {
          if (this.pendingRetirement.has(sessionId)) {
            if (!(await this.retire(sessionId)))
              return { status: "blocked", sessionId, reason: "storage_error" };
          } else {
            await this.finishRegistration(sessionId, authorized);
            if (await this.deps.registration?.pending(sessionId))
              return { status: "blocked", sessionId, reason: "storage_error" };
          }
        }
        return validated;
      }
      release = this.deps.acquireFence
        ? await this.deps.acquireFence(sessionId)
        : acquireOutputHistoryRecovery(sessionId);
      authority.assertCurrent();
      await this.deps
        .external()
        ?.quiesceForOutputRecovery(sessionId, authorized.ownerWebContentsId);
      authority.assertCurrent();
      await this.assertIdle(sessionId, authorized.ownerWebContentsId);
      authorized.assertCurrent();
      await this.deps.bridge()?.quiesceForOutputRecovery(sessionId);
      authority.assertCurrent();
      await this.assertIdle(sessionId, authorized.ownerWebContentsId);
      authorized.assertCurrent();
      // A registered Session records which registration this plan replaces
      // before Core can publish it. A stale or foreign registration stops here.
      if (this.deps.registration) {
        const prepared = await this.deps.registration.change(
          "prepare",
          sessionId,
          authorized.projectId,
          input.planId,
        );
        authority.assertCurrent();
        if (prepared === "prepared") this.pendingRegistration.set(sessionId, authorized.projectId);
        else if (prepared !== "unregistered")
          return { status: "blocked", sessionId, reason: "unavailable" };
      }
      let result: OutputHistoryRecoveryResult,
        committedStorageError = false;
      try {
        result = this.recovery.apply(sessionId, input, authority);
      } catch (error) {
        // A failed lease release can happen after atomic state publication.
        // Report it, but settle a proven commit before releasing the ingress fence.
        const durable = this.recovery.validate(sessionId, input, authority);
        if (durable?.status !== "applied") throw error;
        result = durable;
        committedStorageError = true;
      }
      if (result.status !== "applied") {
        // A directory fsync may fail after rename but before Core can return
        // success. The accepted receipt identifies that publication exactly.
        const durable = this.recovery.validate(sessionId, input, authority);
        if (durable?.status === "applied") {
          result = durable;
          committedStorageError = true;
        }
      }
      if (result.status === "applied") {
        // No old Main writer, pending approval or viewer cursor may cross the
        // accepted checkpoint. This does not create input or execute tools.
        new SessionManager().incrementSessionGeneration(sessionId);
        this.pendingRetirement.set(sessionId, release);
        release = undefined;
        if (!(await this.retire(sessionId)))
          return { status: "blocked", sessionId, reason: "storage_error" };
      } else if (this.pendingRegistration.has(sessionId)) {
        // Nothing was published: discard the preparation, keep the registration.
        this.pendingRegistration.delete(sessionId);
        await this.deps
          .registration!.change("settle", sessionId, authorized.projectId)
          .catch(() => {});
      }
      if (committedStorageError) return { status: "blocked", sessionId, reason: "storage_error" };
      return result;
    } catch {
      return { status: "blocked", sessionId, reason: "busy" };
    } finally {
      this.evidenceFiles.delete(sessionId);
      // Only a retained fence can still settle a preparation in this process.
      if (!this.pendingRetirement.has(sessionId)) this.pendingRegistration.delete(sessionId);
      release?.();
    }
  }
}
