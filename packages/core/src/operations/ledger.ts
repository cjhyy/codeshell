import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { getDefaultCredentialCipher, type EncryptionCipher } from "../credentials/cipher.js";
import { mutateJsonFile } from "../utils/file-mutex.js";
import { operationFile, readOperationFile } from "./files.js";
import { OperationRecoveryFiles } from "./recovery.js";
import type { OperationSessionOwner } from "./session-owner.js";
import { transcriptMayOweVerification } from "./transcript-writes.js";
import {
  assertNoOperationArtifacts,
  ledgerStateSchema,
  OperationArchives,
  OPERATION_ACTIVE_MAX_BYTES,
  OPERATION_ACTIVE_MAX_RECORDS,
  type LedgerState,
} from "./archive.js";

import {
  digest,
  label,
  reference,
  observationSchema,
  operationErrors,
  type OperationError,
  type OperationObservation,
  type OperationReceipt,
  type OperationReference,
  type OperationReview,
} from "./schema.js";
export { operationStates, operationErrors } from "./schema.js";
export type {
  OperationState,
  OperationError,
  OperationObservation,
  OperationReceipt,
  OperationReference,
  OperationReview,
} from "./schema.js";

/** Trusted adapter input. Values are HMACed; parameters/bodies never enter the ledger. */
export interface OperationPlan {
  sessionId: string;
  /** Stable user-intent identity, never a randomly regenerated model tool-call ID. */
  intentId: string;
  /** Optional fixed semantic item within a batch/user intent; privately HMACed. */
  intentVariant?: unknown;
  service: string;
  action: string;
  channel: string;
  account: unknown;
  target: unknown;
  parameters: unknown;
  postcondition: unknown;
  /** Trusted normalized provider identity; null/missing dimensions conservatively overlap. */
  conflictScope?: {
    format?: string;
    instance?: string | null;
    account?: string | null;
    target?: unknown;
  };
}

/** Provider-owned normalization of authenticated legacy resource identities. */
export interface OperationConflictScopeResolver {
  format: string;
  resolveTarget(plan: OperationPlan): unknown | undefined;
}

/** Trusted adapter evidence only. Domain interpretation belongs to the adapter. */
export interface OperationRecoveryInput {
  schema: 1;
  plan: OperationPlan;
  payload: unknown;
}

/** Reject non-JSON, cycles, oversized/deep values, and ambiguous key ordering. */
export function canonicalOperationValue(value: unknown, maxBytes = 64 * 1024): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 512 * 1024)
    throw new Error("Invalid operation input bound");
  const seen = new Set<object>();
  let nodes = 0;
  const visit = (input: unknown, depth: number): unknown => {
    if (++nodes > 10_000 || depth > 20) throw new Error("Operation input exceeds bounds");
    if (input === null || typeof input === "boolean" || typeof input === "string") return input;
    if (typeof input === "number" && Number.isFinite(input)) return input;
    if (!input || typeof input !== "object" || seen.has(input))
      throw new Error("Operation input must be finite JSON");
    seen.add(input);
    try {
      if (Array.isArray(input)) return input.map((item) => visit(item, depth + 1));
      if (
        Object.getPrototypeOf(input) !== Object.prototype &&
        Object.getPrototypeOf(input) !== null
      )
        throw new Error("Operation input must be plain JSON");
      const result: Record<string, unknown> = Object.create(null);
      for (const key of Object.keys(input).sort()) {
        const descriptor = Object.getOwnPropertyDescriptor(input, key)!;
        if (!Object.hasOwn(descriptor, "value"))
          throw new Error("Operation input cannot have accessors");
        result[key] = visit(descriptor.value, depth + 1);
      }
      return result;
    } finally {
      seen.delete(input);
    }
  };
  const serialized = JSON.stringify(visit(value, 0));
  if (Buffer.byteLength(serialized) > maxBytes) throw new Error("Operation input exceeds bounds");
  return serialized;
}

/**
 * Owner-only sidecar outside individual transcripts. Short synchronous transactions
 * serialize processes; no lock is held while approval, tools, or network await.
 * The supplied Host cipher protects the stable HMAC key. Headless defaults are
 * explicitly owner-only plaintext, as with credentials; this is not an OS sandbox.
 */
export class OperationLedger {
  private readonly directory: string;
  private readonly file: string;
  private readonly scope: string;
  private readonly rootIdentity: { dev: number; ino: number };
  private opened = false;
  private readonly knownOwners = new Map<string, string>();
  private readonly sealedIds = new Set<string>();
  private readonly finalizedSessions = new Set<string>();
  private capturedIncarnation: string | undefined;
  private readonly conflictScopeResolvers = new Map<string, OperationConflictScopeResolver>();

  setConflictScopeResolver(service: string, resolver: OperationConflictScopeResolver): void {
    label.parse(service);
    label.parse(resolver.format);
    this.conflictScopeResolvers.set(service, resolver);
  }

  constructor(
    storageRoot: string,
    private readonly cipher: EncryptionCipher = getDefaultCredentialCipher(),
    private readonly ownerBinding?: {
      sessionId: string;
      read(): OperationSessionOwner;
    },
    private readonly initialProtectedKey?: string,
    private readonly assertTransactionCurrent?: () => void,
  ) {
    mkdirSync(resolve(storageRoot), { recursive: true, mode: 0o700 });
    // Path aliases must not create independent idempotency identities for the
    // same physical ledger. Pin the actual root as well as its lock path.
    this.scope = realpathSync(resolve(storageRoot));
    const root = lstatSync(this.scope);
    if (!root.isDirectory()) throw new Error("Invalid operation storage root");
    this.rootIdentity = { dev: root.dev, ino: root.ino };
    this.directory = join(this.scope, ".operations");
    this.file = join(this.directory, "ledger.json");
  }

  private transact<R>(
    mutation: (
      state: LedgerState,
      key: Buffer,
      archives: OperationArchives,
    ) => { value?: LedgerState; result: R },
    guard?: () => () => void,
  ): R {
    const root = lstatSync(this.scope);
    if (
      !root.isDirectory() ||
      root.isSymbolicLink() ||
      root.dev !== this.rootIdentity.dev ||
      root.ino !== this.rootIdentity.ino
    )
      throw new Error("Operation storage root changed");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const info = lstatSync(this.directory);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error("Invalid operation directory");
    let releaseGuard: (() => void) | undefined;
    let result: R | undefined;
    try {
      result = mutateJsonFile<LedgerState, R>(this.file, {
        maxBytes: OPERATION_ACTIVE_MAX_BYTES,
        mode: 0o600,
        parse: (raw) => {
          if (raw === undefined) {
            if (this.opened) throw new Error("Operation ledger disappeared");
            assertNoOperationArtifacts(this.directory);
            return {
              schema: 1,
              key: this.initialProtectedKey ?? this.cipher.encrypt(randomBytes(32).toString("hex")),
              records: {},
            };
          }
          const state = ledgerStateSchema.parse(JSON.parse(raw));
          if (Object.keys(state.records).length > OPERATION_ACTIVE_MAX_RECORDS)
            throw new Error("Operation ledger exceeds bounds");
          for (const [id, record] of Object.entries(state.records))
            if (id !== record.id) throw new Error("Operation ledger identity mismatch");
          for (const id of Object.keys(state.observations ?? {}))
            if (!state.records[id]) throw new Error("Operation observation identity mismatch");
          return state;
        },
        serialize: (state) => JSON.stringify(state),
        mutation: (state) => {
          releaseGuard = guard?.();
          if (
            this.ownerBinding &&
            this.capturedIncarnation !== undefined &&
            this.ownerBinding.read().incarnation !== this.capturedIncarnation
          )
            throw new Error("Operation Session incarnation changed");
          const secret = this.cipher.decrypt(state.key);
          if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error("Invalid operation key");
          const key = Buffer.from(secret, "hex");
          try {
            const archives = new OperationArchives(this.directory, key, state);
            this.assertTransactionCurrent?.();
            const result = mutation(state, key, archives);
            if (result.value !== undefined) {
              archives.collect();
              result.value = archives.retain();
            }
            return result;
          } finally {
            key.fill(0);
          }
        },
      });
    } finally {
      releaseGuard?.();
    }
    this.opened = true;
    return structuredClone(result!);
  }

  private absent(): boolean {
    if (existsSync(this.file) || this.opened) return false;
    if (existsSync(this.directory)) assertNoOperationArtifacts(this.directory);
    return true;
  }

  private hash(key: Buffer, purpose: string, value: unknown): string {
    return (
      createHmac("sha256", key)
        // The persisted random key is the namespace. Restoring/moving the same
        // ledger must preserve its pending identities rather than erase them.
        .update(
          canonicalOperationValue([purpose, value], purpose === "plan" ? 512 * 1024 : 64 * 1024),
        )
        .digest("hex")
    );
  }

  private matchesPlan(key: Buffer, receipt: OperationReceipt, plan: OperationPlan): boolean {
    return (
      receipt.owner === this.hash(key, "owner", plan.sessionId) &&
      (receipt.ownerIncarnation === undefined ||
        receipt.ownerIncarnation === this.incarnation(key, plan.sessionId)) &&
      receipt.id ===
        this.hash(key, "intent", [plan.sessionId, plan.intentId, plan.intentVariant ?? null]) &&
      receipt.fingerprint ===
        this.hash(key, "plan", [
          plan.service,
          plan.action,
          plan.channel,
          plan.account,
          plan.target,
          plan.parameters,
          plan.postcondition,
        ])
    );
  }

  private conflictScope(
    key: Buffer,
    plan: OperationPlan,
  ): NonNullable<OperationReceipt["conflictScope"]> {
    const account =
      plan.account && typeof plan.account === "object" && !Array.isArray(plan.account)
        ? (plan.account as Record<string, unknown>)
        : undefined;
    const selected = plan.conflictScope;
    const instance =
      selected && Object.hasOwn(selected, "instance") ? selected.instance : account?.instance;
    const identity =
      selected && Object.hasOwn(selected, "account")
        ? selected.account
        : account
          ? account.id
          : typeof plan.account === "string"
            ? plan.account
            : undefined;
    const resolver = this.conflictScopeResolvers.get(plan.service);
    const format = resolver?.format ?? selected?.format;
    if (format !== undefined) label.parse(format);
    const target = resolver
      ? resolver.resolveTarget(plan)
      : selected && Object.hasOwn(selected, "target")
        ? selected.target
        : plan.target;
    const known = (value: unknown) =>
      value !== undefined &&
      value !== null &&
      value !== "" &&
      !(typeof value === "object" && Object.keys(value).length === 0);
    return {
      ...(format ? { format } : {}),
      ...(known(instance) ? { instance: this.hash(key, "conflict-instance", instance) } : {}),
      ...(known(identity) ? { account: this.hash(key, "conflict-account", identity) } : {}),
      ...(known(target) ? { target: this.hash(key, "conflict-target", target) } : {}),
    };
  }

  private unresolved(receipt: OperationReceipt): boolean {
    return !!receipt.attemptId && receipt.state !== "verified" && !receipt.operatorResolution;
  }

  private recoverConflictScope(
    key: Buffer,
    receipt: OperationReceipt,
  ): NonNullable<OperationReceipt["conflictScope"]> {
    const resolver = this.conflictScopeResolvers.get(receipt.service);
    if (receipt.conflictScope && (!resolver || receipt.conflictScope.format === resolver.format))
      return receipt.conflictScope;
    if (receipt.recovery) {
      try {
        const input = JSON.parse(
          new OperationRecoveryFiles(this.directory).read(
            key,
            receipt.id,
            receipt.recovery.prepared,
          ),
        ) as OperationRecoveryInput;
        if (input.schema === 1 && this.matchesPlan(key, receipt, input.plan)) {
          if (resolver && resolver.resolveTarget(input.plan) === undefined) return {};
          return this.conflictScope(key, input.plan);
        }
      } catch {
        // Unprovable legacy identity fences this provider, not unrelated providers.
      }
    }
    return {};
  }

  /** Persist old conflict proof before removing credentials. No body or token is published. */
  protectUnresolvedWrites(service: string): number {
    label.parse(service);
    if (this.absent()) return 0;
    const root = lstatSync(this.scope);
    if (
      !root.isDirectory() ||
      root.dev !== this.rootIdentity.dev ||
      root.ino !== this.rootIdentity.ino
    )
      throw new Error("Operation storage root changed");
    const directory = lstatSync(this.directory);
    if (!directory.isDirectory() || directory.isSymbolicLink())
      throw new Error("Invalid operation directory");
    // Offline cleanup can run without the Desktop key. Preserve encrypted evidence;
    // a provider-wide wildcard is sufficient to fence future sends after restart.
    return mutateJsonFile<LedgerState, number>(this.file, {
      maxBytes: OPERATION_ACTIVE_MAX_BYTES,
      mode: 0o600,
      parse: (raw) => {
        if (raw === undefined) throw new Error("Operation ledger disappeared");
        return ledgerStateSchema.parse(JSON.parse(raw));
      },
      serialize: (state) => JSON.stringify(state),
      mutation: (state) => {
        let key: Buffer | undefined;
        try {
          const secret = this.cipher.decrypt(state.key);
          if (/^[a-f0-9]{64}$/.test(secret)) key = Buffer.from(secret, "hex");
        } catch {
          /* Missing Host key leaves an intentionally broad barrier. */
        }
        try {
          let count = 0;
          for (const receipt of Object.values(state.records)) {
            if (receipt.service !== service || !this.unresolved(receipt)) continue;
            const resolver = this.conflictScopeResolvers.get(receipt.service);
            if (
              !receipt.conflictScope ||
              (resolver && receipt.conflictScope.format !== resolver.format)
            )
              receipt.conflictScope = key ? this.recoverConflictScope(key, receipt) : {};
            count++;
          }
          return { ...(count ? { value: state } : {}), result: count };
        } finally {
          key?.fill(0);
        }
      },
    })!;
  }

  private conflicts(key: Buffer, a: OperationReceipt, b: OperationReceipt): boolean {
    if (a.service !== b.service) return false;
    const left = this.recoverConflictScope(key, a);
    const right = this.recoverConflictScope(key, b);
    return (["instance", "account", "target"] as const).every(
      (dimension) =>
        (dimension === "target" && left.format !== right.format) ||
        !left[dimension] ||
        !right[dimension] ||
        left[dimension] === right[dimension],
    );
  }

  /** Capture original inputs before send, then at most one original immutable read identity. */
  captureRecovery(
    plan: OperationPlan,
    id: string,
    phase: "prepared" | "identity",
    payload: unknown,
  ): void {
    if (this.finalizedSessions.has(plan.sessionId) || this.sealedIds.has(id))
      throw new Error("Operation recovery has finalized");
    this.transact((state, key, archives) => {
      const receipt = archives.lookup(digest.parse(id));
      if (
        !receipt ||
        !this.matchesPlan(key, receipt, plan) ||
        this.knownOwners.get(id) !== plan.sessionId ||
        receipt.state !== (phase === "prepared" ? "planned" : "succeeded")
      )
        throw new Error("Operation recovery input changed");
      const input: OperationRecoveryInput = { schema: 1, plan, payload };
      const stored = new OperationRecoveryFiles(this.directory).save(
        key,
        id,
        canonicalOperationValue(input, 512 * 1024),
      );
      if (phase === "prepared") {
        if (receipt.recovery && receipt.recovery.prepared !== stored)
          throw new Error("Prepared operation recovery is immutable");
        receipt.recovery ??= { prepared: stored };
      } else {
        if (!receipt.recovery) throw new Error("Original prepared recovery input is missing");
        if (receipt.recovery.identity && receipt.recovery.identity !== stored)
          throw new Error("Original operation read identity is immutable");
        receipt.recovery.identity = stored;
      }
      return { value: state, result: undefined };
    });
  }

  /** Exact plan proof for a trusted adapter's candidate; never exposes the ledger key. */
  provePlan(receipt: OperationReceipt, plan: OperationPlan): boolean {
    return this.transact((state, key, archives) => {
      const current = archives.lookup(digest.parse(receipt.id));
      return {
        result:
          !!current &&
          current.fingerprint === receipt.fingerprint &&
          current.attemptId === receipt.attemptId &&
          this.matchesPlan(key, current, plan),
      };
    });
  }

  private reviewedReceipt(
    state: LedgerState,
    key: Buffer,
    sessionId: string,
    id: string,
    revision: string,
    legacyEvidence: ReadonlyMap<string, string>,
    archives: OperationArchives,
  ): { receipt: OperationReceipt; incarnation: string } {
    const incarnation = this.incarnation(key, sessionId);
    const owner = this.hash(key, "owner", sessionId);
    const receipt = archives.lookup(digest.parse(id));
    if (
      !incarnation ||
      !receipt ||
      !this.matchesOwner(receipt, owner, incarnation) ||
      receipt.state !== "unknown" ||
      !receipt.attemptId ||
      this.hash(key, "review", receipt) !== digest.parse(revision) ||
      (!receipt.ownerIncarnation &&
        legacyEvidence.get(id) !==
          JSON.stringify([receipt.owner, receipt.fingerprint, receipt.attemptId]))
    )
      throw new Error("Operation read review is stale or unproven");
    if (
      Object.values(state.records).some(
        (entry) => this.matchesOwner(entry, owner, incarnation) && entry.state === "running",
      )
    )
      throw new Error("Operation Session is running");
    return { receipt, incarnation };
  }

  /** Private Host adapter input. Never returned by a model tool or renderer API. */
  readReviewRecovery(
    sessionId: string,
    id: string,
    revision: string,
    legacyEvidence: ReadonlyMap<string, string>,
    guard: () => () => void,
  ): { receipt: OperationReceipt; input?: OperationRecoveryInput } {
    return this.transact((state, key, archives) => {
      const { receipt } = this.reviewedReceipt(
        state,
        key,
        sessionId,
        id,
        revision,
        legacyEvidence,
        archives,
      );
      if ((state.observations?.[id]?.length ?? 0) >= 20)
        throw new Error("Operation observation history is full");
      let input: OperationRecoveryInput | undefined;
      if (receipt.recovery) {
        input = JSON.parse(
          new OperationRecoveryFiles(this.directory).read(
            key,
            id,
            receipt.recovery.identity ?? receipt.recovery.prepared,
          ),
        );
        if (!input || input.schema !== 1 || !this.matchesPlan(key, receipt, input.plan))
          throw new Error("Original recovery plan is unproven");
      }
      return { result: { receipt, ...(input ? { input } : {}) } };
    }, guard);
  }

  /** Append an independent present-state observation. The original receipt never changes. */
  observeReview(
    sessionId: string,
    id: string,
    revision: string,
    legacyEvidence: ReadonlyMap<string, string>,
    result: OperationObservation["result"],
    actions: string[],
    evidence: unknown,
    guard: () => () => void,
  ): OperationObservation {
    return this.transact((state, key, archives) => {
      const { incarnation } = this.reviewedReceipt(
        state,
        key,
        sessionId,
        id,
        revision,
        legacyEvidence,
        archives,
      );
      const history = state.observations?.[id] ?? [];
      if (history.length >= 20) throw new Error("Operation observation history is full");
      const observation = observationSchema.parse({
        id: randomUUID(),
        at: Date.now(),
        reviewedRevision: revision,
        ownerIncarnation: incarnation,
        result,
        actions,
        evidence: this.hash(key, "observation-evidence", evidence),
      });
      state.observations ??= {};
      state.observations[id] = [...history, observation];
      return { value: state, result: observation };
    }, guard);
  }

  private incarnation(key: Buffer, sessionId: string): string | undefined {
    if (!this.ownerBinding) return undefined;
    if (this.ownerBinding.sessionId !== sessionId) throw new Error("Operation owner mismatch");
    const current = this.ownerBinding.read().incarnation;
    if (this.capturedIncarnation !== undefined && current !== this.capturedIncarnation)
      throw new Error("Operation Session incarnation changed");
    this.capturedIncarnation = current;
    return this.hash(key, "incarnation", current);
  }

  private matchesOwner(receipt: OperationReceipt, owner: string, incarnation?: string): boolean {
    return (
      receipt.owner === owner &&
      (incarnation === undefined ||
        receipt.ownerIncarnation === undefined ||
        receipt.ownerIncarnation === incarnation)
    );
  }

  private resolvedForOwner(receipt: OperationReceipt, incarnation?: string): boolean {
    return (
      !!receipt.operatorResolution &&
      incarnation !== undefined &&
      receipt.ownerIncarnation === incarnation
    );
  }

  /** A native delete confirmation covers the exact set, including entries beyond the review page. */
  reviewDeletion(
    sessionId: string,
    commit?: {
      revision?: string;
      evidence: () => ReadonlyMap<string, string>;
      guard: () => () => void;
    },
  ): { count: number; revision?: string } {
    const empty = () => {
      if (commit?.revision !== undefined) throw new Error("Operation review is stale");
      return { count: 0 };
    };
    if (this.absent()) return empty();
    return this.transact(
      (state, key, archives) => {
        const owner = this.hash(key, "owner", sessionId);
        const candidates = Object.values(state.records).filter(
          (entry) => entry.owner === owner && this.unresolved(entry),
        );
        if (!candidates.length) return { result: empty() };
        const incarnation = this.incarnation(key, sessionId);
        if (!incarnation) throw new Error("Operation deletion requires durable Host ownership");
        const pending = candidates.filter((entry) => this.matchesOwner(entry, owner, incarnation));
        if (!pending.length) return { result: empty() };
        const revision = pending.reduce(
          (prior, receipt) =>
            this.hash(key, "deletion", [prior, this.hash(key, "review", receipt)]),
          incarnation,
        );
        const result = { count: pending.length, revision };
        if (!commit) return { result };
        if (commit.revision !== revision) throw new Error("Operation review is stale");
        const evidence = pending.some((entry) => !entry.ownerIncarnation)
          ? commit.evidence()
          : undefined;
        for (const receipt of pending) {
          archives.lookup(receipt.id);
          // The deletion guard holds the idle Session lock. A process can exit
          // after dispatch or before verification, without sealing its receipt.
          const reviewedRevision = this.hash(key, "review", receipt);
          if (receipt.state === "running" || receipt.state === "succeeded") {
            receipt.state = "unknown";
            receipt.updatedAt = Date.now();
          }
          if (receipt.state !== "unknown") throw new Error("Unexpected operation state");
          if (
            !receipt.ownerIncarnation &&
            evidence?.get(receipt.id) !==
              JSON.stringify([receipt.owner, receipt.fingerprint, receipt.attemptId])
          )
            throw new Error("Legacy operation ownership is unproven");
          this.acceptUncertainty(receipt, incarnation, reviewedRevision);
        }
        return { value: state, result };
      },
      commit?.revision ? commit.guard : undefined,
    );
  }

  private acceptUncertainty(
    receipt: OperationReceipt,
    incarnation: string,
    reviewedRevision: string,
  ) {
    receipt.ownerIncarnation = incarnation;
    receipt.operatorResolution = {
      id: randomUUID(),
      decision: "accept_uncertainty",
      at: Date.now(),
      reviewedRevision,
    };
  }

  /** Bounded masked Host review. The original receipt and payload never leave the ledger. */
  reviewSession(
    sessionId: string,
    legacyEvidence: ReadonlyMap<string, string>,
  ): {
    records: OperationReview[];
    truncated: boolean;
  } {
    if (this.absent()) return { records: [], truncated: false };
    return this.transact((state, key, archives) => {
      const owner = this.hash(key, "owner", sessionId);
      const incarnation = this.incarnation(key, sessionId);
      if (!incarnation) throw new Error("Operation review requires durable Host ownership");
      const selected = Object.values(state.records)
        .filter(
          (entry) =>
            this.matchesOwner(entry, owner, incarnation) &&
            entry.attemptId &&
            entry.state !== "verified",
        )
        .sort(
          (a, b) =>
            Number(!!a.operatorResolution) - Number(!!b.operatorResolution) ||
            b.createdAt - a.createdAt ||
            a.id.localeCompare(b.id),
        );
      for (const entry of selected.slice(0, 50)) archives.lookup(entry.id);
      return {
        result: {
          records: selected.slice(0, 50).map((entry) => ({
            id: entry.id,
            revision: this.hash(key, "review", entry),
            service: entry.service,
            action: entry.action,
            state: entry.state,
            createdAt: entry.createdAt,
            hasReference: !!entry.reference,
            canResolve:
              entry.state === "unknown" &&
              !entry.operatorResolution &&
              (entry.ownerIncarnation === incarnation ||
                legacyEvidence.get(entry.id) ===
                  JSON.stringify([entry.owner, entry.fingerprint, entry.attemptId])),
            ...(entry.operatorResolution ? { resolvedAt: entry.operatorResolution.at } : {}),
            ...(() => {
              const history = state.observations?.[entry.id];
              const latest = history
                ?.slice()
                .reverse()
                .find((item) => item.ownerIncarnation === incarnation);
              return latest
                ? {
                    observation: {
                      id: latest.id,
                      at: latest.at,
                      result: latest.result,
                      actions: latest.actions,
                    },
                  }
                : {};
            })(),
          })),
          truncated: selected.length > 50,
        },
      };
    });
  }

  /** Native Host confirmation only. This records a decision, never provider success. */
  resolveReview(
    sessionId: string,
    id: string,
    expectedRevision: string,
    legacyEvidence: ReadonlyMap<string, string>,
    guard: () => () => void,
  ): void {
    this.transact((state, key, archives) => {
      const owner = this.hash(key, "owner", sessionId);
      const incarnation = this.incarnation(key, sessionId);
      if (!incarnation) throw new Error("Operation resolution requires durable Host ownership");
      const receipt = archives.lookup(digest.parse(id));
      if (
        !receipt ||
        !this.matchesOwner(receipt, owner, incarnation) ||
        receipt.state !== "unknown" ||
        !receipt.attemptId ||
        receipt.operatorResolution ||
        this.hash(key, "review", receipt) !== digest.parse(expectedRevision)
      )
        throw new Error("Operation review is stale");
      if (
        !receipt.ownerIncarnation &&
        legacyEvidence.get(id) !==
          JSON.stringify([receipt.owner, receipt.fingerprint, receipt.attemptId])
      )
        throw new Error("Legacy operation ownership is unproven");
      if (
        Object.values(state.records).some(
          (entry) => this.matchesOwner(entry, owner, incarnation) && entry.state === "running",
        )
      )
        throw new Error("Operation Session is running");
      this.acceptUncertainty(receipt, incarnation, expectedRevision);
      return { value: state, result: undefined };
    }, guard);
  }

  prepare(plan: OperationPlan): OperationReceipt {
    if (this.finalizedSessions.has(plan.sessionId)) throw new Error("Operation run has finalized");
    for (const id of [plan.sessionId, plan.intentId])
      if (typeof id !== "string" || !id || id.length > 500)
        throw new Error("Invalid operation owner");
    for (const item of [plan.service, plan.action, plan.channel]) label.parse(item);
    const prepared = this.transact((state, key, archives) => {
      const owner = this.hash(key, "owner", plan.sessionId);
      const incarnation = this.incarnation(key, plan.sessionId);
      const id = this.hash(key, "intent", [
        plan.sessionId,
        plan.intentId,
        plan.intentVariant ?? null,
      ]);
      const fingerprint = this.hash(key, "plan", [
        plan.service,
        plan.action,
        plan.channel,
        plan.account,
        plan.target,
        plan.parameters,
        plan.postcondition,
      ]);
      const existing = archives.lookup(id);
      if (existing) {
        if (
          existing.owner !== owner ||
          existing.fingerprint !== fingerprint ||
          (existing.ownerIncarnation !== undefined && existing.ownerIncarnation !== incarnation)
        )
          throw new Error("Operation intent conflicts with its immutable plan");
        return { result: existing };
      }
      if (Object.keys(state.records).length >= OPERATION_ACTIVE_MAX_RECORDS) {
        archives.collect();
        Object.assign(state, archives.retain(true));
        if (Object.keys(state.records).length >= OPERATION_ACTIVE_MAX_RECORDS)
          throw new Error("Operation ledger is full");
      }
      const now = Date.now();
      const receipt: OperationReceipt = {
        id,
        owner,
        fingerprint,
        conflictScope: this.conflictScope(key, plan),
        service: plan.service,
        action: plan.action,
        channel: plan.channel,
        state: "planned",
        createdAt: now,
        updatedAt: now,
        ...(incarnation ? { ownerIncarnation: incarnation } : {}),
      };
      state.records[id] = receipt;
      return { value: state, result: receipt };
    });
    this.knownOwners.set(prepared.id, plan.sessionId);
    return prepared;
  }

  /** Native Host only: one immutable reservation, including its non-sendable default identity.
   * The blocked anchor deliberately occupies the legacy single-write intent. Slots are
   * published in the same ledger transaction; orphan encrypted recovery is never authority.
   */
  reserveBatch(
    anchor: OperationPlan,
    items: readonly OperationPlan[],
    approval: unknown,
    assertCurrent: () => void,
  ): { anchor: OperationReceipt; slots: OperationReceipt[] } {
    if (
      this.finalizedSessions.has(anchor.sessionId) ||
      anchor.intentVariant !== undefined ||
      items.length < 1 ||
      items.length > 8
    )
      throw new Error("Invalid operation batch");
    for (const id of [anchor.sessionId, anchor.intentId])
      if (typeof id !== "string" || !id || id.length > 500)
        throw new Error("Invalid operation owner");
    canonicalOperationValue([anchor, items, approval], 384 * 1024);
    const prepared = this.transact((state, key, archives) => {
      assertCurrent();
      const owner = this.hash(key, "owner", anchor.sessionId);
      const incarnation = this.incarnation(key, anchor.sessionId);
      if (!incarnation) throw new Error("Batch requires a durable Session owner");
      const make = (plan: OperationPlan, blocked: boolean): OperationReceipt => {
        if (
          plan.sessionId !== anchor.sessionId ||
          plan.intentId !== anchor.intentId ||
          plan.service !== anchor.service ||
          plan.action !== anchor.action ||
          plan.channel !== anchor.channel ||
          canonicalOperationValue(plan.account) !== canonicalOperationValue(anchor.account)
        )
          throw new Error("Batch membership changed");
        for (const item of [plan.service, plan.action, plan.channel]) label.parse(item);
        const id = this.hash(key, "intent", [
          plan.sessionId,
          plan.intentId,
          plan.intentVariant ?? null,
        ]);
        // Even an identical prior reservation is never upgraded or reactivated.
        if (archives.lookup(id)) throw new Error("Operation intent already reserved");
        return {
          id,
          owner,
          ownerIncarnation: incarnation,
          fingerprint: this.hash(key, "plan", [
            plan.service,
            plan.action,
            plan.channel,
            plan.account,
            plan.target,
            plan.parameters,
            plan.postcondition,
          ]),
          service: plan.service,
          conflictScope: this.conflictScope(key, plan),
          action: plan.action,
          channel: plan.channel,
          state: blocked ? "blocked" : "planned",
          ...(blocked ? { error: "unsupported" as const } : {}),
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
      };
      const root = make(anchor, true);
      const slots = items.map((plan, index) => {
        if (plan.intentVariant !== undefined) throw new Error("Batch slot identity is Host-owned");
        return make({ ...plan, intentVariant: { batchId: root.id, index } }, false);
      });
      if (Object.keys(state.records).length + slots.length + 1 > OPERATION_ACTIVE_MAX_RECORDS) {
        archives.collect();
        Object.assign(state, archives.retain(true));
        if (Object.keys(state.records).length + slots.length + 1 > OPERATION_ACTIVE_MAX_RECORDS)
          throw new Error("Operation ledger is full");
      }
      const stored = new OperationRecoveryFiles(this.directory).save(
        key,
        root.id,
        canonicalOperationValue({ schema: 1, plan: anchor, payload: approval }, 512 * 1024),
      );
      root.recovery = { prepared: stored };
      assertCurrent();
      for (const receipt of [root, ...slots]) state.records[receipt.id] = receipt;
      return { value: state, result: { anchor: root, slots } };
    });
    for (const receipt of [prepared.anchor, ...prepared.slots])
      this.knownOwners.set(receipt.id, anchor.sessionId);
    return prepared;
  }

  /** Exact immutable membership proof; archived receipts retain the same identity. */
  batchReceipts(anchor: OperationPlan, items: readonly OperationPlan[]): OperationReceipt[] {
    return this.transact((_state, key, archives) => {
      const rootId = this.hash(key, "intent", [anchor.sessionId, anchor.intentId, null]);
      const root = archives.lookup(rootId);
      if (
        !root ||
        root.state !== "blocked" ||
        root.attemptId ||
        !root.recovery ||
        !this.matchesPlan(key, root, anchor)
      )
        throw new Error("Batch approval is unavailable");
      const result = items.map((plan, index) => {
        const slot = { ...plan, intentVariant: { batchId: rootId, index } };
        const receipt = archives.lookup(
          this.hash(key, "intent", [slot.sessionId, slot.intentId, slot.intentVariant]),
        );
        if (!receipt || !this.matchesPlan(key, receipt, slot))
          throw new Error("Batch membership changed");
        return receipt;
      });
      return { result };
    });
  }

  /** Admission failure/Host revocation also seals slots when no Engine ever started. */
  sealBatch(anchor: OperationPlan, items: readonly OperationPlan[]): void {
    const receipts = this.batchReceipts(anchor, items);
    for (const receipt of receipts) this.sealedIds.add(receipt.id);
    this.transact((state, key, archives) => {
      let changed = false;
      for (let index = 0; index < receipts.length; index++) {
        const current = archives.lookup(receipts[index].id);
        const plan = {
          ...items[index],
          intentVariant: {
            batchId: this.hash(key, "intent", [anchor.sessionId, anchor.intentId, null]),
            index,
          },
        };
        if (!current || !this.matchesPlan(key, current, plan))
          throw new Error("Batch membership changed");
        if (
          current.state === "planned" ||
          current.state === "running" ||
          current.state === "succeeded"
        ) {
          current.state = current.state === "planned" ? "blocked" : "unknown";
          current.error ??= "cancelled";
          current.updatedAt = Date.now();
          changed = true;
        }
      }
      return { ...(changed ? { value: state } : {}), result: undefined };
    });
  }

  claim(id: string, previousVerifiedId?: string): { receipt: OperationReceipt; claimed: boolean } {
    return this.transact<{ receipt: OperationReceipt; claimed: boolean }>(
      (state, key, archives) => {
        const receipt = archives.lookup(digest.parse(id));
        if (!receipt) throw new Error("Operation does not exist");
        // A receipt cannot itself grant ownership to an unbound or different
        // incarnation caller, even if that caller learned a bound planned id.
        if (
          receipt.ownerIncarnation !== undefined &&
          receipt.ownerIncarnation !==
            (this.ownerBinding ? this.incarnation(key, this.ownerBinding.sessionId) : undefined)
        )
          return { result: { receipt, claimed: false } };
        if (this.sealedIds.has(id) && receipt.state === "planned") {
          receipt.state = "blocked";
          receipt.error = "cancelled";
          receipt.updatedAt = Date.now();
          return { value: state, result: { receipt, claimed: false } };
        }
        if (receipt.state !== "planned") return { result: { receipt, claimed: false } };
        if (previousVerifiedId) {
          const previous = archives.lookup(digest.parse(previousVerifiedId));
          if (
            !previous ||
            previous.state !== "verified" ||
            previous.owner !== receipt.owner ||
            previous.ownerIncarnation !== receipt.ownerIncarnation
          )
            throw new Error("Previous batch slot is not verified");
        }
        // Check the Session barrier in the same transaction as the claim. An
        // earlier async preflight cannot exclude another process's intervening send.
        if (
          Object.values(state.records).some(
            (other) =>
              other.id !== id &&
              !!other.attemptId &&
              other.state !== "verified" &&
              (this.matchesOwner(other, receipt.owner, receipt.ownerIncarnation)
                ? !this.resolvedForOwner(other, receipt.ownerIncarnation)
                : this.unresolved(other) && this.conflicts(key, receipt, other)),
          )
        ) {
          receipt.state = "blocked";
          receipt.error = "stale_reference";
          receipt.updatedAt = Date.now();
          return { value: state, result: { receipt, claimed: false } };
        }
        receipt.state = "running";
        receipt.attemptId = randomUUID();
        receipt.updatedAt = Date.now();
        return { value: state, result: { receipt, claimed: true } };
      },
    );
  }

  settle(
    id: string,
    attemptId: string | undefined,
    next: "blocked" | "unknown" | "succeeded" | "verified",
    options: {
      reference?: OperationReference;
      error?: OperationError;
    } = {},
  ): OperationReceipt {
    return this.transact((state, _key, archives) => {
      const receipt = archives.lookup(digest.parse(id));
      if (!receipt || receipt.attemptId !== attemptId) throw new Error("Operation attempt changed");
      if (!state.records[id]) {
        if (receipt.state === "verified" && (next === "verified" || next === "succeeded"))
          return { result: receipt };
        throw new Error("Archived operation is immutable");
      }
      if (receipt.operatorResolution) return { result: receipt };
      if (this.sealedIds.has(id) && receipt.state !== "verified") {
        receipt.state = "unknown";
        receipt.updatedAt = Date.now();
        return { value: state, result: receipt };
      }
      // A published uncertain terminal state is sealed against late IO callbacks.
      if (receipt.state === "unknown") return { result: receipt };
      if (receipt.state === "verified" && (next === "verified" || next === "succeeded"))
        return { result: receipt }; // Concurrent independent read cannot downgrade proof.
      const allowed =
        next === "blocked"
          ? receipt.state === "planned"
          : next === "unknown"
            ? receipt.state === "running"
            : next === "succeeded"
              ? receipt.state === "running" || receipt.state === "succeeded"
              : receipt.state === "succeeded";
      if (!allowed) throw new Error("Invalid operation transition");
      if (options.reference) receipt.reference = reference.parse(options.reference);
      if ((next === "succeeded" || next === "verified") && !receipt.reference)
        throw new Error("Operation verification requires an immutable reference");
      receipt.state = next;
      receipt.updatedAt = Date.now();
      if (options.error) receipt.error = z.enum(operationErrors).parse(options.error);
      else delete receipt.error;
      if (next === "verified") receipt.verifiedAt = receipt.updatedAt;
      return { value: state, result: receipt };
    });
  }

  hasUnverifiedWrites(sessionId: string): boolean {
    if (this.absent()) return false;
    return this.transact((state, key) => {
      const owner = this.hash(key, "owner", sessionId);
      const incarnation = this.incarnation(key, sessionId);
      return {
        result: Object.values(state.records).some(
          (entry) =>
            this.matchesOwner(entry, owner, incarnation) &&
            !!entry.attemptId &&
            entry.state !== "verified" &&
            !this.resolvedForOwner(entry, incarnation),
        ),
      };
    });
  }

  /**
   * Receipts still awaiting verification, from the fields the key does not protect. Undefined
   * when the records themselves cannot be read.
   */
  unresolvedReceipts(): OperationReceipt[] | undefined {
    try {
      if (this.absent()) return [];
      const { size } = operationFile(this.file, OPERATION_ACTIVE_MAX_BYTES);
      const state = ledgerStateSchema.parse(JSON.parse(readOperationFile(this.file, size)));
      return Object.values(state.records).filter((receipt) => this.unresolved(receipt));
    } catch {
      return undefined;
    }
  }

  /**
   * Whether this Session may still owe a verification, for a caller that cannot open the ledger.
   * Only what the Session's own transcript rules out counts as nothing owed.
   */
  mayOweVerification(sessionId: string): boolean {
    const unresolved = this.unresolvedReceipts();
    if (unresolved?.length === 0) return false;
    return transcriptMayOweVerification(
      join(this.scope, sessionId, "transcript.jsonl"),
      unresolved,
    );
  }

  sealPending(id: string): OperationReceipt {
    this.sealedIds.add(id);
    return this.transact((state, _key, archives) => {
      const receipt = archives.lookup(digest.parse(id));
      if (!receipt) throw new Error("Operation does not exist");
      if (receipt.state !== "running" && receipt.state !== "succeeded") return { result: receipt };
      receipt.state = "unknown";
      receipt.updatedAt = Date.now();
      return { value: state, result: receipt };
    });
  }

  /** Freeze all outstanding sends/reads before publishing any terminal Run result. */
  sealForFinalization(sessionId: string): boolean {
    // Fence this controller before any disk work. Even a failed checkpoint must
    // stop its in-flight callback upgrading a terminal result after IO recovers.
    this.finalizedSessions.add(sessionId);
    for (const [id, owner] of this.knownOwners) if (owner === sessionId) this.sealedIds.add(id);
    if (this.absent()) return false;
    return this.transact((state, key) => {
      const owner = this.hash(key, "owner", sessionId);
      const incarnation = this.incarnation(key, sessionId);
      let changed = false;
      let unverified = false;
      for (const receipt of Object.values(state.records)) {
        if (
          !this.matchesOwner(receipt, owner, incarnation) ||
          receipt.state === "verified" ||
          this.resolvedForOwner(receipt, incarnation)
        )
          continue;
        if (receipt.state === "planned") {
          receipt.state = "blocked";
          receipt.error = "cancelled";
          receipt.updatedAt = Date.now();
          changed = true;
          continue;
        }
        if (!receipt.attemptId) continue;
        unverified = true;
        if (receipt.state === "running" || receipt.state === "succeeded") {
          receipt.state = "unknown";
          receipt.updatedAt = Date.now();
          changed = true;
        }
      }
      return { ...(changed ? { value: state } : {}), result: unverified };
    });
  }
}
