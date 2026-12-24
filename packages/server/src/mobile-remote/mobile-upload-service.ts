import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import type { SessionInputKey } from "@cjhyy/code-shell-core/session-v2";
import type { MobileAttachment, MobileAttachmentSummary, MobileClientEvent } from "./types.js";
import {
  MAX_MOBILE_ATTACHMENTS,
  MAX_MOBILE_ATTACHMENT_TOTAL_BYTES,
  validMobileUpload,
  mobileUploadLimit,
} from "./mobile-limits.js";
export { MAX_MOBILE_IMAGE_BYTES } from "./mobile-limits.js";

export const MOBILE_UPLOAD_TTL_MS = 5 * 60 * 1000;
export const MAX_MOBILE_UPLOAD_TICKETS_PER_DEVICE = 16;
/** Upper bound for an image waiting behind a long turn in the Host FIFO. */
export const MOBILE_UPLOAD_QUEUE_RETENTION_MS = 12 * 60 * 60 * 1000;
export const MAX_MOBILE_UPLOAD_CLAIM_ATTEMPTS = 3;

type RoomInput = Extract<MobileClientEvent, { type: "attachment.upload.begin" }>["roomInput"];

function matchesRoom(record: UploadRecord, input: RoomInput) {
  const owner = record.roomInput;
  return (
    !owner ||
    (owner.roomId === input?.roomId &&
      owner.inputId === input.inputId &&
      owner.sessionId === input.sessionId)
  );
}

type UploadStatus = "pending" | "uploading" | "ready" | "claimed";

export type MobileWorkUploadOwner = SessionInputKey & { viewerId: string };

function sameInput(a: MobileWorkUploadOwner, b: MobileWorkUploadOwner): boolean {
  return (
    a.viewerId === b.viewerId &&
    a.hostId === b.hostId &&
    a.projectId === b.projectId &&
    a.sessionId === b.sessionId &&
    a.operationId === b.operationId &&
    a.inputId === b.inputId
  );
}

function sameAttachment(a: MobileAttachmentSummary, b: MobileAttachmentSummary): boolean {
  return a.clientId === b.clientId && a.name === b.name && a.mime === b.mime && a.size === b.size;
}

interface UploadRecord extends MobileAttachmentSummary {
  uploadId: string;
  deviceId: string;
  expiresAt: number;
  status: UploadStatus;
  readonly partPath: string;
  readonly finalPath: string;
  sha256?: string;
  claimId?: string;
  claimAttempts: number;
  owner?: MobileWorkUploadOwner;
  roomInput?: RoomInput;
  /** The Host's Session queue holds this input. See `holdQueued`. */
  queued?: boolean;
}

/** A queue entry belongs to the device, not to the connection that sent it. */
function ownsUpload(record: UploadRecord, input: MobileWorkUploadOwner): boolean {
  const { owner, queued } = record;
  return !!owner && sameInput(queued ? { ...owner, viewerId: input.viewerId } : owner, input);
}

type QueueSession = Pick<SessionInputKey, "hostId" | "sessionId">;
/** Upload ids of one device's queued messages, each with its message's inputId. */
export type QueuedUploads = ReadonlyMap<string, string>;

export interface MobileUploadServiceOptions {
  rootDir: string;
  now?: () => number;
  cleanupIntervalMs?: number;
  uploadTtlMs?: number;
}

export interface ClaimedMobileUpload extends MobileAttachmentSummary {
  uploadId: string;
  claimId: string;
  path: string;
  sha256: string;
}

function normalizedContentType(value: string | undefined): string {
  return String(value ?? "")
    .split(";", 1)[0]!
    .trim()
    .toLowerCase();
}

function reply(res: ServerResponse, status: number, message: string): void {
  if (res.destroyed || res.headersSent || res.writableEnded) return;
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(message);
}

interface ActiveTransfer {
  controller: AbortController;
  done: Promise<void>;
}

async function awaitCleanup(tasks: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(tasks);
  const failure = results.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
}

/** One-time, device-bound HTTP upload tickets backed by a temporary spool. */
export class MobileUploadService {
  private readonly uploads = new Map<string, UploadRecord>();
  private readonly activeTransfers = new Map<string, ActiveTransfer>();
  private readonly revokedDevices = new Map<string, Promise<void>>();
  private readonly restoredCleanups = new Set<Promise<void>>();
  private readonly now: () => number;
  private readonly uploadTtlMs: number;
  private readonly startupCleanup: Promise<void>;
  private readonly timer?: ReturnType<typeof setInterval>;
  private disposed = false;
  private disposePromise?: Promise<void>;

  constructor(private readonly opts: MobileUploadServiceOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.uploadTtlMs = opts.uploadTtlMs ?? MOBILE_UPLOAD_TTL_MS;
    this.startupCleanup = this.cleanupOrphanSpools(this.now(), false);
    const interval = opts.cleanupIntervalMs ?? 60_000;
    if (interval > 0) {
      this.timer = setInterval(() => void this.cleanupExpired().catch(() => undefined), interval);
      this.timer.unref?.();
    }
  }

  /** Wait until startup orphan recovery has completed. */
  async ready(): Promise<void> {
    await this.startupCleanup;
  }

  begin(
    deviceId: string,
    metadata: MobileAttachmentSummary,
    roomInput?: RoomInput,
  ): {
    clientId: string;
    uploadId: string;
    putUrl: string;
    expiresAt: number;
  } {
    if (this.disposed) throw new Error("upload service is shutting down");
    if (this.revokedDevices.has(deviceId)) throw new Error("upload device was revoked");
    void this.cleanupExpired().catch(() => undefined);
    const normalized = this.validateMetadata(deviceId, metadata);
    this.assertCapacity(deviceId, 1);
    return this.issue(deviceId, normalized, undefined, roomInput);
  }

  /** Issue the whole batch synchronously, after the caller has authorized the work selection. */
  beginForInput(
    deviceId: string,
    owner: MobileWorkUploadOwner,
    uploads: MobileAttachmentSummary[],
  ) {
    if (this.disposed) throw new Error("upload service is shutting down");
    if (this.revokedDevices.has(deviceId)) throw new Error("upload device was revoked");
    void this.cleanupExpired().catch(() => undefined);
    if (uploads.length === 0 || uploads.length > MAX_MOBILE_ATTACHMENTS)
      throw new Error("attachment upload batch size is invalid");
    const metadata = uploads.map((item) => this.validateMetadata(deviceId, item));
    if (metadata.reduce((total, item) => total + item.size, 0) > MAX_MOBILE_ATTACHMENT_TOTAL_BYTES)
      throw new Error("Attachments exceed the 20 MiB message limit");
    if (new Set(metadata.map(({ clientId }) => clientId)).size !== metadata.length)
      throw new Error("duplicate attachment clientId");
    // The phone may never have seen or used its first tickets. The same input
    // gets new ones for the same files until any of them has been claimed or queued.
    const previous = [...this.uploads.values()].filter(
      (record) => record.deviceId === deviceId && record.owner && sameInput(record.owner, owner),
    );
    if (
      previous.length &&
      (previous.length !== metadata.length ||
        previous.some(
          (record) =>
            record.status === "claimed" ||
            record.claimAttempts > 0 ||
            record.queued ||
            !metadata.some((item) => sameAttachment(record, item)),
        ))
    )
      throw new Error("attachment uploads already exist for this input");
    this.assertCapacity(deviceId, metadata.length - previous.length);
    // Each old ticket stops working here; only its file cleanup finishes later.
    for (const record of previous) void this.expire(record.uploadId, record);
    const binding = { ...owner };
    return metadata.map((item) => this.issue(deviceId, item, binding));
  }

  private validateMetadata(deviceId: string, metadata: MobileAttachmentSummary) {
    const mime = normalizedContentType(metadata.mime);
    if (!deviceId.trim()) throw new Error("authenticated device is required");
    if (!metadata.clientId?.trim()) throw new Error("attachment clientId is required");
    if (!metadata.name?.trim()) throw new Error("attachment name is required");
    if (!validMobileUpload(mime, metadata.size))
      throw new Error("attachment MIME or size is outside the allowed range");
    return { clientId: metadata.clientId, name: metadata.name, mime, size: metadata.size };
  }

  private assertCapacity(deviceId: string, count: number): void {
    let deviceTickets = 0;
    for (const upload of this.uploads.values()) {
      if (upload.deviceId === deviceId) deviceTickets += 1;
    }
    if (deviceTickets + count > MAX_MOBILE_UPLOAD_TICKETS_PER_DEVICE)
      throw new Error("too many pending attachment uploads for this device");
  }

  private issue(
    deviceId: string,
    metadata: MobileAttachmentSummary,
    owner?: MobileWorkUploadOwner,
    roomInput?: RoomInput,
  ) {
    const uploadId = randomBytes(24).toString("base64url");
    const expiresAt = this.now() + this.uploadTtlMs;
    // Only the server-generated ticket chooses filenames. Request IDs are lookup keys.
    this.uploads.set(uploadId, {
      ...metadata,
      partPath: join(this.opts.rootDir, `${uploadId}.part`),
      finalPath: join(this.opts.rootDir, `${uploadId}.upload`),
      owner,
      roomInput: roomInput && { ...roomInput },
      uploadId,
      deviceId,
      expiresAt,
      status: "pending",
      claimAttempts: 0,
    });
    return {
      clientId: metadata.clientId,
      uploadId,
      putUrl: `/api/mobile/uploads/${uploadId}`,
      expiresAt,
    };
  }

  async acceptPut(uploadId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      await this.ready();
    } catch {
      reply(res, 500, "upload storage is unavailable");
      return;
    }
    if (this.disposed) {
      reply(res, 503, "upload service is shutting down");
      return;
    }
    const record = this.uploads.get(uploadId);
    if (!record || record.expiresAt <= this.now()) {
      if (record) await this.expire(uploadId, record);
      reply(res, 404, "upload ticket not found or expired");
      return;
    }
    if (req.method !== "PUT") {
      reply(res, 405, "method not allowed");
      return;
    }
    if (record.status !== "pending") {
      reply(res, 409, "upload ticket is already in use");
      return;
    }
    if (normalizedContentType(req.headers["content-type"]) !== record.mime) {
      reply(res, 415, "content type does not match ticket");
      return;
    }
    const declaredLength = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredLength) && declaredLength > mobileUploadLimit(record.mime)) {
      reply(res, 413, "upload is too large");
      return;
    }
    if (Number.isFinite(declaredLength) && declaredLength !== record.size) {
      reply(res, 400, "content length does not match ticket");
      return;
    }

    // Reserve the ticket synchronously before the first filesystem await. Two
    // near-simultaneous PUTs used to both observe `pending`, then race on the
    // same .part path and reset/delete each other's record. The duplicate now
    // receives the existing 409 above while this first request runs normally.
    record.status = "uploading";
    const controller = new AbortController();
    const abortRequest = () => req.destroy();
    controller.signal.addEventListener("abort", abortRequest, { once: true });
    // Track preparation, transfer, rename and cleanup as one operation. A
    // revocation must not finish while filesystem work can still create a spool.
    const done = this.receivePut(record, req, res, controller);
    this.activeTransfers.set(uploadId, { controller, done });
    try {
      await done;
    } finally {
      controller.signal.removeEventListener("abort", abortRequest);
      if (this.activeTransfers.get(uploadId)?.done === done) this.activeTransfers.delete(uploadId);
    }
  }

  private async receivePut(
    record: UploadRecord,
    req: IncomingMessage,
    res: ServerResponse,
    controller: AbortController,
  ): Promise<void> {
    const { uploadId, partPath, finalPath } = record;
    try {
      await this.ensurePrivateRoot();
    } catch {
      if (this.uploads.get(uploadId) === record && record.status === "uploading") {
        record.status = "pending";
      }
      reply(res, 500, "upload storage is unavailable");
      return;
    }
    if (controller.signal.aborted || this.uploads.get(uploadId) !== record) {
      reply(res, 404, "upload ticket was revoked or expired");
      return;
    }
    const hash = createHash("sha256");
    let received = 0;
    let deadlineExpired = false;
    const byteLimit = mobileUploadLimit(record.mime);
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.byteLength;
        if (received > record.size) {
          callback(
            new Error(
              received > byteLimit
                ? "upload exceeds size limit"
                : "received size does not match ticket",
            ),
          );
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    const deadline = setTimeout(
      () => {
        deadlineExpired = true;
        controller.abort(new Error("upload ticket expired during transfer"));
      },
      Math.max(0, record.expiresAt - this.now()),
    );
    deadline.unref?.();
    const transfer = pipeline(
      req,
      counter,
      createWriteStream(partPath, { flags: "wx", mode: 0o600 }),
      {
        signal: controller.signal,
      },
    );
    try {
      await transfer;
      if (received !== record.size) {
        await rm(partPath, { force: true });
        record.status = "pending";
        reply(res, 400, "received size does not match ticket");
        return;
      }
      if (
        this.uploads.get(uploadId) !== record ||
        record.status !== "uploading" ||
        record.expiresAt <= this.now()
      ) {
        await rm(partPath, { force: true });
        if (this.uploads.get(uploadId) === record) this.uploads.delete(uploadId);
        reply(res, 408, "upload ticket expired during transfer");
        return;
      }
      await rename(partPath, finalPath);
      if (
        this.uploads.get(uploadId) !== record ||
        record.status !== "uploading" ||
        record.expiresAt <= this.now()
      ) {
        await rm(finalPath, { force: true });
        if (this.uploads.get(uploadId) === record) this.uploads.delete(uploadId);
        reply(res, 408, "upload ticket expired during transfer");
        return;
      }
      record.status = "ready";
      record.sha256 = hash.digest("hex");
      reply(res, 201, "uploaded");
    } catch (error) {
      await rm(partPath, { force: true }).catch(() => undefined);
      const expired = deadlineExpired || record.expiresAt <= this.now();
      if (this.uploads.get(uploadId) === record) {
        if (expired || this.disposed) this.uploads.delete(uploadId);
        else record.status = "pending";
      }
      reply(
        res,
        expired ? 408 : String((error as Error).message).includes("size limit") ? 413 : 400,
        "upload failed",
      );
    } finally {
      clearTimeout(deadline);
    }
  }

  /** Atomically move a ready upload into a request-owned lease. */
  claim(
    deviceId: string,
    uploadId: string,
    owner?: MobileWorkUploadOwner,
    roomInput?: RoomInput,
  ): ClaimedMobileUpload {
    if (this.revokedDevices.has(deviceId)) throw new Error("upload device was revoked");
    const record = this.uploads.get(uploadId);
    if (!record || record.expiresAt <= this.now()) {
      if (record) void this.expire(uploadId, record);
      throw new Error("upload is not ready or no longer exists");
    }
    if (record.deviceId !== deviceId) throw new Error("upload belongs to another device");
    if (record.owner && !(owner && ownsUpload(record, owner)))
      throw new Error("upload belongs to another work input");
    if (!matchesRoom(record, roomInput)) throw new Error("upload belongs to another room input");
    if (record.status !== "ready") throw new Error("upload is already claimed or not ready");
    if (record.claimAttempts >= MAX_MOBILE_UPLOAD_CLAIM_ATTEMPTS) {
      void this.expire(uploadId, record);
      throw new Error("upload claim retry limit exceeded");
    }
    const claimId = randomBytes(18).toString("base64url");
    record.status = "claimed";
    record.claimId = claimId;
    record.claimAttempts += 1;
    return {
      uploadId,
      claimId,
      clientId: record.clientId,
      name: record.name,
      mime: record.mime,
      size: record.size,
      path: record.finalPath,
      sha256: record.sha256!,
    };
  }

  /**
   * Keep a ready upload alive for a Host-queued turn that has not run yet. The
   * extension is bounded; the per-device ticket cap still limits retained files.
   */
  retain(
    deviceId: string,
    uploadId: string,
    durationMs = MOBILE_UPLOAD_QUEUE_RETENTION_MS,
    roomInput?: RoomInput,
  ): void {
    if (this.revokedDevices.has(deviceId)) throw new Error("upload device was revoked");
    const record = this.uploads.get(uploadId);
    if (!record || record.expiresAt <= this.now() || record.deviceId !== deviceId)
      throw new Error("upload is not ready or no longer exists");
    if (!matchesRoom(record, roomInput)) throw new Error("upload belongs to another room input");
    if (record.status !== "ready") throw new Error("upload is already claimed or not ready");
    if (record.owner) throw new Error("upload belongs to a work input");
    const until = this.now() + Math.min(durationMs, MOBILE_UPLOAD_QUEUE_RETENTION_MS);
    if (until > record.expiresAt) record.expiresAt = until;
  }

  private queuedRecords(deviceId: string, session: QueueSession): UploadRecord[] {
    return [...this.uploads.values()].filter(
      ({ deviceId: device, owner, expiresAt }) =>
        device === deviceId &&
        owner?.hostId === session.hostId &&
        owner.sessionId === session.sessionId &&
        expiresAt > this.now(),
    );
  }

  /**
   * Keep the uploads of a message that is about to enter the Host's Session
   * queue, where it can wait much longer than a ticket lives. False when one
   * of them is not there any more: queued, the message could only fail later.
   */
  holdQueued(deviceId: string, session: QueueSession, uploads: QueuedUploads): boolean {
    if (this.revokedDevices.has(deviceId)) return false;
    const held = this.queuedRecords(deviceId, session).filter(
      (record) =>
        record.status === "ready" && uploads.get(record.uploadId) === record.owner!.inputId,
    );
    if (held.length !== uploads.size) return false;
    for (const record of held) this.keepQueued(record);
    return true;
  }

  /**
   * Follow the queue as the Host just listed it: extend what waits there, and
   * return files of messages that left it to the ordinary ticket lifetime.
   */
  followQueue(deviceId: string, session: QueueSession, uploads: QueuedUploads): void {
    for (const record of this.queuedRecords(deviceId, session)) {
      if (uploads.get(record.uploadId) === record.owner!.inputId) this.keepQueued(record);
      else if (record.queued) {
        record.queued = false;
        record.expiresAt = Math.min(record.expiresAt, this.now() + this.uploadTtlMs);
      }
    }
  }

  private keepQueued(record: UploadRecord): void {
    record.queued = true;
    record.expiresAt = this.now() + MOBILE_UPLOAD_QUEUE_RETENTION_MS;
  }

  /** Drop an unclaimed upload of a cancelled queued turn immediately. */
  async discard(deviceId: string, uploadId: string, roomInput?: RoomInput): Promise<void> {
    const record = this.uploads.get(uploadId);
    if (
      !record ||
      record.deviceId !== deviceId ||
      record.owner ||
      !matchesRoom(record, roomInput) ||
      record.status === "claimed"
    )
      return;
    await this.expire(uploadId, record);
  }

  /** Retire only the ready spools referenced by this durably rejected work input. */
  async retireRejectedInput(
    deviceId: string,
    owner: MobileWorkUploadOwner,
    attachments: MobileAttachment[],
  ): Promise<void> {
    const uploaded = attachments.filter((attachment) => attachment.transport === "upload");
    if (
      new Set(uploaded.map(({ uploadId }) => uploadId)).size !== uploaded.length ||
      new Set(attachments.map(({ clientId }) => clientId)).size !== attachments.length
    )
      return;
    const removals: Promise<void>[] = [];
    for (const descriptor of uploaded) {
      const record = this.uploads.get(descriptor.uploadId);
      if (
        record?.status === "ready" &&
        record.deviceId === deviceId &&
        ownsUpload(record, owner) &&
        sameAttachment(record, descriptor)
      )
        removals.push(this.expire(descriptor.uploadId, record));
    }
    await awaitCleanup(removals);
  }

  /** Release a failed staging/dispatch attempt for a bounded retry. */
  async release(deviceId: string, uploadId: string, claimId: string): Promise<void> {
    const record = this.assertClaimOwner(deviceId, uploadId, claimId);
    delete record.claimId;
    if (
      this.revokedDevices.has(deviceId) ||
      record.claimAttempts >= MAX_MOBILE_UPLOAD_CLAIM_ATTEMPTS
    ) {
      this.uploads.delete(uploadId);
      await rm(record.finalPath, { force: true }).catch(() => undefined);
      return;
    }
    record.status = "ready";
  }

  /** Finalize a successful turn; only the active claim owner may consume it. */
  async finalize(deviceId: string, uploadId: string, claimId: string): Promise<void> {
    const record = this.assertClaimOwner(deviceId, uploadId, claimId);
    this.uploads.delete(uploadId);
    await rm(record.finalPath, { force: true }).catch(() => undefined);
  }

  async cleanupExpired(): Promise<void> {
    await this.ready();
    const now = this.now();
    const expired: Promise<void>[] = [];
    for (const [uploadId, record] of this.uploads) {
      if (record.expiresAt <= now) expired.push(this.expire(uploadId, record));
    }
    await Promise.allSettled(expired);
    await this.cleanupOrphanSpools(now, false);
  }

  /**
   * Fence new tickets immediately; retain only leases already owned by a request.
   * `keepQueued`: the grant ran out while the phone was away. The Host still
   * holds its queued messages, so their files wait, unusable, for its return.
   */
  revokeDevice(deviceId: string, keepQueued = false): Promise<void> {
    const previous = this.revokedDevices.get(deviceId);
    const records = [...this.uploads].filter(
      ([, record]) =>
        record.deviceId === deviceId &&
        record.status !== "claimed" &&
        !(keepQueued && record.queued),
    );
    if (previous && !records.length) return previous;
    const transfers = records.flatMap(([uploadId]) => {
      const transfer = this.activeTransfers.get(uploadId);
      return transfer ? [transfer] : [];
    });
    // Queue cleanup after the synchronous fence/deletion/abort below. Keeping
    // the promise also lets stop/dispose await (and report) failed unlinks.
    const cleanup = Promise.resolve().then(async () => {
      await Promise.allSettled(transfers.map((transfer) => transfer.done));
      await awaitCleanup(records.map(([, record]) => this.cleanupRecordFiles(record, true)));
      await previous;
    });
    this.revokedDevices.set(deviceId, cleanup);
    for (const [uploadId] of records) this.uploads.delete(uploadId);
    for (const transfer of transfers) transfer.controller.abort(new Error("upload device revoked"));
    return cleanup;
  }

  /** The device was authorized again. Its deleted tickets stay gone. */
  restoreDevice(deviceId: string): void {
    const cleanup = this.revokedDevices.get(deviceId);
    if (!cleanup) return;
    this.revokedDevices.delete(deviceId);
    // Stop and dispose still wait for the files of the earlier tickets.
    this.restoredCleanups.add(cleanup);
    const settled = () => void this.restoredCleanups.delete(cleanup);
    cleanup.then(settled, () => {});
  }

  /** Abort all in-flight transfers and invalidate every outstanding ticket. */
  async cancelActiveTransfers(): Promise<void> {
    await this.ready();
    const records = [...this.uploads.entries()];
    for (const [uploadId] of records) this.uploads.delete(uploadId);
    for (const transfer of this.activeTransfers.values()) {
      transfer.controller.abort(new Error("upload service stopped"));
    }
    await Promise.allSettled([...this.activeTransfers.values()].map((item) => item.done));
    await awaitCleanup([
      ...this.revokedDevices.values(),
      ...this.restoredCleanups,
      ...records.map(([, record]) => this.cleanupRecordFiles(record)),
    ]);
  }

  /** Fully await timer shutdown, active aborts, and every spool unlink. */
  async dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    this.disposePromise = (async () => {
      await this.cancelActiveTransfers();
      await this.cleanupOrphanSpools(this.now(), true);
    })();
    return this.disposePromise;
  }

  private async expire(uploadId: string, record: UploadRecord): Promise<void> {
    if (this.uploads.get(uploadId) === record) this.uploads.delete(uploadId);
    const active = this.activeTransfers.get(uploadId);
    if (active) {
      active.controller.abort(new Error("upload ticket expired"));
      await active.done.catch(() => undefined);
    }
    await this.cleanupRecordFiles(record);
  }

  private async cleanupRecordFiles(record: UploadRecord, strict = false): Promise<void> {
    const removals = [rm(record.partPath, { force: true }), rm(record.finalPath, { force: true })];
    if (strict) await awaitCleanup(removals);
    else await Promise.allSettled(removals);
  }

  private async cleanupOrphanSpools(now: number, removeAll: boolean): Promise<void> {
    try {
      await this.ensurePrivateRoot();
    } catch {
      return;
    }
    const entries = await readdir(this.opts.rootDir, { withFileTypes: true }).catch(() => []);
    const activeIds = new Set([...this.uploads.keys(), ...this.activeTransfers.keys()]);
    await Promise.allSettled(
      entries.map(async (entry) => {
        if (!entry.isFile()) return;
        const match = /^([A-Za-z0-9_-]+)\.(part|upload)$/.exec(entry.name);
        if (!match || activeIds.has(match[1]!)) return;
        const path = join(this.opts.rootDir, entry.name);
        if (!removeAll) {
          const info = await stat(path).catch(() => undefined);
          if (!info) return;
          if (info.mtimeMs + this.uploadTtlMs > now) return;
        }
        await rm(path, { force: true });
      }),
    );
  }

  private async ensurePrivateRoot(): Promise<void> {
    await mkdir(this.opts.rootDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") await chmod(this.opts.rootDir, 0o700);
  }

  private assertClaimOwner(deviceId: string, uploadId: string, claimId: string): UploadRecord {
    const record = this.uploads.get(uploadId);
    if (!record) throw new Error("upload claim no longer exists");
    if (record.deviceId !== deviceId) throw new Error("upload belongs to another device");
    if (record.status !== "claimed" || record.claimId !== claimId) {
      throw new Error("upload claim owner does not match");
    }
    return record;
  }
}
