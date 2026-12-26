import { createHash } from "node:crypto";
import { statfsSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { mobileUploadNoSpace } from "@cjhyy/code-shell-core/session-v2";
import { MOBILE_UPLOAD_CHUNK_BYTES, MOBILE_UPLOAD_DISK_RESERVE_BYTES } from "./mobile-limits.js";

/** `Content-Range` of one chunk, or of a request that carries no bytes. */
export type UploadRange = { total: number; start?: number; end?: number };

export function parseUploadRange(header: unknown): UploadRange | undefined {
  const match =
    typeof header === "string" && /^bytes (?:(\d{1,15})-(\d{1,15})|\*)\/(\d{1,15})$/.exec(header);
  if (!match) return;
  const total = Number(match[3]);
  if (match[1] === undefined) return { total };
  const start = Number(match[1]);
  const end = Number(match[2]) + 1;
  return end > start && end <= total ? { total, start, end } : undefined;
}

/** A refusal the phone can act on. `status` is its HTTP answer. */
export class UploadRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const NO_UPLOAD_SPACE = "The computer does not have enough free disk space";

/** The code a refused upload request answers with, where the phone knows one. */
export function mobileUploadErrorCode(error: unknown): number | undefined {
  return error instanceof UploadRefusal && error.status === 507 ? mobileUploadNoSpace : undefined;
}

/** Free bytes for ordinary processes, or undefined where the platform cannot tell. */
export function freeDiskBytes(path: string): number | undefined {
  try {
    const { bavail, bsize } = statfsSync(path);
    return bavail * bsize;
  } catch {
    return undefined;
  }
}

/** Refuse work that would leave the computer less than its reserve. */
export function assertDiskSpace(
  free: number | undefined,
  needed: number,
  reserve = MOBILE_UPLOAD_DISK_RESERVE_BYTES,
): void {
  if (free !== undefined && free < needed + reserve) throw new UploadRefusal(507, NO_UPLOAD_SPACE);
}

/**
 * The bytes of one phone file while they arrive in chunks. It outlives a
 * ticket: the same input can continue under a new one after a reconnect.
 * Only bytes that are on disk are confirmed, and nothing is usable before
 * `finish` has matched the size and hash of the whole file.
 */
export class ResumableSpool {
  received = 0;
  /** Set once the complete file was verified. */
  sha256?: string;
  private readonly hash = createHash("sha256");
  private tail: Promise<void> = Promise.resolve();

  constructor(
    readonly partPath: string,
    readonly finalPath: string,
    readonly size: number,
    readonly createdAt: number,
  ) {}

  /** One request at a time, also across the tickets that share this file. */
  run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Every request that touched the file has ended. */
  settled(): Promise<void> {
    return this.tail;
  }

  async append(
    { start = 0, end = 0 }: UploadRange,
    body: AsyncIterable<Buffer>,
    onBytes: () => void,
  ): Promise<void> {
    if (end - start > MOBILE_UPLOAD_CHUNK_BYTES)
      throw new UploadRefusal(413, "upload chunk is too large");
    if (start !== this.received) throw new UploadRefusal(409, "upload continues elsewhere");
    // Bytes behind `received` are leftovers of a failed write and get overwritten.
    const file = await open(this.partPath, this.received ? "r+" : "w", 0o600);
    try {
      for await (const bytes of body) {
        if (this.received + bytes.length > end)
          throw new UploadRefusal(400, "received size does not match the chunk");
        for (let offset = 0; offset < bytes.length; )
          offset += (await file.write(bytes, offset, bytes.length - offset, this.received + offset))
            .bytesWritten;
        this.hash.update(bytes);
        this.received += bytes.length;
        onBytes();
      }
    } finally {
      await file.close();
    }
  }

  /** Verify the whole file and make it available under its final name. */
  async finish(sha256: string): Promise<void> {
    if (this.received !== this.size) throw new UploadRefusal(409, "upload is not complete");
    const actual = this.sha256 ?? this.hash.copy().digest("hex");
    if (actual !== sha256) throw new UploadRefusal(422, "the received file does not match");
    if (this.sha256) return;
    // An empty file never had a chunk that would have created it.
    if (!this.size) await (await open(this.partPath, "w", 0o600)).close();
    await rename(this.partPath, this.finalPath);
    this.sha256 = actual;
  }

  async remove(): Promise<void> {
    await this.settled();
    await Promise.all([rm(this.partPath, { force: true }), rm(this.finalPath, { force: true })]);
  }
}
