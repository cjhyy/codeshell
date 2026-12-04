import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";
import { open, lstat } from "node:fs/promises";
import type { TranscriptEvent } from "../types.js";

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 4;
const MAX_EVENTS_PER_FILE = 50_000;
const MAX_BACKGROUND_APPEND = 256 * 1024;
// Two writes on coarse filesystems can share a timestamp. A matching stamp
// is reusable only if the original inspection already saw a settled file.
const SETTLE_MS = 2_000;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function stamp(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function settled(stat: BigIntStats): boolean {
  const cutoff = BigInt(Date.now() - SETTLE_MS) * 1_000_000n;
  return stat.ino !== 0n && stat.mtimeNs < cutoff && stat.ctimeNs < cutoff;
}

export function parseTranscriptLines(content: string): TranscriptEvent[] {
  const events: TranscriptEvent[] = [];
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as TranscriptEvent);
    } catch {
      /* Skip malformed lines. */
    }
  }
  return events;
}

interface Snapshot {
  stamp?: string;
  bytes: Buffer;
  events: TranscriptEvent[];
  timer?: ReturnType<typeof setTimeout>;
}

/** One SessionManager's bounded, read-only disk replay. Only Transcript owns
 * the returned templates and always detaches them before exposing any events. */
export class TranscriptRunCache {
  private readonly entries = new Map<string, Snapshot>();
  private totalBytes = 0;

  read(path: string): readonly TranscriptEvent[] | undefined {
    let fd: number | undefined;
    try {
      fd = openSync(path, READ_FLAGS);
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.size > BigInt(MAX_FILE_BYTES)) return;
      const key = stamp(before);
      if (stamp(lstatSync(path, { bigint: true })) !== key) return;
      const stable = settled(before);
      const old = this.entries.get(path);
      if (stable && old?.stamp === key) {
        this.entries.delete(path);
        this.entries.set(path, old);
        return old.events;
      }
      const bytes = Buffer.allocUnsafe(Number(before.size));
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!count) return;
        offset += count;
      }
      if (
        stamp(fstatSync(fd, { bigint: true })) !== key ||
        stamp(lstatSync(path, { bigint: true })) !== key
      )
        return;
      return this.remember(path, bytes, stable ? key : undefined);
    } catch {
      // Unsupported files and read errors retain the full loader's existing behavior.
      return;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  /** Called once after a native run settles. Checking bytes after quiet prepares
   * the next turn without trusting this process to have been the only writer. */
  prepareNextRun(path: string): void {
    const snapshot = this.entries.get(path);
    if (!snapshot) return;
    clearTimeout(snapshot.timer);
    snapshot.timer = setTimeout(() => {
      void this.refresh(path, snapshot).catch(() => {});
    }, SETTLE_MS + 100);
    snapshot.timer.unref();
  }

  private async refresh(path: string, old: Snapshot): Promise<void> {
    if (this.entries.get(path) !== old) return;
    const file = await open(path, READ_FLAGS);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.size > BigInt(MAX_FILE_BYTES) || !settled(before)) return;
      const key = stamp(before);
      if (
        key === old.stamp ||
        before.size - BigInt(old.bytes.length) > BigInt(MAX_BACKGROUND_APPEND)
      )
        return;
      const bytes = Buffer.allocUnsafe(Number(before.size));
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) return;
        offset += bytesRead;
      }
      if (
        this.entries.get(path) !== old ||
        stamp(await file.stat({ bigint: true })) !== key ||
        stamp(await lstat(path, { bigint: true })) !== key
      )
        return;
      // Unknown rewrites stay on the normal read path. Background preparation
      // only decodes additions to a byte-for-byte verified prefix.
      if (!this.hasPrefix(bytes, old)) return;
      this.remember(path, bytes, key);
    } finally {
      await file.close();
    }
  }

  private hasPrefix(bytes: Buffer, old: Snapshot): boolean {
    return (
      bytes.length >= old.bytes.length &&
      (old.bytes.length === 0 || old.bytes.at(-1) === 10) &&
      bytes.subarray(0, old.bytes.length).equals(old.bytes)
    );
  }

  private remember(path: string, bytes: Buffer, stableStamp?: string): TranscriptEvent[] {
    const old = this.entries.get(path);
    const events =
      old && this.hasPrefix(bytes, old)
        ? old.events.concat(parseTranscriptLines(bytes.toString("utf8", old.bytes.length)))
        : parseTranscriptLines(bytes.toString("utf8"));
    this.forget(path);
    if (events.length > MAX_EVENTS_PER_FILE) return events;
    while (this.entries.size >= MAX_ENTRIES || this.totalBytes + bytes.length > MAX_TOTAL_BYTES)
      this.forget(this.entries.keys().next().value!);
    this.entries.set(path, { bytes, events, stamp: stableStamp });
    this.totalBytes += bytes.length;
    return events;
  }

  private forget(path: string): void {
    const snapshot = this.entries.get(path);
    if (!snapshot) return;
    clearTimeout(snapshot.timer);
    this.entries.delete(path);
    this.totalBytes -= snapshot.bytes.length;
  }
}
