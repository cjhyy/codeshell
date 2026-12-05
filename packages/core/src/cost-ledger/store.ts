import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  opendirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Dir,
} from "node:fs";
import { join, resolve } from "node:path";
import type { StorageDatabase } from "../storage/driver.js";
import type { TokenUsage } from "../types.js";
import type { UsageOwner } from "./context.js";
import { PinnedFileCache } from "./pinned-file-cache.js";
import { estimateReceipt } from "./pricing.js";
import {
  allReceiptDirectories,
  ensureReceiptDirectory,
  legacyReceiptDirectory,
  RECEIPT_FILE,
  receiptDirectory,
  sessionReceiptDirectories,
} from "./receipt-files.js";
import { summarizeReceipts } from "./summary.js";
import type {
  ExternalBilledUsage,
  PromptCacheUsageDiagnostic,
  UsageIdentity,
  UsageQuery,
  UsageReceipt,
  UsageSummary,
} from "./types.js";

const MAX_RECEIPTS = 10_000;
const MAX_QUERY_SESSIONS = 10_000;
export const MAX_RECEIPT_BYTES = 16_384;
// A receipt changed this recently may still be rewritten within the same
// timestamp tick, so its file identity cannot yet prove a parsed copy current.
const RECEIPT_CACHE_SETTLE_MS = 2_000;
// Share only parsed disk receipts, never runtime records or accounting owners.
// Fresh history readers can reuse unchanged files without inheriting another
// run's totals or a deleted/recreated Session's ownership.
const receiptCaches = new Map<string, PinnedFileCache<UsageReceipt>>();
const MAX_RECEIPT_CACHES = 4;
const PURPOSES = new Set([
  "main",
  "aux_summary",
  "tool_summary",
  "focus_summary",
  "goal_judge",
  "title",
  "context_package",
  "manual_compact",
  "subagent",
  "external",
]);
const MIN_BUCKET_MS = 5 * 60_000;
const MAX_BUCKET_MS = 366 * 86_400_000;
const MAX_BUCKET_OFFSET_MS = 7 * 86_400_000;

/** Integer bounds keep every bucket edge an exact epoch millisecond. */
function validBucket(query: UsageQuery): boolean {
  const { bucketMs, bucketOffsetMs } = query;
  if (bucketMs === undefined) return bucketOffsetMs === undefined;
  return (
    Number.isSafeInteger(bucketMs) &&
    bucketMs >= MIN_BUCKET_MS &&
    bucketMs <= MAX_BUCKET_MS &&
    (bucketOffsetMs === undefined ||
      (Number.isSafeInteger(bucketOffsetMs) && Math.abs(bucketOffsetMs) <= MAX_BUCKET_OFFSET_MS))
  );
}

function textId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    !/[\x00-\x1f]/.test(value)
  );
}
/** A stable, irreversible pin; persisted references never expose the Session storage path. */
function sessionScopeId(scope: string): string {
  if (typeof scope !== "string" || !scope || scope.length > 16_384 || scope.includes("\0"))
    throw new Error("Invalid usage Session scope");
  return createHash("sha256").update(scope).digest("hex");
}
function normalizeUsage(value: unknown): TokenUsage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const usage = value as TokenUsage;
  if (
    ![usage.promptTokens, usage.completionTokens, usage.totalTokens].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    )
  )
    return null;
  if (
    [usage.cacheReadTokens, usage.cacheCreationTokens].some(
      (n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0),
    )
  )
    return null;
  return {
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    ...(usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens }),
    ...(usage.cacheCreationTokens === undefined
      ? {}
      : { cacheCreationTokens: usage.cacheCreationTokens }),
  };
}
/** Namespaces share Session folders: readers validate the shape and skip foreign namespaces. */
export function validReceipt(value: unknown): value is UsageReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as UsageReceipt;
  return (
    r.version === 1 &&
    textId(r.namespace) &&
    /^[a-f0-9]{64}$/.test(r.requestId) &&
    textId(r.runtimeId) &&
    textId(r.sessionId) &&
    /^[a-f0-9-]{36}$/.test(r.accountingSessionId) &&
    textId(r.provider) &&
    textId(r.model) &&
    (r.providerKind === undefined || textId(r.providerKind)) &&
    (r.runId === undefined || textId(r.runId)) &&
    textId(r.source) &&
    PURPOSES.has(r.purpose) &&
    Array.isArray(r.ancestors) &&
    r.ancestors.length <= 64 &&
    r.ancestors.every(textId) &&
    Array.isArray(r.ancestorAccountingIds) &&
    r.ancestorAccountingIds.length <= 64 &&
    r.ancestorAccountingIds.every((id) => typeof id === "string" && /^[a-f0-9-]{36}$/.test(id)) &&
    Number.isFinite(r.startedAt) &&
    r.startedAt >= 0 &&
    (r.settledAt === undefined || (Number.isFinite(r.settledAt) && r.settledAt >= r.startedAt)) &&
    ["pending", "completed", "failed"].includes(r.outcome) &&
    (r.transmission === undefined || r.transmission === "not-sent") &&
    (r.usage === null || normalizeUsage(r.usage) !== null) &&
    (r.estimatedCostUsd === null ||
      (typeof r.estimatedCostUsd === "number" &&
        Number.isFinite(r.estimatedCostUsd) &&
        r.estimatedCostUsd >= 0)) &&
    (r.estimatedCostUsd === null || r.usage !== null) &&
    (r.transmission !== "not-sent" ||
      (r.outcome === "failed" &&
        r.estimatedCostUsd === 0 &&
        r.usage?.totalTokens === 0 &&
        r.usage.promptTokens === 0 &&
        r.usage.completionTokens === 0))
  );
}

function receiptCache(
  sessionsRoot: string | undefined,
  now?: () => number,
): PinnedFileCache<UsageReceipt> {
  // Custom clocks belong to their caller; do not share timestamp assumptions.
  const cacheKey = sessionsRoot && !now ? resolve(sessionsRoot) : undefined;
  const cached = cacheKey ? receiptCaches.get(cacheKey) : undefined;
  if (cached) {
    receiptCaches.delete(cacheKey!);
    receiptCaches.set(cacheKey!, cached);
    return cached;
  }
  const cache = new PinnedFileCache<UsageReceipt>({
    maxBytes: MAX_RECEIPT_BYTES,
    maxEntries: MAX_RECEIPTS,
    maxCachedBytes: 8 * 1024 * 1024,
    settleMs: RECEIPT_CACHE_SETTLE_MS,
    now: now ?? (() => Date.now()),
    parse: (raw, id) => {
      const receipt: unknown = JSON.parse(raw);
      return validReceipt(receipt) && receipt.requestId === id ? receipt : undefined;
    },
  });
  if (cacheKey) {
    receiptCaches.set(cacheKey, cache);
    while (receiptCaches.size > MAX_RECEIPT_CACHES)
      receiptCaches.delete(receiptCaches.keys().next().value!);
  }
  return cache;
}

function parseIndexed(json: string | null): UsageReceipt | undefined {
  if (json === null) return undefined;
  try {
    const receipt: unknown = JSON.parse(json);
    return validReceipt(receipt) ? receipt : undefined;
  } catch {
    return undefined;
  }
}

/** A state-database projection of the receipt files (see usage-index). */
export interface UsageReceiptIndex {
  db: Pick<StorageDatabase, "all">;
  /** False while some receipt folder has not been indexed yet. */
  complete: boolean;
}

/**
 * Per-request atomic files avoid a shared read/add/write total and asynchronous
 * locks. Each Session keeps its receipts in its own folder (see receipt-files).
 */
export class UsageLedger {
  readonly namespace: string;
  readonly runtimeId: string;
  /** The Sessions root; without one, receipts live in memory only. */
  private readonly root?: string;
  /** When set, persisted receipts are read from the index instead of their files. */
  private readonly index?: UsageReceiptIndex;
  private readonly now: () => number;
  private readonly records = new Map<string, UsageReceipt>();
  /**
   * Parsed receipts other ledgers (processes, restarts) persisted, keyed by
   * request id and pinned to the file's identity. Session summaries run at
   * every model step; re-reading thousands of unchanged files each time
   * dominated the gap between steps on long-lived installs.
   */
  private readonly diskReceipts: PinnedFileCache<UsageReceipt>;
  private readonly sessionAccountingIds = new Map<string, string>();
  private persistenceErrors = 0;
  private invalidReceipts = 0;
  private readonly historicalGaps = new Set<string>();

  noteHistoricalGap(sessionId: string, sessionScope = "default"): void {
    this.historicalGaps.add(JSON.stringify([sessionScope, sessionId]));
  }

  noteAccountingFailure(): void {
    this.persistenceErrors++;
  }

  constructor(
    options: {
      sessionsRoot?: string;
      index?: UsageReceiptIndex;
      namespace?: string;
      runtimeId?: string;
      now?: () => number;
    } = {},
  ) {
    this.namespace = options.namespace ?? "default";
    this.runtimeId = options.runtimeId ?? randomUUID();
    if (!textId(this.namespace) || !textId(this.runtimeId))
      throw new Error("Invalid usage namespace");
    this.root = options.sessionsRoot;
    this.index = options.index;
    this.now = options.now ?? Date.now;
    this.diskReceipts = receiptCache(this.root, options.now);
  }

  owner(
    sessionId: string,
    runId?: string,
    ancestors: readonly string[] = [],
    purpose: UsageOwner["purpose"] = "main",
    sessionScope = "default",
  ): UsageOwner {
    if (
      !textId(sessionId) ||
      (runId !== undefined && !textId(runId)) ||
      ancestors.length > 64 ||
      !ancestors.every(textId)
    )
      throw new Error("Invalid usage owner");
    const key = JSON.stringify([sessionScope, sessionId]);
    const accountingSessionId = this.sessionAccountingIds.get(key) ?? randomUUID();
    this.sessionAccountingIds.set(key, accountingSessionId);
    return Object.freeze({
      ledger: this,
      sessionId,
      accountingSessionId,
      runId,
      ancestors: Object.freeze([...new Set(ancestors)].filter((id) => id !== sessionId)),
      ancestorAccountingIds: Object.freeze(
        ancestors.flatMap(
          (id) => this.sessionAccountingIds.get(JSON.stringify([sessionScope, id])) ?? [],
        ),
      ),
      purpose,
    });
  }

  begin(
    owner: UsageOwner,
    identity: UsageIdentity,
    external?: { source: string; requestId: string; usage?: TokenUsage },
    physicalRequestId?: string,
  ): UsageReceipt {
    if (
      owner.ledger !== this ||
      ![identity.provider, identity.model].every(textId) ||
      (identity.providerKind !== undefined && !textId(identity.providerKind)) ||
      (physicalRequestId !== undefined && !/^[a-f0-9]{64}$/.test(physicalRequestId)) ||
      (external !== undefined && physicalRequestId !== undefined)
    )
      throw new Error("Invalid usage identity");
    const requestId =
      physicalRequestId ??
      createHash("sha256")
        .update(
          JSON.stringify([
            this.namespace,
            external?.source ?? "provider",
            external?.requestId ?? randomUUID(),
          ]),
        )
        .digest("hex");
    const receipt: UsageReceipt = {
      version: 1,
      requestId,
      namespace: this.namespace,
      runtimeId: this.runtimeId,
      sessionId: owner.sessionId,
      accountingSessionId: owner.accountingSessionId,
      ...(owner.runId ? { runId: owner.runId } : {}),
      ancestors: [...owner.ancestors],
      ancestorAccountingIds: [...owner.ancestorAccountingIds],
      purpose: external ? "external" : owner.purpose,
      provider: identity.provider,
      model: identity.model,
      ...(identity.providerKind ? { providerKind: identity.providerKind } : {}),
      source: external?.source ?? "provider",
      startedAt: this.now(),
      outcome: "pending",
      usage: null,
      estimatedCostUsd: null,
      pricing: null,
    };
    if (external) {
      receipt.usage = normalizeUsage(external.usage);
      if (receipt.usage) Object.assign(receipt, estimateReceipt(receipt, receipt.usage));
      receipt.outcome = "completed";
      receipt.settledAt = this.now();
    }
    if (external && this.persist(receipt, true) === "exists")
      throw new Error("External usage identity conflict");
    this.records.set(requestId, receipt);
    if (!external) this.persist(receipt);
    return receipt;
  }

  settle(receipt: UsageReceipt, value: TokenUsage | null): void {
    if (receipt.transmission === "not-sent") return;
    const usage = normalizeUsage(value);
    if (usage) {
      receipt.usage = usage;
      Object.assign(receipt, estimateReceipt(receipt, usage));
    }
    receipt.settledAt = this.now();
    this.persist(receipt);
  }

  finish(receipt: UsageReceipt, outcome: "completed" | "failed"): void {
    receipt.outcome = outcome;
    receipt.settledAt = this.now();
    this.persist(receipt);
  }

  recordPromptCache(receipt: UsageReceipt, promptCache: PromptCacheUsageDiagnostic): void {
    if (receipt.outcome !== "completed" || receipt.transmission === "not-sent") return;
    receipt.promptCache = promptCache;
    this.persist(receipt);
  }

  markNotSent(receipt: UsageReceipt): void {
    receipt.transmission = "not-sent";
    receipt.outcome = "failed";
    receipt.usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    receipt.estimatedCostUsd = 0;
    receipt.settledAt = this.now();
    this.persist(receipt);
  }

  recordExternal(owner: UsageOwner, input: ExternalBilledUsage): UsageReceipt {
    return this.recordExternalWithStatus(owner, input).receipt;
  }

  recordExternalWithStatus(
    owner: UsageOwner,
    input: ExternalBilledUsage,
  ): { receipt: UsageReceipt; recorded: boolean } {
    if (
      ![input.source, input.requestId, input.provider, input.model].every(textId) ||
      owner.ledger !== this ||
      input.source === "provider" ||
      (input.providerKind !== undefined && !textId(input.providerKind)) ||
      (input.usage !== undefined && !normalizeUsage(input.usage))
    )
      throw new Error("Invalid external usage receipt");
    const id = createHash("sha256")
      .update(JSON.stringify([this.namespace, input.source, input.requestId]))
      .digest("hex");
    const existing = this.records.get(id) ?? this.readOwned(id, owner.sessionId);
    if (existing) {
      if (
        existing.sessionId !== owner.sessionId ||
        existing.accountingSessionId !== owner.accountingSessionId ||
        existing.provider !== input.provider ||
        existing.model !== input.model ||
        existing.providerKind !== input.providerKind ||
        JSON.stringify(existing.usage) !== JSON.stringify(normalizeUsage(input.usage))
      )
        throw new Error("External usage identity conflict");
      return { receipt: structuredClone(existing), recorded: false };
    }
    const receipt = this.begin(owner, input, {
      source: input.source,
      requestId: input.requestId,
      usage: input.usage,
    });
    return { receipt: structuredClone(receipt), recorded: true };
  }

  /** Ownership metadata only: opening a run must not require reading billing history. */
  sessionReference(sessionId: string, sessionScope = "default"): Record<string, unknown> {
    const owner = this.owner(sessionId, undefined, [], "main", sessionScope);
    return {
      version: 1,
      kind: "usage-ledger",
      namespace: this.namespace,
      sessionId,
      accountingSessionId: owner.accountingSessionId,
      sessionScopeId: sessionScopeId(sessionScope),
      historicalCoverageIncomplete:
        this.historicalGaps.has(JSON.stringify([sessionScope, sessionId])) ||
        this.persistenceErrors > 0,
    };
  }

  sessionState(sessionId: string, sessionScope = "default"): Record<string, unknown> {
    return {
      ...this.sessionReference(sessionId, sessionScope),
      summary: this.summary({ scope: "session", sessionId }, sessionScope),
    };
  }

  /** Only a matching persisted Session reference can adopt historical request ownership. */
  adoptSession(sessionId: string, state: unknown, sessionScope = "default"): boolean {
    if (!state || typeof state !== "object") return false;
    const reference = state as Record<string, unknown>;
    if (
      reference.version !== 1 ||
      reference.kind !== "usage-ledger" ||
      reference.namespace !== this.namespace ||
      reference.sessionId !== sessionId ||
      reference.sessionScopeId !== sessionScopeId(sessionScope) ||
      typeof reference.accountingSessionId !== "string" ||
      !/^[a-f0-9-]{36}$/.test(reference.accountingSessionId)
    )
      return false;
    const key = JSON.stringify([sessionScope, sessionId]);
    const current = this.sessionAccountingIds.get(key);
    if (current && current !== reference.accountingSessionId) return false;
    this.sessionAccountingIds.set(key, reference.accountingSessionId);
    if (reference.historicalCoverageIncomplete === true) this.historicalGaps.add(key);
    return true;
  }

  /**
   * `sessionIds` names the persisted Sessions a Session query reads: the
   * Session itself, plus its descendants for `includeChildren` (callers
   * resolve them from Session state). Store queries read every Session.
   */
  summary(
    query: UsageQuery = {},
    sessionScope = "default",
    sessionIds?: readonly string[],
    visitReceipt?: (receipt: Readonly<UsageReceipt>) => void,
  ): UsageSummary {
    if (
      !query ||
      typeof query !== "object" ||
      Array.isArray(query) ||
      (query.scope !== undefined && !["runtime", "session", "store"].includes(query.scope)) ||
      (query.sessionId !== undefined && !textId(query.sessionId)) ||
      (query.includeChildren !== undefined && typeof query.includeChildren !== "boolean") ||
      (query.limit !== undefined && !Number.isSafeInteger(query.limit))
    )
      throw new Error("Invalid usage query");
    sessionScopeId(sessionScope);
    const scope = query.scope ?? "runtime";
    if (scope === "session" && !textId(query.sessionId))
      throw new Error("Usage Session is required");
    const limit = query.limit ?? MAX_RECEIPTS;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_RECEIPTS ||
      (query.since !== undefined && (!Number.isFinite(query.since) || query.since < 0)) ||
      (query.until !== undefined && (!Number.isFinite(query.until) || query.until < 0)) ||
      (query.runId !== undefined && !textId(query.runId)) ||
      (query.cursor !== undefined &&
        (typeof query.cursor !== "string" || !/^[a-f0-9]{64}$/.test(query.cursor))) ||
      (query.since !== undefined && query.until !== undefined && query.since > query.until) ||
      !validBucket(query) ||
      (sessionIds !== undefined &&
        (!Array.isArray(sessionIds) ||
          sessionIds.length > MAX_QUERY_SESSIONS ||
          !sessionIds.every(textId)))
    )
      throw new Error("Invalid usage query");
    const ids = new Set(this.records.keys());
    const files = new Map<string, string>();
    const indexed = new Map<string, string | null>();
    let partial = false;
    if (this.root && scope !== "runtime" && this.index) {
      for (const row of this.indexedReceipts(scope, query, sessionScope)) {
        ids.add(row.request_id);
        indexed.set(row.request_id, row.receipt_json);
      }
      partial = !this.index.complete;
    } else if (this.root && scope !== "runtime") {
      const listing = this.listReceipts(
        scope === "store"
          ? allReceiptDirectories(this.root)
          : sessionReceiptDirectories(this.root, sessionIds ?? [query.sessionId!]),
        files,
      );
      for (const id of files.keys()) ids.add(id);
      partial = listing === "truncated";
      // Forget receipts whose files are gone so the cache stays bounded by the store.
      if (scope === "store" && listing === "complete")
        this.diskReceipts.retain(new Set(files.keys()));
    }
    // Receipts still in the pre-Session layout are not read until they are moved.
    if (
      this.root &&
      scope !== "runtime" &&
      existsSync(legacyReceiptDirectory(this.root, this.namespace))
    )
      partial = true;
    const ordered = [...ids].sort().filter((id) => !query.cursor || id > query.cursor);
    const selected = ordered.slice(0, limit);
    partial ||= selected.length < ordered.length;
    const receipts: UsageReceipt[] = [];
    this.invalidReceipts = 0;
    for (const id of selected) {
      const file = files.get(id);
      const receipt =
        this.records.get(id) ??
        (indexed.has(id)
          ? parseIndexed(indexed.get(id)!)
          : file
            ? this.diskReceipts.read(id, file)
            : undefined);
      if (!receipt) {
        this.invalidReceipts++;
        continue;
      }
      if (receipt.namespace !== this.namespace) continue;
      if (scope === "runtime" && receipt.runtimeId !== this.runtimeId) continue;
      if (
        scope === "session" &&
        receipt.accountingSessionId !==
          this.sessionAccountingIds.get(JSON.stringify([sessionScope, query.sessionId])) &&
        !(
          query.includeChildren &&
          receipt.ancestorAccountingIds.includes(
            this.sessionAccountingIds.get(JSON.stringify([sessionScope, query.sessionId])) ?? "",
          )
        )
      )
        continue;
      if (query.runId !== undefined && receipt.runId !== query.runId) continue;
      if (receipt.startedAt < (query.since ?? 0) || receipt.startedAt > (query.until ?? Infinity))
        continue;
      receipts.push(receipt);
      visitReceipt?.(receipt);
    }
    return summarizeReceipts(
      receipts,
      {
        version: 1,
        scope,
        ...(query.sessionId ? { sessionId: query.sessionId } : {}),
        includesChildren: query.includeChildren === true,
        partial:
          partial ||
          this.persistenceErrors > 0 ||
          this.invalidReceipts > 0 ||
          (scope === "session" &&
            this.historicalGaps.has(JSON.stringify([sessionScope, query.sessionId]))),
        persistenceErrors: this.persistenceErrors,
        invalidReceipts: this.invalidReceipts,
        scannedReceipts: selected.length,
        ...(partial ? { nextCursor: selected.at(-1) } : {}),
      },
      query.bucketMs === undefined
        ? undefined
        : { sizeMs: query.bucketMs, offsetMs: query.bucketOffsetMs ?? 0 },
    );
  }

  /** Index rows a query can match: by time for the store, by accounting id for a Session. */
  private indexedReceipts(
    scope: "session" | "store",
    query: UsageQuery,
    sessionScope: string,
  ): Array<{ request_id: string; receipt_json: string | null }> {
    const db = this.index!.db;
    if (scope === "store")
      return db.all(
        `SELECT request_id, receipt_json FROM usage_requests
         WHERE receipt_json IS NULL OR (started_at >= ? AND started_at <= ?)`,
        [query.since ?? 0, query.until ?? Number.MAX_VALUE],
      );
    const owner = this.sessionAccountingIds.get(JSON.stringify([sessionScope, query.sessionId]));
    if (!owner) return [];
    return query.includeChildren
      ? db.all(
          `SELECT request_id, receipt_json FROM usage_requests WHERE accounting_session_id = ?
           UNION SELECT r.request_id, r.receipt_json FROM usage_requests r
           JOIN usage_ancestors a ON a.request_id = r.request_id WHERE a.ancestor_accounting_id = ?`,
          [owner, owner],
        )
      : db.all(
          "SELECT request_id, receipt_json FROM usage_requests WHERE accounting_session_id = ?",
          [owner],
        );
  }

  /** Lists receipt files of these folders into `files`; absent folders are empty. */
  private listReceipts(
    directories: readonly string[],
    files: Map<string, string>,
  ): "complete" | "truncated" | "failed" {
    let count = 0;
    let outcome: "complete" | "failed" = "complete";
    for (const directory of directories) {
      let handle: Dir;
      try {
        handle = opendirSync(directory);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          this.persistenceErrors++;
          outcome = "failed";
        }
        continue;
      }
      try {
        for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
          if (++count > 50_000) return "truncated";
          if (entry.isFile() && RECEIPT_FILE.test(entry.name)) {
            const id = entry.name.slice(0, -5);
            if (!files.has(id)) files.set(id, join(directory, entry.name));
          }
        }
      } finally {
        handle.closeSync();
      }
    }
    return outcome;
  }

  /** A persisted receipt of this Session, wherever its Session keeps receipts. */
  private readOwned(id: string, sessionId: string): UsageReceipt | undefined {
    if (!this.root) return undefined;
    for (const directory of sessionReceiptDirectories(this.root, [sessionId])) {
      const receipt = this.diskReceipts.read(id, join(directory, `${id}.json`));
      if (receipt) return receipt;
    }
    return undefined;
  }

  private persist(receipt: UsageReceipt, exclusive = false): "written" | "exists" | "failed" {
    if (!this.root) return "written";
    const location = receiptDirectory(this.root, receipt.sessionId);
    const temporary = join(location.directory, `.${receipt.requestId}.${randomUUID()}.tmp`);
    try {
      ensureReceiptDirectory(location);
      const raw = JSON.stringify(receipt);
      if (Buffer.byteLength(raw) > MAX_RECEIPT_BYTES)
        throw new Error("Usage receipt exceeds limit");
      writeFileSync(temporary, raw, { mode: 0o600, flag: "wx" });
      const target = join(location.directory, `${receipt.requestId}.json`);
      if (exclusive) {
        linkSync(temporary, target);
        unlinkSync(temporary);
      } else renameSync(temporary, target);
      return "written";
    } catch (error) {
      if (exclusive && (error as NodeJS.ErrnoException).code === "EEXIST") {
        try {
          unlinkSync(temporary);
        } catch {
          /* Already removed. */
        }
        return "exists";
      }
      this.persistenceErrors++;
      try {
        unlinkSync(temporary);
      } catch {
        /* May not have been created. */
      }
      return "failed";
    }
  }
}
