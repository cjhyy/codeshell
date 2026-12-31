import type { EncryptionCipher } from "../credentials/cipher.js";
import { join } from "node:path";
import { lockSync } from "../utils/lockfile.js";
import {
  OperationLedger,
  type OperationObservation,
  type OperationPlan,
  type OperationReceipt,
} from "./ledger.js";
import { readOperationSessionOwner, type OperationSessionOwner } from "./session-owner.js";

/** Internal Host seam. No model tool or protocol handler receives resolution authority. */
export class OperationReviewStore {
  constructor(
    private readonly storageRoot: string,
    private readonly legacyEvidence: (
      owner: OperationSessionOwner,
    ) => ReadonlyMap<string, string> = () => new Map(),
    private readonly cipher?: EncryptionCipher,
  ) {}

  private ledger(sessionId: string) {
    return new OperationLedger(this.storageRoot, this.cipher, {
      sessionId,
      read: () => readOperationSessionOwner(this.storageRoot, sessionId),
    });
  }

  reviewDeletion(sessionId: string) {
    return this.ledger(sessionId).reviewDeletion(sessionId);
  }

  acceptDeletion(sessionId: string, revision?: string, host?: "closed" | (() => void)) {
    const readOwner = () => readOperationSessionOwner(this.storageRoot, sessionId);
    this.ledger(sessionId).reviewDeletion(sessionId, {
      revision,
      evidence: () => this.legacyEvidence(readOwner()),
      // Only a Host holding its deletion fence can attest that the worker
      // stopped. A crash may leave "active" on disk indefinitely.
      guard: () =>
        this.idleGuard(
          sessionId,
          readOwner(),
          typeof host === "function" ? host : () => {},
          host !== undefined,
        )(),
    });
  }

  review(sessionId: string) {
    const owner = readOperationSessionOwner(this.storageRoot, sessionId);
    return {
      owner,
      ...this.ledger(sessionId).reviewSession(sessionId, this.legacyEvidence(owner)),
    };
  }

  resolve(
    sessionId: string,
    owner: OperationSessionOwner,
    id: string,
    revision: string,
    assertIdle: () => void,
  ): void {
    this.ledger(sessionId).resolveReview(
      sessionId,
      id,
      revision,
      this.legacyEvidence(owner),
      this.idleGuard(sessionId, owner, assertIdle),
    );
  }

  private idleGuard(
    sessionId: string,
    owner: OperationSessionOwner,
    assertIdle: () => void,
    hostStopped = false,
  ) {
    return () => {
      // Same lock as SessionManager.startSessionRun/saveState. Never await or wait
      // for this lock while holding the ledger: contention fails closed immediately.
      const release = lockSync(join(owner.directory, "state.json"), {
        stale: 10_000,
        update: 5_000,
        retries: 0,
        realpath: false,
      });
      try {
        assertIdle();
        const current = readOperationSessionOwner(this.storageRoot, sessionId);
        if (
          current.binding !== owner.binding ||
          (!hostStopped && current.state.status === "active")
        )
          throw new Error("Operation Session changed or is running");
        return release;
      } catch (error) {
        release();
        throw error;
      }
    };
  }

  readRecovery(
    sessionId: string,
    owner: OperationSessionOwner,
    id: string,
    revision: string,
    assertIdle: () => void,
  ) {
    return this.ledger(sessionId).readReviewRecovery(
      sessionId,
      id,
      revision,
      this.legacyEvidence(owner),
      this.idleGuard(sessionId, owner, assertIdle),
    );
  }

  provePlan(sessionId: string, receipt: OperationReceipt, plan: OperationPlan): boolean {
    return plan.sessionId === sessionId && this.ledger(sessionId).provePlan(receipt, plan);
  }

  observe(
    sessionId: string,
    owner: OperationSessionOwner,
    id: string,
    revision: string,
    result: OperationObservation["result"],
    actions: string[],
    evidence: unknown,
    assertIdle: () => void,
  ) {
    return this.ledger(sessionId).observeReview(
      sessionId,
      id,
      revision,
      this.legacyEvidence(owner),
      result,
      actions,
      evidence,
      this.idleGuard(sessionId, owner, assertIdle),
    );
  }
}
