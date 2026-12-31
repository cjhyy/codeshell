import {
  prepareReply,
  validProgress,
  sendRemaining,
  sameRoute,
  type ReplyProgress,
  type ReplySend,
  type ReplyRecovery,
} from "./reply-progress.js";
import { randomUUID } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  DEFAULT_MAX_CHAT_ATTACHMENTS,
  loadChatAttachment,
  missingChatAttachment,
} from "./attachments.js";
import {
  AttachmentTooLargeError,
  type ChannelMessage,
  type ChatAttachment,
  type MissingChatAttachment,
} from "./channel.js";
import { publishOwnerFile, readHandleTextWithin } from "./owner-file.js";

export interface DeliveryQueueConfig {
  path?: string;
  maxPending: number;
  maxConcurrent: number;
  maxPerTarget: number;
  retryBaseMs: number;
  retryMaxMs: number;
  completedTtlMs: number;
  /**
   * Failed attempts during which a retrying record keeps later same-target
   * messages waiting. Past this, it keeps retrying without holding its target,
   * so one message that always fails cannot block a conversation forever.
   * Defaults to {@link DEFAULT_RETRY_HOLD_ATTEMPTS}.
   */
  retryHoldAttempts?: number;
  /** Total delivery attempts before the record moves to the dead-letter archive. */
  maxAttempts?: number;
  /**
   * Directory for spooled attachment bytes. Defaults to `<path>.attachments`.
   *
   * Without a spool, a message carrying attachments could not be persisted (its
   * `load()` is a function), so it stayed in memory only — while the adapter had
   * ALREADY been told the message was accepted. Telegram advances its long-poll
   * offset and Slack acks on handler return, so a restart between enqueue and
   * delivery lost the message permanently: upstream will not resend, and the
   * durable inbox has no record.
   */
  attachmentSpoolDir?: string;
  /** Largest single attachment to spool. Bigger ones are reported as missing. */
  maxSpooledAttachmentBytes?: number;
}

/** Attachment metadata persisted in place of the un-serializable `load()`. */
interface SpooledAttachment {
  id: string;
  kind: string;
  name?: string;
  mimeType?: string;
  size: number;
  /** File under the spool dir holding the materialized bytes. */
  file: string;
}

interface DeliveryRecord {
  id: string;
  dedupeKey?: string;
  adapterId: string;
  message: ChannelMessage;
  attempts: number;
  nextAttemptAt: number;
  persistent: boolean;
  /** Spooled attachment metadata, present when bytes were written to disk. */
  spooled?: SpooledAttachment[];
  reply?: ReplyProgress;
  replyFiles?: SpooledAttachment[];
}

type StoredDelivery = Omit<DeliveryRecord, "persistent">;

interface DeadLetter extends StoredDelivery {
  reason: "unroutable" | "attempts-exhausted";
  failedAt: number;
}

interface DeliveryStateFile {
  version: 1;
  pending: StoredDelivery[];
  deadLetters?: DeadLetter[];
  completed: Record<string, number>;
}

interface DeliveryPreparation {
  dedupeKey?: string;
  accepted: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}

/** With default backoff (1s doubling to 30s) this holds a target for about two minutes. */
export const DEFAULT_RETRY_HOLD_ATTEMPTS = 8;
const MAX_DELIVERY_STATE_BYTES = 64 * 1024 * 1024;
const MAX_DEAD_LETTERS = 256;
const MAX_ARCHIVE_METADATA_BYTES = 8 * 1024 * 1024;
const MAX_ARCHIVE_SPOOL_BYTES = 512 * 1024 * 1024;
const MAX_COMPLETED_KEYS = 100_000;
/** Most attachments fetched for one message, and most one saved by an earlier version may hold. */
const MAX_SPOOLED_ATTACHMENTS = 32;
const ATTACHMENT_LOAD_TIMEOUT_MS = 30_000;
const ATTACHMENT_LOAD_ATTEMPTS = 2;
const MAX_SPOOL_SCAN_ENTRIES = 100_000;
const SPOOL_FILE_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.\d{1,3}$/iu;

export interface DeliveryQueueStatus {
  pending: number;
  inFlight: number;
  delayed: number;
  deadLetters: number;
}

export class DeliveryBackpressureError extends Error {
  constructor(limit: number) {
    super(`Chat Gateway inbox 已满（上限 ${limit}）`);
    this.name = "DeliveryBackpressureError";
  }
}

/** Flow control does not consume a delivery attempt. */
export class DeferredDelivery extends Error {
  constructor(readonly until: number) {
    super("Sender window is full");
  }
}

/**
 * Thrown by the deliver callback when a record can never be routed (e.g. a
 * persisted message references an adapter that no longer exists after a config
 * change). The queue archives such records on the first failed attempt.
 */
export class UnroutableDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnroutableDeliveryError";
  }
}

/**
 * Durable, bounded inbox. Every delivery is acknowledged only after this queue
 * has atomically recorded it; processing happens out of band with per-target
 * ordering and retry. Attachment bytes are spooled first; one that cannot be
 * fetched is recorded as missing instead of costing the message its durability.
 */
export class DeliveryQueue {
  private readonly pending: DeliveryRecord[] = [];
  /** Enqueues that reserved capacity while attachments are materialized outside the mutation lock. */
  private readonly preparing = new Map<string, DeliveryPreparation>();
  /** Same-target inputs enter the queue in arrival order, even when media loads slowly. */
  private readonly preparationByTarget = new Map<string, Promise<void>>();
  private readonly resending = new Set<string>();
  private readonly deadLetters: DeadLetter[] = [];
  /** Saved rows this build cannot read. Not delivered, but they and their attachments stay. */
  private readonly unread: Pick<Required<DeliveryStateFile>, "pending" | "deadLetters"> = {
    pending: [],
    deadLetters: [],
  };
  private readonly completed = new Map<string, number>();
  private readonly inFlight = new Set<string>();
  private readonly targetInFlight = new Map<string, number>();
  private mutation = Promise.resolve();
  private retryTimer?: ReturnType<typeof setTimeout>;
  private persistRetryTimer?: ReturnType<typeof setTimeout>;
  /** Terminal records whose spool may be deleted after a successful state retry. */
  private readonly persistRetryCleanups = new Map<
    string,
    { entry: Pick<DeliveryRecord, "spooled" | "replyFiles">; message: ChannelMessage }
  >();
  private stopped = true;

  constructor(
    private readonly config: DeliveryQueueConfig,
    private readonly deliver: (
      adapterId: string,
      message: ChannelMessage,
      attempts: number,
      recovery?: ReplyRecovery,
    ) => Promise<void>,
    private readonly onError: (error: unknown, message: ChannelMessage) => void,
    private readonly onReplyWaiting?: (error: unknown, message: ChannelMessage) => void,
    private readonly finishInteraction?: (adapterId: string, interactionId: string) => void,
  ) {
    if (
      config.maxAttempts !== undefined &&
      (!Number.isSafeInteger(config.maxAttempts) || config.maxAttempts < 1)
    ) {
      throw new Error("Chat Gateway maxAttempts must be a positive integer");
    }
  }

  async start(): Promise<void> {
    this.stopped = false;
    if (this.config.path) {
      await this.load();
      // Reclaim spool files no surviving record points at.
      await this.sweepOrphanedSpool();
    }
    this.pump();
  }

  /**
   * Stop accepting and scheduling work. Resolves once no state write is in
   * progress; afterwards this instance never writes the inbox again, so the
   * caller may release its single-instance lease to a new owner. Deliveries
   * still running keep their durable record and are replayed by that owner.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    // A duplicate must not be acknowledged while the original is still loading
    // attachments. Wake those waiters without waiting on unbounded media I/O.
    for (const preparation of this.preparing.values()) {
      preparation.reject(new Error("Chat Gateway inbox is stopped"));
    }
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    if (this.persistRetryTimer) clearTimeout(this.persistRetryTimer);
    this.persistRetryTimer = undefined;
    let tail: Promise<void>;
    do {
      tail = this.mutation;
      await tail;
    } while (tail !== this.mutation);
  }

  status(): DeliveryQueueStatus {
    const now = Date.now();
    return {
      pending: this.pending.length,
      deadLetters: this.deadLetters.length,
      inFlight: this.inFlight.size,
      delayed: this.pending.filter((entry) => entry.nextAttemptAt > now).length,
    };
  }

  async enqueue(
    adapterId: string,
    message: ChannelMessage,
    legacyAdapterId?: string,
  ): Promise<"queued" | "duplicate"> {
    if (this.stopped) throw new Error("Chat Gateway inbox is stopped");
    const dedupeKey = deliveryDedupeKey(adapterId, message);
    const legacyDedupeKey = legacyDeliveryDedupeKey(message);
    // Old completions cannot distinguish topics. Honour their original TTL,
    // including a sole adapter's former ordinal when it gains an account id.
    const compatibleKeys = new Set(
      [
        dedupeKey,
        legacyDedupeKey,
        legacyDedupeKey && `${adapterId}\0${legacyDedupeKey}`,
        legacyAdapterId && legacyDedupeKey && `${legacyAdapterId}\0${legacyDedupeKey}`,
        legacyAdapterId && deliveryDedupeKey(legacyAdapterId, message),
      ].filter((key): key is string => key !== undefined),
    );
    const matchesDedupeKey = (entry: { dedupeKey?: string }) =>
      entry.dedupeKey !== undefined && compatibleKeys.has(entry.dedupeKey);
    const id = randomUUID();
    const target = targetKey(message);
    let previousPreparation: Promise<void> | undefined;
    let preparation: Promise<void> | undefined;
    let releasePreparation: (() => void) | undefined;
    let acceptance: DeliveryPreparation | undefined;
    let duplicateAcceptance: Promise<void> | undefined;
    const reserved = await this.withMutation(async () => {
      if (this.stopped) throw new Error("Chat Gateway inbox is stopped");
      this.pruneCompleted();
      if (
        dedupeKey &&
        ([...compatibleKeys].some((key) => this.completed.has(key)) ||
          this.pending.some(matchesDedupeKey) ||
          this.deadLetters.some(matchesDedupeKey))
      ) {
        return false;
      }
      if (dedupeKey) {
        const duplicate = [...this.preparing.values()].find(
          (candidate) => candidate.dedupeKey === dedupeKey,
        );
        if (duplicate) {
          duplicateAcceptance = duplicate.accepted;
          return false;
        }
      }
      if (this.pending.length + this.preparing.size >= this.config.maxPending) {
        throw new DeliveryBackpressureError(this.config.maxPending);
      }
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      const accepted = new Promise<void>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      // The original enqueue may have no duplicate waiting on this promise.
      void accepted.catch(() => undefined);
      acceptance = { dedupeKey, accepted, resolve, reject };
      this.preparing.set(id, acceptance);
      previousPreparation = this.preparationByTarget.get(target);
      preparation = new Promise<void>((resolve) => {
        releasePreparation = resolve;
      });
      this.preparationByTarget.set(target, preparation);
      return true;
    });
    if (!reserved) {
      // Never hold the mutation lock while waiting for the original to persist.
      await duplicateAcceptance;
      return "duplicate";
    }

    let spooled: SpooledAttachment[] | undefined;
    let accepted = message;
    let record: DeliveryRecord | undefined;
    try {
      // attachment.load() may perform an unbounded network read. The reservation
      // above preserves dedupe/backpressure, while doing the I/O here prevents one
      // slow attachment from blocking every enqueue and terminal state write.
      const spool = await this.spoolAttachments(id, message);
      if (spool) {
        spooled = spool.spooled.length > 0 ? spool.spooled : undefined;
        if (spool.missing.length > 0) accepted = { ...message, missingAttachments: spool.missing };
      }
      await previousPreparation;
      await this.withMutation(async () => {
        try {
          if (this.stopped) throw new Error("Chat Gateway inbox is stopped");
          const persistent = Boolean(this.config.path);
          const safeMessage = persistent
            ? serializableMessage(accepted, this.rehydrateAttachments(spooled))
            : message;
          record = {
            id,
            ...(dedupeKey ? { dedupeKey } : {}),
            adapterId,
            message: safeMessage,
            attempts: 0,
            nextAttemptAt: Date.now(),
            persistent,
            ...(spooled ? { spooled } : {}),
          };
          this.pending.push(record);
          if (persistent) await this.persist();
          acceptance!.resolve();
        } catch (error) {
          if (record) {
            const index = this.pending.findIndex((candidate) => candidate.id === record?.id);
            if (index >= 0) this.pending.splice(index, 1);
          }
          throw error;
        } finally {
          this.preparing.delete(id);
        }
      });
    } catch (error) {
      acceptance!.reject(error);
      this.preparing.delete(id);
      await this.discardSpool(record ?? { spooled });
      throw error;
    } finally {
      // Same-target successors wait on this preparation. Even on failure,
      // release it only after every earlier one so nothing overtakes them.
      await previousPreparation;
      releasePreparation?.();
      if (this.preparationByTarget.get(target) === preparation) {
        this.preparationByTarget.delete(target);
      }
    }
    this.pump();
    return "queued";
  }

  private pump(): void {
    if (this.stopped) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const now = Date.now();
    const holdAttempts = this.config.retryHoldAttempts ?? DEFAULT_RETRY_HOLD_ATTEMPTS;
    while (this.inFlight.size < this.config.maxConcurrent) {
      const delayedTargets = new Set<string>();
      const entry = this.pending.find((candidate) => {
        if (this.inFlight.has(candidate.id)) return false;
        const key = targetKey(candidate.message);
        if (delayedTargets.has(key)) return false;
        if (candidate.nextAttemptAt > now) {
          // Bounded hold: a record that keeps failing stops blocking its
          // conversation but stays queued for its own retries.
          if (candidate.attempts < holdAttempts) delayedTargets.add(key);
          return false;
        }
        // Already-running peers may share a target when configured, but a
        // queued retry must not be overtaken by later messages for that target.
        return (this.targetInFlight.get(key) ?? 0) < this.config.maxPerTarget;
      });
      if (!entry) break;
      this.inFlight.add(entry.id);
      const key = targetKey(entry.message);
      this.targetInFlight.set(key, (this.targetInFlight.get(key) ?? 0) + 1);
      void this.process(entry);
    }
    const next = this.pending
      .filter((entry) => !this.inFlight.has(entry.id) && entry.nextAttemptAt > now)
      .reduce<
        number | undefined
      >((earliest, entry) => (earliest === undefined ? entry.nextAttemptAt : Math.min(earliest, entry.nextAttemptAt)), undefined);
    if (next !== undefined) {
      this.retryTimer = setTimeout(() => this.pump(), Math.max(1, next - Date.now()));
      this.retryTimer.unref?.();
    }
  }

  private recovery(entry: DeliveryRecord): ReplyRecovery {
    const check = (row: DeliveryRecord | DeadLetter) => {
      const live =
        "persistent" in row ? this.pending.includes(row) : this.deadLetters.includes(row);
      if (this.stopped || !live) throw Error("IM delivery no longer active");
    };
    const checkpoint = (row: DeliveryRecord | DeadLetter, update: () => void) =>
      this.withMutation(async () => {
        check(row);
        update();
        try {
          await this.persist();
        } catch (error) {
          this.schedulePersistRetry(row.message);
          throw error;
        }
      });
    const resume = async (row: DeliveryRecord | DeadLetter, send: ReplySend, resend: boolean) => {
      if (!row.reply) return false;
      await sendRemaining(
        row.id,
        row.reply,
        this.rehydrateAttachments(row.replyFiles) ?? [],
        resend,
        (part, id) => {
          check(row);
          return send(part, id);
        },
        (update) => checkpoint(row, update),
      );
      return true;
    };
    return {
      resume: (send) => resume(entry, send, false),
      saveAndSend: async (outgoing, send) => {
        const { parts, attachments } = prepareReply(outgoing);
        const spool = await this.spoolAttachments(
          entry.id,
          { ...entry.message, attachments },
          MAX_SPOOLED_ATTACHMENTS,
        );
        if (spool?.missing.length) {
          await this.discardSpool(spool);
          throw Error("IM reply media could not be stored");
        }
        await checkpoint(entry, () => {
          entry.reply = { parts, next: 0 };
          entry.replyFiles = spool?.spooled;
        });
        await resume(entry, send, false);
      },
      resend: async (send, missed) => {
        for (const row of [...this.deadLetters]) {
          if (
            this.stopped ||
            !this.deadLetters.includes(row) ||
            row.reason !== "attempts-exhausted" ||
            row.adapterId !== entry.adapterId ||
            !sameRoute(row.message, entry.message) ||
            (!row.reply && !row.message.missed) ||
            this.resending.has(row.id)
          )
            continue;
          this.resending.add(row.id);
          try {
            if (row.message.missed) {
              const text = missed(row.message);
              if (!text) continue;
              await send(
                { text: "【补发 / Redelivery】\n" + text, textFormat: "plain" },
                row.id + "-missed",
              );
            } else await resume(row, send, true);
            await checkpoint(row, () => {
              this.deadLetters.splice(this.deadLetters.indexOf(row), 1);
              if (row.dedupeKey) this.completed.set(row.dedupeKey, Date.now());
              this.persistRetryCleanups.set(row.id, { entry: row, message: row.message });
            });
          } catch (error) {
            this.onError(error, row.message);
            break;
          } finally {
            this.resending.delete(row.id);
          }
        }
      },
    };
  }

  private async process(entry: DeliveryRecord): Promise<void> {
    let failed = false;
    let error: unknown;
    try {
      await this.deliver(
        entry.adapterId,
        entry.message,
        entry.attempts,
        entry.persistent ? this.recovery(entry) : undefined,
      );
    } catch (caught) {
      failed = true;
      error = caught;
      if (!(caught instanceof DeferredDelivery)) this.onError(caught, entry.message);
    }

    const attempts =
      error instanceof DeferredDelivery
        ? entry.attempts
        : Math.min(Number.MAX_SAFE_INTEGER, entry.attempts + 1);
    const reason =
      error instanceof UnroutableDeliveryError
        ? "unroutable"
        : failed && attempts >= (this.config.maxAttempts ?? 12)
          ? "attempts-exhausted"
          : undefined;
    const terminal = !failed || reason !== undefined;
    if (reason === "attempts-exhausted" && (entry.reply || entry.message.missed)) {
      try {
        this.onReplyWaiting?.(error, entry.message);
      } catch (e) {
        this.onError(e, entry.message);
      }
    }
    try {
      await this.withMutation(async () => {
        this.inFlight.delete(entry.id);
        const key = targetKey(entry.message);
        const targetCount = (this.targetInFlight.get(key) ?? 1) - 1;
        if (targetCount <= 0) this.targetInFlight.delete(key);
        else this.targetInFlight.set(key, targetCount);
        // A stopped queue may already have handed the inbox to a new owner.
        // Writing this instance's snapshot would erase that owner's accepted
        // messages; leave the record (and its spool) for the owner to replay.
        if (this.stopped) return;

        if (terminal) {
          const index = this.pending.findIndex((candidate) => candidate.id === entry.id);
          if (index >= 0) this.pending.splice(index, 1);
          if (reason) {
            this.archive(entry, attempts, reason);
          } else {
            if (entry.dedupeKey) this.completed.set(entry.dedupeKey, Date.now());
            if (entry.spooled?.length || entry.replyFiles?.length)
              this.persistRetryCleanups.set(entry.id, { entry, message: entry.message });
          }
        } else {
          entry.attempts = attempts;
          entry.nextAttemptAt =
            error instanceof DeferredDelivery
              ? error.until
              : Date.now() +
                Math.min(
                  this.config.retryMaxMs,
                  this.config.retryBaseMs * 2 ** Math.min(entry.attempts - 1, 10),
                );
        }
        this.pruneCompleted();
        // Persist the terminal removal BEFORE deleting attachment bytes. If the
        // state write fails, the durable record still has everything needed for
        // at-least-once recovery after a crash.
        if (entry.persistent || reason) await this.persist();
      });
    } catch (persistError) {
      this.onError(persistError, entry.message);
      this.schedulePersistRetry(entry.message);
    }
    if (terminal && entry.message.interactionId) {
      this.finishInteraction?.(entry.adapterId, entry.message.interactionId);
    }
    this.pump();
  }

  private archive(entry: DeliveryRecord, attempts: number, reason: DeadLetter["reason"]): void {
    const { channel, target, senderId, text, messageId, threadId, isDirectMessage } = entry.message;
    // Non-durable messages can contain arbitrary adapter metadata. Only retain
    // routing fields and bounded text when no serialized copy was accepted.
    const message = entry.persistent
      ? storedDelivery(entry).message
      : {
          channel,
          target,
          senderId,
          text: text.slice(0, 262144),
          messageId,
          threadId,
          isDirectMessage,
        };
    this.deadLetters.push({
      id: entry.id,
      adapterId: entry.adapterId,
      dedupeKey: deliveryDedupeKey(entry.adapterId, message),
      message,
      attempts,
      nextAttemptAt: 0,
      reason,
      failedAt: Date.now(),
      ...(entry.spooled ? { spooled: entry.spooled } : {}),
      ...(entry.reply ? { reply: entry.reply, replyFiles: entry.replyFiles } : {}),
    });
    this.trimArchive();
  }

  private trimArchive(): void {
    let metadataBytes = 2;
    let spoolBytes = 0;
    for (let i = this.deadLetters.length - 1; i >= 0; i--) {
      const letter = this.deadLetters[i];
      metadataBytes += Buffer.byteLength(JSON.stringify(letter)) + 1;
      spoolBytes += allFiles(letter).reduce((total, file) => total + file.size, 0);
      if (
        this.deadLetters.length - i > MAX_DEAD_LETTERS ||
        metadataBytes > MAX_ARCHIVE_METADATA_BYTES ||
        spoolBytes > MAX_ARCHIVE_SPOOL_BYTES
      ) {
        for (const entry of this.deadLetters.splice(0, i + 1)) {
          if (entry.spooled?.length || entry.replyFiles?.length)
            this.persistRetryCleanups.set(entry.id, { entry, message: entry.message });
        }
        break;
      }
    }
  }

  private schedulePersistRetry(message: ChannelMessage): void {
    if (this.stopped || !this.config.path || this.persistRetryTimer) return;
    const delay = Math.max(10, Math.min(this.config.retryBaseMs, this.config.retryMaxMs));
    this.persistRetryTimer = setTimeout(() => {
      this.persistRetryTimer = undefined;
      if (this.stopped) return;
      void this.withMutation(async () => {
        if (this.stopped) return;
        await this.persist();
      }).catch((error) => {
        const relatedMessage = this.persistRetryCleanups.values().next().value?.message ?? message;
        this.onError(error, relatedMessage);
        this.schedulePersistRetry(relatedMessage);
      });
    }, delay);
    this.persistRetryTimer.unref?.();
  }

  /** Directory holding spooled attachment bytes, or undefined when not durable. */
  private spoolDir(): string | undefined {
    if (!this.config.path) return undefined;
    return this.config.attachmentSpoolDir ?? `${this.config.path}.attachments`;
  }

  /**
   * Materialize a message's attachments to disk so the record can be persisted.
   *
   * Returns undefined when there is nothing to spool. An attachment that cannot
   * be materialized within the spool policy (too many, too large, or the platform
   * download failed again after a retry) is returned as missing.
   * A local spool I/O failure throws instead: the durable inbox cannot record
   * an ordinary attachment, so the platform must not be told it was accepted.
   */
  private async spoolAttachments(
    recordId: string,
    message: ChannelMessage,
    offset = 0,
  ): Promise<{ spooled: SpooledAttachment[]; missing: MissingChatAttachment[] } | undefined> {
    const attachments = message.attachments;
    const dir = this.spoolDir();
    if (!attachments?.length || !dir) return undefined;
    const limit = this.config.maxSpooledAttachmentBytes ?? 16 * 1024 * 1024;
    const written: string[] = [];
    const discardWritten = () =>
      Promise.all(written.map((target) => rm(target, { force: true }).catch(() => undefined)));
    try {
      await ensureRealDirectory(dir);
      const spooled: SpooledAttachment[] = [];
      const missing: MissingChatAttachment[] = [];
      for (const [index, attachment] of attachments.entries()) {
        const skip = (reason: MissingChatAttachment["reason"]) =>
          missing.push(missingChatAttachment(attachment, index + 1, reason));
        // Only files that arrived count, so a failed download leaves its place to the next one.
        if (spooled.length >= DEFAULT_MAX_CHAT_ATTACHMENTS || index >= MAX_SPOOLED_ATTACHMENTS) {
          skip("too-many");
          continue;
        }
        const bytes = await this.loadAttachment(attachment);
        if (typeof bytes === "string" || bytes.byteLength > limit) {
          skip(typeof bytes === "string" ? bytes : "too-large");
          continue;
        }
        const file = `${recordId}.${index + offset}`;
        const target = `${dir}/${file}`;
        await writeFile(target, bytes, { mode: 0o600, flag: "wx" });
        written.push(target);
        spooled.push({
          id: attachment.id,
          kind: attachment.kind,
          ...(attachment.name ? { name: attachment.name } : {}),
          ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
          size: bytes.byteLength,
          file,
        });
      }
      return { spooled, missing };
    } catch (error) {
      await discardWritten();
      throw error;
    }
  }

  /**
   * Fetch platform bytes, retrying once within one deadline. Retrying belongs
   * here, not to delivery: a message whose content changed between deliveries
   * would be refused as a conflict by the desktop.
   */
  private async loadAttachment(
    attachment: ChatAttachment,
  ): Promise<Uint8Array | "too-large" | "download-failed"> {
    const signal = AbortSignal.timeout(ATTACHMENT_LOAD_TIMEOUT_MS);
    for (let attempt = 1; ; attempt++) {
      try {
        return await loadChatAttachment(attachment, signal);
      } catch (error) {
        if (error instanceof AttachmentTooLargeError) return "too-large";
        if (attempt >= ATTACHMENT_LOAD_ATTEMPTS || signal.aborted || this.stopped)
          return "download-failed";
        await new Promise((resolve) => setTimeout(resolve, this.config.retryBaseMs));
      }
    }
  }

  /** Rebuild attachments whose bytes live in the spool. */
  private rehydrateAttachments(
    spooled: SpooledAttachment[] | undefined,
  ): ChannelMessage["attachments"] | undefined {
    const dir = this.spoolDir();
    if (!spooled?.length || !dir) return undefined;
    return spooled.map((entry) => ({
      id: entry.id,
      kind: entry.kind as never,
      ...(entry.name ? { name: entry.name } : {}),
      ...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
      size: entry.size,
      load: async () =>
        new Uint8Array(
          await readBoundedSpoolFile(
            dir,
            entry.file,
            entry.size,
            this.config.maxSpooledAttachmentBytes ?? 16 * 1024 * 1024,
          ),
        ),
    }));
  }

  /**
   * Delete spool files that no pending record references.
   *
   * `discardSpool` covers the normal path, but files can still be orphaned: a
   * crash between writing the bytes and persisting the record leaves files
   * nothing points at. Without this the directory only grows, since nothing
   * else ever looks at it.
   *
   * Runs once at load(), when the set of live records is exactly known.
   */
  private async sweepOrphanedSpool(): Promise<void> {
    const dir = this.spoolDir();
    if (!dir) return;
    const referenced = new Set<string>();
    for (const entry of [...this.pending, ...this.deadLetters]) {
      for (const attachment of allFiles(entry)) referenced.add(attachment.file);
    }
    const unread = JSON.stringify(this.unread);
    let files: Dirent[];
    try {
      await assertRealDirectory(dir);
      files = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return; // No spool directory yet — nothing to sweep.
    }
    if (files.length > MAX_SPOOL_SCAN_ENTRIES) {
      throw new Error("Chat Gateway attachment spool has too many entries");
    }
    await Promise.all(
      files
        .filter(
          (entry) =>
            entry.isFile() &&
            SPOOL_FILE_RE.test(entry.name) &&
            !referenced.has(entry.name) &&
            !unread.includes(entry.name),
        )
        .map((entry) => rm(`${dir}/${entry.name}`, { force: true }).catch(() => undefined)),
    );
  }

  /** Delete a record's spooled files once it will never be delivered again. */
  private async discardSpool(entry: Pick<DeliveryRecord, "spooled" | "replyFiles">): Promise<void> {
    const dir = this.spoolDir();
    if (!dir || !allFiles(entry).length) return;
    try {
      await assertRealDirectory(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    await Promise.all(
      allFiles(entry)
        .filter((attachment) => SPOOL_FILE_RE.test(attachment.file))
        .map(async (attachment) => {
          const target = `${dir}/${attachment.file}`;
          try {
            const info = await lstat(target);
            if (!info.isSymbolicLink() && info.isFile()) await rm(target, { force: true });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }),
    );
  }

  private async load(): Promise<void> {
    if (!this.config.path) return;
    try {
      const parsed = JSON.parse(
        await readBoundedRegularFile(
          this.config.path,
          MAX_DELIVERY_STATE_BYTES + MAX_ARCHIVE_METADATA_BYTES + 32,
          "Chat Gateway inbox",
        ),
      ) as DeliveryStateFile;
      if (
        parsed.version !== 1 ||
        !Array.isArray(parsed.pending) ||
        (parsed.deadLetters !== undefined && !Array.isArray(parsed.deadLetters)) ||
        !parsed.completed ||
        typeof parsed.completed !== "object" ||
        Array.isArray(parsed.completed)
      ) {
        throw new Error("invalid delivery state root");
      }
      for (const entry of parsed.pending) {
        if (!validStoredEntry(entry, this.config.maxSpooledAttachmentBytes ?? 16 * 1024 * 1024)) {
          this.unread.pending.push(entry);
          continue;
        }
        // Turn spooled metadata back into real attachments whose load() reads
        // the file. This is the whole point of the spool: after a restart the
        // upstream will not resend, so the bytes have to come from disk.
        const restored = this.rehydrateAttachments(entry.spooled);
        this.pending.push({
          ...entry,
          // Records persisted before dedupe keys named the account carry the
          // legacy key; the stored adapterId lets them join the new namespace.
          ...(entry.dedupeKey !== undefined &&
          (entry.dedupeKey === legacyDeliveryDedupeKey(entry.message) ||
            entry.dedupeKey === `${entry.adapterId}\0${legacyDeliveryDedupeKey(entry.message)}`)
            ? { dedupeKey: deliveryDedupeKey(entry.adapterId, entry.message) }
            : {}),
          message: restored ? { ...entry.message, attachments: restored } : entry.message,
          persistent: true,
          nextAttemptAt: Date.now(),
        });
      }
      if (this.pending.length > this.config.maxPending) throw new Error("invalid delivery state");
      for (const letter of parsed.deadLetters ?? []) {
        if (
          validStoredEntry(letter, this.config.maxSpooledAttachmentBytes ?? 16 * 1024 * 1024) &&
          (letter.reason === "attempts-exhausted" || letter.reason === "unroutable") &&
          Number.isSafeInteger(letter.failedAt) &&
          letter.failedAt >= 0
        )
          this.deadLetters.push(letter);
        else this.unread.deadLetters.push(letter);
      }
      const unread = this.unread.pending.length + this.unread.deadLetters.length;
      if (unread)
        console.error(`[chat] inbox: ${unread} saved messages cannot be read and were left in it`);
      this.trimArchive();
      const completed = Object.entries(parsed.completed);
      // Older writers could exceed the key cap. The byte-bounded file is still
      // readable: retain the newest completion keys below instead of refusing startup.
      for (const [key, timestamp] of completed) {
        if (
          key.length <= 16_384 &&
          typeof timestamp === "number" &&
          Number.isSafeInteger(timestamp) &&
          timestamp >= 0
        ) {
          this.completed.set(key, timestamp);
        }
      }
      this.pruneCompleted();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`无法读取 Chat Gateway inbox：${String(error)}`, { cause: error });
      }
    }
  }

  private async persist(): Promise<void> {
    const path = this.config.path;
    if (!path) return;
    this.pruneCompleted();
    const state: DeliveryStateFile = {
      version: 1,
      pending: [
        ...this.pending.filter((entry) => entry.persistent).map(storedDelivery),
        ...this.unread.pending,
      ],
      completed: Object.fromEntries(this.completed),
    };
    const deadLetters = [...this.deadLetters, ...this.unread.deadLetters];
    if (deadLetters.length) state.deadLetters = deadLetters;
    const serialized = `${JSON.stringify(state)}\n`;
    // Existing installations retain the full active-inbox allowance. Only
    // count the separately bounded archive when a large snapshot needs it.
    const bytes = Buffer.byteLength(serialized);
    if (bytes > MAX_DELIVERY_STATE_BYTES) {
      const archiveBytes = state.deadLetters
        ? Buffer.byteLength(JSON.stringify(state.deadLetters)) + ',"deadLetters":'.length
        : 0;
      if (bytes - archiveBytes > MAX_DELIVERY_STATE_BYTES)
        throw new DeliveryBackpressureError(this.config.maxPending);
    }
    const parent = dirname(path);
    await ensureRealDirectory(parent);
    await assertSafeRegularTarget(path);
    await publishOwnerFile(path, serialized);
    await chmod(path, 0o600).catch(() => undefined);
    for (const [id, cleanup] of this.persistRetryCleanups) {
      // The rename already committed. Cleanup failure must never roll back an
      // accepted enqueue; the startup sweep also handles interrupted cleanup.
      try {
        await this.discardSpool(cleanup.entry);
        this.persistRetryCleanups.delete(id);
      } catch (error) {
        this.onError(error, cleanup.message);
        this.schedulePersistRetry(cleanup.message);
      }
    }
  }

  private pruneCompleted(): void {
    const cutoff = Date.now() - this.config.completedTtlMs;
    for (const [key, timestamp] of this.completed) {
      if (timestamp < cutoff) this.completed.delete(key);
    }
    if (this.completed.size > MAX_COMPLETED_KEYS) {
      const oldest = [...this.completed].sort((a, b) => a[1] - b[1]);
      for (const [key] of oldest.slice(0, this.completed.size - MAX_COMPLETED_KEYS))
        this.completed.delete(key);
    }
  }

  private async withMutation<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.mutation;
    let release!: () => void;
    this.mutation = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

/**
 * Platform message ids are only unique within one account: two accounts on the
 * same channel can legitimately receive the same id, so the adapter is part of
 * the key.
 */
function deliveryDedupeKey(adapterId: string, message: ChannelMessage): string | undefined {
  if (!message.messageId) return undefined;
  return JSON.stringify([
    "route",
    adapterId,
    message.channel,
    message.target,
    message.senderId,
    message.threadId ?? null,
    message.messageId,
  ]);
}

/** Account-less key written by earlier versions; read-only compatibility. */
function legacyDeliveryDedupeKey(message: ChannelMessage): string | undefined {
  return message.messageId
    ? `${message.channel}\0${message.target}\0${message.senderId}\0${message.messageId}`
    : undefined;
}

function targetKey(message: ChannelMessage): string {
  return `${message.channel}\0${message.target}`;
}

function storedDelivery({ persistent: _persistent, ...entry }: DeliveryRecord): StoredDelivery {
  const { attachments: _attachments, ...message } = entry.message;
  return { ...entry, message };
}

function serializableMessage(
  message: ChannelMessage,
  acceptedAttachments?: ChannelMessage["attachments"],
): ChannelMessage {
  // Drop `attachments` before serializing: each carries a `load()` closure that
  // JSON silently discards, which would leave a persisted message claiming
  // attachments it can no longer produce. Spooled metadata is stored on the
  // RECORD instead, and rehydrated into real load() functions on restart.
  const { attachments: _attachments, ...rest } = message;
  const serialized = JSON.stringify(rest);
  if (serialized === undefined || Buffer.byteLength(serialized, "utf-8") > 1_048_576) {
    throw new Error("Chat Gateway message is not persistable or exceeds 1 MiB");
  }
  const parsed = JSON.parse(serialized) as ChannelMessage;
  // Use the bytes already accepted into the durable inbox. The original load()
  // usually fetches a short-lived remote URL, so keeping it here would download
  // twice and could lose a successfully spooled image before Mimi sees it.
  if (acceptedAttachments?.length) {
    return { ...parsed, attachments: acceptedAttachments };
  }
  return parsed;
}

function allFiles(entry: Pick<DeliveryRecord, "spooled" | "replyFiles">) {
  return [...(entry.spooled ?? []), ...(entry.replyFiles ?? [])];
}

function validStoredEntry(
  entry: unknown,
  maxAttachmentBytes: number,
): entry is Omit<DeliveryRecord, "persistent"> {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const value = entry as Partial<DeliveryRecord>;
  if (
    typeof value.id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value.id) ||
    typeof value.adapterId !== "string" ||
    value.adapterId.length === 0 ||
    value.adapterId.length > 256 ||
    !Number.isSafeInteger(value.attempts) ||
    (value.attempts ?? -1) < 0 ||
    !Number.isSafeInteger(value.nextAttemptAt) ||
    (value.nextAttemptAt ?? -1) < 0 ||
    !value.message ||
    typeof value.message !== "object" ||
    typeof value.message.channel !== "string" ||
    value.message.channel.length === 0 ||
    value.message.channel.length > 64 ||
    typeof value.message.target !== "string" ||
    value.message.target.length === 0 ||
    value.message.target.length > 4_096 ||
    typeof value.message.senderId !== "string" ||
    value.message.senderId.length === 0 ||
    value.message.senderId.length > 4_096 ||
    typeof value.message.text !== "string" ||
    value.message.text.length > 1_048_576 ||
    value.message.attachments ||
    (value.message.missingAttachments !== undefined &&
      !Array.isArray(value.message.missingAttachments))
  ) {
    return false;
  }
  if (
    value.dedupeKey !== undefined &&
    (typeof value.dedupeKey !== "string" || value.dedupeKey.length > 16_384)
  ) {
    return false;
  }
  for (const list of [value.spooled, value.replyFiles]) {
    if (list !== undefined && (!Array.isArray(list) || list.length > MAX_SPOOLED_ATTACHMENTS))
      return false;
  }
  if (
    value.reply === undefined
      ? value.replyFiles !== undefined
      : !validProgress(value.reply, value.replyFiles?.length ?? 0)
  )
    return false;
  const files = new Set<string>();
  for (const attachment of allFiles(value)) {
    if (
      !attachment ||
      typeof attachment !== "object" ||
      typeof attachment.id !== "string" ||
      attachment.id.length === 0 ||
      attachment.id.length > 4_096 ||
      typeof attachment.kind !== "string" ||
      attachment.kind.length === 0 ||
      attachment.kind.length > 64 ||
      (attachment.name !== undefined &&
        (typeof attachment.name !== "string" || attachment.name.length > 4_096)) ||
      (attachment.mimeType !== undefined &&
        (typeof attachment.mimeType !== "string" || attachment.mimeType.length > 1_024)) ||
      !Number.isSafeInteger(attachment.size) ||
      attachment.size < 0 ||
      attachment.size > maxAttachmentBytes ||
      typeof attachment.file !== "string" ||
      !SPOOL_FILE_RE.test(attachment.file) ||
      !attachment.file.startsWith(`${value.id}.`) ||
      files.has(attachment.file)
    ) {
      return false;
    }
    files.add(attachment.file);
  }
  return true;
}

async function ensureRealDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await assertRealDirectory(path);
}

async function assertRealDirectory(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Chat Gateway storage path is not a real directory: ${path}`);
  }
}

async function assertSafeRegularTarget(path: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`Chat Gateway storage target is not a regular file: ${path}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function readBoundedRegularFile(
  path: string,
  maxBytes: number,
  label: string,
): Promise<string> {
  const entry = await lstat(path);
  if (entry.isSymbolicLink() || !entry.isFile() || entry.size > maxBytes) {
    throw new Error(`${label} is not a bounded regular file`);
  }
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > maxBytes) {
      throw new Error(`${label} is not a bounded regular file`);
    }
    // Accept growth up to the limit but never read the file to EOF.
    const text = await readHandleTextWithin(handle, opened.size, maxBytes);
    if (text === undefined) throw new Error(`${label} is not a bounded regular file`);
    return text;
  } finally {
    await handle.close();
  }
}

async function readBoundedSpoolFile(
  dir: string,
  file: string,
  expectedBytes: number,
  maxBytes: number,
): Promise<Buffer> {
  if (!SPOOL_FILE_RE.test(file) || expectedBytes < 0 || expectedBytes > maxBytes) {
    throw new Error("invalid Chat Gateway attachment spool reference");
  }
  await assertRealDirectory(dir);
  const target = `${dir}/${file}`;
  const entry = await lstat(target);
  if (entry.isSymbolicLink() || !entry.isFile() || entry.size !== expectedBytes) {
    throw new Error("Chat Gateway attachment spool file is invalid");
  }
  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size !== expectedBytes || opened.size > maxBytes) {
      throw new Error("Chat Gateway attachment spool file is invalid");
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}
