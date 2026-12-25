import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { EncryptionCipher } from "../credentials/cipher.js";
import {
  OperationLedger,
  canonicalOperationValue,
  type OperationPlan,
  type OperationError,
  type OperationReference,
  type OperationConflictScopeResolver,
} from "./ledger.js";
import { digest, linkWriteActions } from "./schema.js";
import { readOperationSessionOwner } from "./session-owner.js";
import type { OperationLedgerRequest } from "./host-transport.js";

/**
 * The on-disk identity of an ephemeral Session: none for a process-local run,
 * its `startedAt` for a persisted Quick Chat whose state.json says
 * `ephemeral: true`. Anything else is durable and throws.
 */
function ephemeralIncarnation(root: string, sessionId: string): number | undefined {
  const durable = () => new Error("Operation Session is durable");
  const dir = join(root, sessionId);
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isDirectory() || info.isSymbolicLink()) throw durable();
  const file = join(dir, "state.json");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.size > 1024 * 1024) throw durable();
  let state: { sessionId?: unknown; ephemeral?: unknown; startedAt?: unknown };
  try {
    state = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw durable();
  }
  if (
    state?.sessionId !== sessionId ||
    state.ephemeral !== true ||
    typeof state.startedAt !== "number" ||
    !Number.isFinite(state.startedAt)
  )
    throw durable();
  return state.startedAt;
}

/** One trusted executor Run. Only receipts issued to this instance may be mutated. */
export class ScopedRunLedger {
  private readonly ids = new Set<string>();
  private readonly ledger: OperationLedger;
  private commit?: () => void;
  private ended = false;
  constructor(
    root: string,
    private readonly sessionId: string,
    readonly runId: string,
    cipher: EncryptionCipher,
    initialKey: string | undefined,
    resolver: OperationConflictScopeResolver,
    private readonly ephemeral = false,
    private readonly parentSessionId?: string,
  ) {
    // A persisted Quick Chat keeps the in-memory ledger. Bind it to the
    // incarnation seen first so a replaced or durable Session is refused.
    const incarnation = ephemeral ? ephemeralIncarnation(root, sessionId) : undefined;
    const read = () => {
      const owner = readOperationSessionOwner(root, sessionId);
      if (
        owner.state.runId !== runId ||
        (owner.state.status !== "active" && !this.ended) ||
        (parentSessionId !== undefined && owner.state.parentSessionId !== parentSessionId)
      )
        throw new Error("Operation Run changed");
      return owner;
    };
    this.ledger = new OperationLedger(
      root,
      cipher,
      ephemeral ? undefined : { sessionId, read },
      initialKey,
      () => {
        if (!this.commit) throw new Error("Operation Run ended");
        if (ephemeral) {
          // The trusted executor owns ephemeral sessions. It cannot substitute an ephemeral
          // ledger grant for any durable identity, including a replaced directory or broken link.
          if (ephemeralIncarnation(root, sessionId) !== incarnation)
            throw new Error("Operation Session is durable");
        } else read();
        this.commit();
      },
    );
    this.ledger.setConflictScopeResolver("github", resolver);
  }
  /**
   * Seal for an executor that settles its Run without waiting for the Host. Its terminal may
   * already be on disk; a Run that has replaced it seals these receipts itself instead.
   */
  end() {
    this.ended = true;
    this.commit = () => {};
    try {
      this.ledger.sealForFinalization(this.sessionId);
    } finally {
      this.commit = undefined;
    }
  }
  run(request: OperationLedgerRequest, commit: () => void) {
    const { method, args } = request;
    if (
      request.runId !== this.runId ||
      request.sessionId !== this.sessionId ||
      request.parentSessionId !== this.parentSessionId ||
      !!request.ephemeral !== this.ephemeral
    )
      throw new Error("Operation Run changed");
    canonicalOperationValue(args, 512 * 1024);
    const plan = (input: unknown): OperationPlan => {
      const p = input as OperationPlan;
      if (
        !p ||
        p.sessionId !== this.sessionId ||
        !(p.channel === "local-link" || (p.channel === "remote-link" && p.service === "github")) ||
        !linkWriteActions.has(`${p.service}.${p.action}`)
      )
        throw new Error("Invalid Link operation");
      return p;
    };
    const issued = (input: unknown) => {
      const id = digest.parse(input);
      if (!this.ids.has(id)) throw new Error("Operation receipt unavailable");
      return id;
    };
    this.commit = commit;
    try {
      switch (method) {
        case "prepare": {
          if (args.length !== 1 || this.ids.size >= 10000) break;
          const receipt = this.ledger.prepare(plan(args[0]));
          this.ids.add(receipt.id);
          return receipt;
        }
        case "claim":
          if (args.length < 1 || args.length > 2) break;
          return this.ledger.claim(
            issued(args[0]),
            args[1] == null ? undefined : digest.parse(args[1]),
          );
        case "settle": {
          const [id, attempt, status, opts] = args;
          if (
            args.length !== 4 ||
            !(attempt == null || typeof attempt === "string") ||
            !(
              status === "blocked" ||
              status === "succeeded" ||
              status === "verified" ||
              status === "unknown"
            ) ||
            !opts ||
            typeof opts !== "object" ||
            Array.isArray(opts) ||
            Object.keys(opts).some((k) => k !== "reference" && k !== "error")
          )
            break;
          return this.ledger.settle(
            issued(id),
            attempt ?? undefined,
            status,
            opts as { reference?: OperationReference; error?: OperationError },
          );
        }
        case "sealPending":
          if (args.length === 1) return this.ledger.sealPending(issued(args[0]));
          break;
        case "captureRecovery":
          if (args.length !== 4 || (args[2] !== "prepared" && args[2] !== "identity")) break;
          this.ledger.captureRecovery(plan(args[0]), issued(args[1]), args[2], args[3]);
          return true;
        case "hasUnverifiedWrites":
        case "sealForFinalization":
          if (args.length === 1 && args[0] === this.sessionId)
            return this.ledger[method](this.sessionId);
          break;
      }
      throw new Error("Invalid operation arguments");
    } finally {
      this.commit = undefined;
    }
  }
}
