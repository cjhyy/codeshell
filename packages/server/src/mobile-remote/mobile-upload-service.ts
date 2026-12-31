import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, readdir, rename, rm, rmdir, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { SENT_ATTACHMENT_TTL_MS } from "../attachment-service.js";
import { queuedUploads, saveQueuedUpload } from "./queued-upload.js";
import type { SessionInputKey } from "@cjhyy/code-shell-core/session-v2";
import type { MobileAttachment, MobileAttachmentSummary, MobileClientEvent } from "./types.js";
import {
  MAX_MOBILE_ATTACHMENTS,
  MAX_MOBILE_ATTACHMENT_TOTAL_BYTES,
  MAX_MOBILE_LARGE_UPLOAD_BYTES,
  MOBILE_UPLOAD_DISK_MARGIN_BYTES,
  validMobileUpload,
  mobileUploadLimit,
} from "./mobile-limits.js";
import {
  assertDiskSpace,
  freeDiskBytes,
  NO_UPLOAD_SPACE,
  parseUploadRange,
  ResumableSpool,
  UploadRefusal,
} from "./mobile-upload-transfer.js";
export { MAX_MOBILE_IMAGE_BYTES } from "./mobile-limits.js";

export const MOBILE_UPLOAD_TTL_MS = 5 * 60 * 1000;
/** A resumable upload expires this long after its message last received a byte. */
export const RESUMABLE_UPLOAD_IDLE_MS = 30 * 60 * 1000;
/** No resumable upload lives longer than this, however steadily it progresses. */
export const RESUMABLE_UPLOAD_MAX_MS = 12 * 60 * 60 * 1000;
/** One chunk request without any new byte is given up after this. */
const CHUNK_IDLE_MS = 60_000;
/** Files that arrived whole can belong to a message that is being submitted right now. */
const SUBMIT_GRACE_MS = 2 * 60 * 1000;
export const MAX_MOBILE_UPLOAD_TICKETS_PER_DEVICE = 16;
/** All files held for one device: unfinished, ready and queued. */
export const MAX_MOBILE_UPLOAD_BYTES_PER_DEVICE = 512 * 1024 * 1024;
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
  finalPath: string;
  sha256?: string;
  claimId?: string;
  claimAttempts: number;
  owner?: MobileWorkUploadOwner;
  roomInput?: RoomInput;
  /** The Host's Session queue holds this input. See `holdQueued`. */
  queued?: boolean;
  /** Ignore queue snapshots older than one which listed this upload. */
  queuedVersion?: number;
  /** A room queue holds it. See `retain`. */
  retained?: true;
  /** Present when the phone sends this file in chunks and may resume it. */
  spool?: ResumableSpool;
}

type Message = Pick<UploadRecord, "deviceId" | "owner" | "roomInput">;

const bytes = (files: MobileAttachmentSummary[]) =>
  files.reduce((total, { size }) => total + size, 0);

/** Whether two uploads belong to one message, whatever connection asked for them. */
function sameMessage(a: UploadRecord, b: Message) {
  if (a.deviceId !== b.deviceId) return false;
  if (a.owner && b.owner) return sameInput({ ...a.owner, viewerId: b.owner.viewerId }, b.owner);
  return !a.owner && !b.owner && !!a.roomInput && matchesRoom(a, b.roomInput);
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
  /** Free bytes at the spool, or undefined when unknown. */
  freeBytes?: () => number | undefined;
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
    for (const upload of queuedUploads(opts.rootDir)) {
      this.uploads.set(upload.uploadId, {
        ...upload,
        status: "ready",
        queued: true,
        queuedVersion: 0,
      });
    }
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
    resumable = false,
  ) {
    if (this.disposed) throw new Error("upload service is shutting down");
    if (this.revokedDevices.has(deviceId)) throw new Error("upload device was revoked");
    void this.cleanupExpired().catch(() => undefined);
    const normalized = this.validateMetadata(deviceId, metadata, resumable);
    // A phone that reconnected asks again for the same file of the same input.
    const previous = [...this.uploads.values()].filter(
      (record) =>
        resumable &&
        record.spool &&
        sameMessage(record, { deviceId, roomInput }) &&
        sameAttachment(record, normalized) &&
        record.claimAttempts === 0 &&
        !record.retained,
    );
    this.assertCapacity({ deviceId, roomInput }, [normalized], previous, resumable);
    return this.replace(deviceId, [normalized], previous, { roomInput, resumable })[0]!;
  }

  /** Issue the whole batch synchronously, after the caller has authorized the work selection. */
  beginForInput(
    deviceId: string,
    owner: MobileWorkUploadOwner,
    uploads: MobileAttachmentSummary[],
    resumable = false,
  ) {
    if (this.disposed) throw new Error("upload service is shutting down");
    if (this.revokedDevices.has(deviceId)) throw new Error("upload device was revoked");
    void this.cleanupExpired().catch(() => undefined);
    if (uploads.length === 0 || uploads.length > MAX_MOBILE_ATTACHMENTS)
      throw new Error("attachment upload batch size is invalid");
    const metadata = uploads.map((item) => this.validateMetadata(deviceId, item, resumable));
    const limit = resumable ? MAX_MOBILE_LARGE_UPLOAD_BYTES : MAX_MOBILE_ATTACHMENT_TOTAL_BYTES;
    if (metadata.reduce((total, item) => total + item.size, 0) > limit)
      throw new Error(`Attachments exceed the ${limit / 1024 / 1024} MiB message limit`);
    if (new Set(metadata.map(({ clientId }) => clientId)).size !== metadata.length)
      throw new Error("duplicate attachment clientId");
    // The phone may never have seen or used its first tickets. The same input
    // gets new ones for the same files until any of them has been claimed or queued.
    // A resumable batch finds them from a new connection too, and keeps their bytes.
    const previous = [...this.uploads.values()].filter(
      (record) =>
        sameMessage(record, { deviceId, owner }) &&
        (record.queued || (resumable && record.spool) || sameInput(record.owner!, owner)),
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
    this.assertCapacity({ deviceId, owner }, metadata, previous, resumable);
    return this.replace(deviceId, metadata, previous, { owner: { ...owner }, resumable });
  }

  /** Whether a phone message to this Session still has files here. */
  holdsInput(deviceId: string, sessionId: string): boolean {
    return [...this.uploads.values()].some(
      (record) =>
        record.deviceId === deviceId &&
        record.owner?.sessionId === sessionId &&
        record.expiresAt > this.now(),
    );
  }

  /** Each old ticket stops working here. A resumable file moves on to its new ticket. */
  private replace(
    deviceId: string,
    metadata: MobileAttachmentSummary[],
    previous: UploadRecord[],
    binding: { owner?: MobileWorkUploadOwner; roomInput?: RoomInput; resumable: boolean },
  ) {
    const kept = new Map<string, ResumableSpool>();
    for (const record of previous) {
      if (!binding.resumable || !record.spool) {
        void this.expire(record.uploadId, record);
        continue;
      }
      kept.set(record.clientId, record.spool);
      this.uploads.delete(record.uploadId);
      this.activeTransfers.get(record.uploadId)?.controller.abort(new Error("upload moved on"));
    }
    return metadata.map((item) => this.issue(deviceId, item, binding, kept.get(item.clientId)));
  }

  private validateMetadata(
    deviceId: string,
    metadata: MobileAttachmentSummary,
    resumable: boolean,
  ) {
    const mime = normalizedContentType(metadata.mime);
    if (!deviceId.trim()) throw new Error("authenticated device is required");
    if (!metadata.clientId?.trim()) throw new Error("attachment clientId is required");
    if (!metadata.name?.trim()) throw new Error("attachment name is required");
    if (!validMobileUpload(mime, metadata.size, resumable))
      throw new Error("attachment MIME or size is outside the allowed range");
    return { clientId: metadata.clientId, name: metadata.name, mime, size: metadata.size };
  }

  private assertCapacity(
    message: Message,
    added: MobileAttachmentSummary[],
    replaced: UploadRecord[],
    resumable: boolean,
  ): void {
    let held = [...this.uploads.values()].filter(
      (record) => record.deviceId === message.deviceId && !replaced.includes(record),
    );
    const full = () =>
      held.length + added.length > MAX_MOBILE_UPLOAD_TICKETS_PER_DEVICE ||
      bytes(held) + bytes(added) > MAX_MOBILE_UPLOAD_BYTES_PER_DEVICE;
    const released: UploadRecord[] = [];
    while (full()) {
      const paused = this.oldestPaused(held, message);
      if (!paused.length) break;
      released.push(...paused);
      held = held.filter((record) => !paused.includes(record));
    }
    if (held.length + added.length > MAX_MOBILE_UPLOAD_TICKETS_PER_DEVICE)
      throw new Error("too many pending attachment uploads for this device");
    if (bytes(held) + bytes(added) > MAX_MOBILE_UPLOAD_BYTES_PER_DEVICE)
      throw new Error("files of earlier messages from this device still wait on the computer");
    if (resumable) {
      // Files that continue are already counted in what is outstanding.
      const continued = new Set(
        replaced.flatMap(({ spool, clientId }) => (spool ? [clientId] : [])),
      );
      const fresh = added.filter(({ clientId }) => !continued.has(clientId));
      this.assertSpace(message, bytes(fresh), released);
    }
    for (const record of released) void this.expire(record.uploadId, record);
  }

  /**
   * The files of the message whose upload has rested longest. They go
   * together: a message cannot continue with only some of its files.
   */
  private oldestPaused(held: UploadRecord[], message: Message): UploadRecord[] {
    const now = this.now();
    const groups = held
      .filter((record) => record.spool && !sameMessage(record, message))
      .map((first) => held.filter((record) => record === first || sameMessage(record, first)))
      .filter(
        (files) =>
          files.every(
            (record) =>
              record.spool &&
              record.status !== "claimed" &&
              record.claimAttempts === 0 &&
              !record.queued &&
              !record.retained &&
              !this.activeTransfers.has(record.uploadId),
          ) &&
          (files.some(({ status }) => status !== "ready") ||
            files.every(
              ({ expiresAt }) => expiresAt - RESUMABLE_UPLOAD_IDLE_MS + SUBMIT_GRACE_MS <= now,
            )),
      );
    const rested = (files: UploadRecord[]) => Math.max(...files.map(({ expiresAt }) => expiresAt));
    return groups.sort((a, b) => rested(a) - rested(b))[0] ?? [];
  }

  /**
   * Room for what every resumable upload still sends, plus its later copy in
   * the workspace. A message that also fits the path without resume needs room
   * only for itself: a phone that cannot resume would not be refused it.
   */
  private assertSpace(
    message: Message | UploadRecord,
    added = 0,
    released: UploadRecord[] = [],
  ): void {
    const free = this.opts.freeBytes ? this.opts.freeBytes() : freeDiskBytes(this.opts.rootDir);
    const spools = [...this.uploads.values()].filter(
      (record) => record.spool && !released.includes(record),
    );
    const own = spools.filter((record) => record === message || sameMessage(record, message));
    const missing = (records: UploadRecord[]) =>
      records.reduce((total, { spool }) => total + spool!.size - spool!.received, 0);
    if (bytes(own) + added <= MAX_MOBILE_ATTACHMENT_TOTAL_BYTES)
      assertDiskSpace(free, missing(own) + added, MOBILE_UPLOAD_DISK_MARGIN_BYTES);
    else assertDiskSpace(free, missing(spools) + bytes(spools) + 2 * added);
  }

  /** New bytes keep every file of the message alive, up to its hard limit. */
  private touch(active: UploadRecord): void {
    for (const record of this.uploads.values())
      if (record.spool && (record === active || sameMessage(record, active)))
        record.expiresAt = Math.max(
          record.expiresAt,
          Math.min(
            this.now() + RESUMABLE_UPLOAD_IDLE_MS,
            record.spool.createdAt + RESUMABLE_UPLOAD_MAX_MS,
          ),
        );
  }

  private issue(
    deviceId: string,
    metadata: MobileAttachmentSummary,
    {
      owner,
      roomInput,
      resumable,
    }: { owner?: MobileWorkUploadOwner; roomInput?: RoomInput; resumable: boolean },
    kept?: ResumableSpool,
  ) {
    const uploadId = randomBytes(24).toString("base64url");
    const now = this.now();
    const partPath = kept?.partPath ?? join(this.opts.rootDir, `${uploadId}.part`);
    const finalPath = kept?.finalPath ?? join(this.opts.rootDir, `${uploadId}.upload`);
    const spool = resumable
      ? (kept ?? new ResumableSpool(partPath, finalPath, metadata.size, now))
      : undefined;
    const expiresAt = spool
      ? Math.min(now + RESUMABLE_UPLOAD_IDLE_MS, spool.createdAt + RESUMABLE_UPLOAD_MAX_MS)
      : now + this.uploadTtlMs;
    // Only the server-generated ticket chooses filenames. Request IDs are lookup keys.
    this.uploads.set(uploadId, {
      ...metadata,
      partPath,
      finalPath,
      spool,
      sha256: spool?.sha256,
      owner,
      roomInput: roomInput && { ...roomInput },
      uploadId,
      deviceId,
      expiresAt,
      status: spool?.sha256 ? "ready" : "pending",
      claimAttempts: 0,
    });
    return {
      clientId: metadata.clientId,
      uploadId,
      putUrl: `/api/mobile/uploads/${uploadId}`,
      expiresAt,
      ...(spool && { receivedBytes: spool.received }),
    };
  }

  async acceptPut(
    uploadId: string,
    req: IncomingMessage,
    res: ServerResponse,
    accessDeviceId?: string,
  ): Promise<void> {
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
    if (
      !record ||
      (accessDeviceId !== undefined && accessDeviceId !== record.deviceId) ||
      record.expiresAt <= this.now() ||
      // Files kept for a device whose grant ran out wait unusable for its return.
      this.revokedDevices.has(record.deviceId)
    ) {
      if (record && record.expiresAt <= this.now()) await this.expire(uploadId, record);
      reply(res, 404, "upload ticket not found or expired");
      return;
    }
    if (record.spool) return this.acceptChunk(record, record.spool, req, res);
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

  /**
   * One request of a resumable upload: a chunk, the question what arrived
   * (`bytes *`), the final check (the same with the file's hash) or DELETE
   * to give the file up. Chunks can be repeated: a wrong position is answered
   * with the confirmed one and changes nothing.
   */
  private async acceptChunk(
    record: UploadRecord,
    spool: ResumableSpool,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const { uploadId } = record;
    const refuse = (status: number, message: string) => {
      reply(res, status, message);
      req.resume();
    };
    const progress = (status: number) => {
      if (!res.destroyed && !res.headersSent && !res.writableEnded) {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ received: spool.received, complete: !!spool.sha256 }));
      }
      req.resume();
    };
    /** The computer already took it for a message, so the phone cannot drop it here. */
    const sent = () => record.status === "claimed" || record.queued || record.retained;
    const SENT = "upload belongs to a sent message";
    if (req.method === "DELETE") {
      if (sent()) return refuse(409, SENT);
      await this.expire(uploadId, record);
      return refuse(204, "");
    }
    if (req.method !== "PUT") return refuse(405, "method not allowed");
    if (normalizedContentType(req.headers["content-type"]) !== record.mime)
      return refuse(415, "content type does not match ticket");
    const range = parseUploadRange(req.headers["content-range"]);
    if (!range || range.total !== spool.size) return refuse(400, "content range is invalid");
    const { start, end } = range;
    const declared = req.headers["content-length"];
    if (start !== undefined && declared !== undefined && Number(declared) !== end! - start)
      return refuse(400, "content length does not match the chunk");
    const sha256 = req.headers["x-content-sha256"];

    // A phone repeats a request only after giving up the earlier one.
    this.activeTransfers.get(uploadId)?.controller.abort(new Error("upload request replaced"));
    const controller = new AbortController();
    controller.signal.addEventListener("abort", () => req.destroy(), { once: true });
    const done = spool.run(async () => {
      const usable = () =>
        !controller.signal.aborted &&
        this.uploads.get(uploadId) === record &&
        !this.revokedDevices.has(record.deviceId);
      if (!usable()) throw new UploadRefusal(404, "upload ticket was revoked or expired");
      if (start !== undefined && !spool.sha256) {
        await this.ensurePrivateRoot();
        this.assertSpace(record);
        let idle: ReturnType<typeof setTimeout> | undefined;
        const arm = () => {
          clearTimeout(idle);
          idle = setTimeout(() => controller.abort(new Error("upload stalled")), CHUNK_IDLE_MS);
          idle.unref?.();
        };
        arm();
        try {
          await spool.append(range, req.iterator({ destroyOnReturn: false }), () => {
            arm();
            this.touch(record);
          });
        } finally {
          clearTimeout(idle);
        }
      } else if (typeof sha256 === "string") await spool.finish(sha256);
      if (!usable()) throw new UploadRefusal(404, "upload ticket was revoked or expired");
      if (spool.sha256 && record.status === "pending") {
        record.status = "ready";
        record.sha256 = spool.sha256;
      }
    });
    const active = { controller, done: done.catch(() => undefined) };
    this.activeTransfers.set(uploadId, active);
    try {
      await done;
      progress(200);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const status = error instanceof UploadRefusal ? error.status : undefined;
      if (status === 422 && sent()) return refuse(409, SENT);
      if (status === 422 && this.uploads.get(uploadId) === record) {
        this.uploads.delete(uploadId);
        await spool.remove().catch(() => undefined);
      }
      if (status === 409) progress(409);
      else if (code === "ENOSPC" || code === "EDQUOT") refuse(507, NO_UPLOAD_SPACE);
      else refuse(status ?? 500, status ? (error as Error).message : "upload failed");
    } finally {
      if (this.activeTransfers.get(uploadId) === active) this.activeTransfers.delete(uploadId);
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
    if (record.queued) this.keepQueued(record, record.claimAttempts + 1);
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
    record.retained = true;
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
    try {
      for (const record of held) this.keepQueued(record);
    } catch {
      return false;
    }
    return true;
  }

  /**
   * A cancelled message no longer owns its files. An active claim belongs
   * to the submitting request until it finalizes or releases them.
   */
  async followQueue(
    deviceId: string,
    session: QueueSession,
    uploads: QueuedUploads,
    version = 0,
  ): Promise<void> {
    const removals: Promise<void>[] = [];
    for (const record of this.queuedRecords(deviceId, session)) {
      if (record.status !== "ready" || !record.queued) continue;
      if (record.queuedVersion !== undefined && record.queuedVersion > version) continue;
      if (uploads.get(record.uploadId) === record.owner!.inputId) {
        record.queuedVersion = version;
        this.keepQueued(record);
      } else if (record.queuedVersion !== undefined) {
        // A read can race the original enqueue, before the Host has even seen it.
        removals.push(this.expire(record.uploadId, record));
      }
    }
    await Promise.all(removals);
  }

  private keepQueued(record: UploadRecord, claimAttempts = record.claimAttempts): void {
    if (!record.owner || !record.sha256) throw Error("Incomplete queued attachment");
    // A queue read is frequent. Only renew near expiry or when a claim is made.
    if (
      record.queued &&
      claimAttempts === record.claimAttempts &&
      record.expiresAt > this.now() + SENT_ATTACHMENT_TTL_MS / 2
    )
      return;
    const expiresAt = this.now() + SENT_ATTACHMENT_TTL_MS;
    record.finalPath = saveQueuedUpload(this.opts.rootDir, record.finalPath, {
      ...record,
      owner: record.owner,
      sha256: record.sha256,
      expiresAt,
      claimAttempts,
    });
    record.queued = true;
    record.expiresAt = expiresAt;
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
      await this.cleanupRecordFiles(record);
      return;
    }
    record.status = "ready";
  }

  /** Finalize a successful turn; only the active claim owner may consume it. */
  async finalize(deviceId: string, uploadId: string, claimId: string): Promise<void> {
    const record = this.assertClaimOwner(deviceId, uploadId, claimId);
    this.uploads.delete(uploadId);
    await this.cleanupRecordFiles(record);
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
   * `returning`: the grant ran out while the phone was away. The Host still
   * holds its queued messages, so their files wait, unusable, for its return,
   * and so do uploads it can resume.
   */
  revokeDevice(deviceId: string, returning = false): Promise<void> {
    const previous = this.revokedDevices.get(deviceId);
    const records = [...this.uploads].filter(
      ([, record]) =>
        record.deviceId === deviceId &&
        record.status !== "claimed" &&
        !(returning && (record.queued || record.spool)),
    );
    for (const [uploadId, record] of this.uploads)
      if (returning && record.spool && record.deviceId === deviceId)
        this.activeTransfers.get(uploadId)?.controller.abort(new Error("upload device is away"));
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

  /** Abort transfers and discard transient tickets. The Host still owns queued files. */
  async cancelActiveTransfers(): Promise<void> {
    await this.ready();
    const records = [...this.uploads.entries()].filter(
      ([, record]) => !record.queued || record.status !== "ready" || record.expiresAt <= this.now(),
    );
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
      this.uploads.clear();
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
    if (record.queued) {
      const removals = [record.finalPath + ".json", record.finalPath].map((path) =>
        rm(path, { force: true }),
      );
      if (strict) await awaitCleanup(removals);
      else await Promise.allSettled(removals);
      await rmdir(dirname(record.finalPath)).catch(() => {});
      return;
    }
    const removals = record.spool
      ? [record.spool.remove()]
      : [rm(record.partPath, { force: true }), rm(record.finalPath, { force: true })];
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
    // A resumed file keeps the name its first ticket gave it.
    const kept = new Set(
      [...this.uploads.values()].flatMap(({ partPath, finalPath }) => [
        basename(partPath),
        basename(finalPath),
      ]),
    );
    await Promise.allSettled(
      entries.map(async (entry) => {
        if (!entry.isFile()) return;
        const match = /^([A-Za-z0-9_-]+)\.(part|upload)$/.exec(entry.name);
        if (!match || activeIds.has(match[1]!) || kept.has(entry.name)) return;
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
