/**
 * RingFile — a bounded, wrap-around output sink for a background shell's
 * stdout/stderr (design §6 "落盘 8MB 环绕覆盖").
 *
 * Semantics: the logical stream is unbounded, but only the **last N bytes**
 * are retained. When the stream exceeds the cap, the oldest bytes are
 * dropped (`didWrap()` flips true). A dev server's startup banner is
 * disposable; the recent tail is what the agent/user wants.
 *
 * Implementation: a list of in-memory tail blocks is authoritative (so `readAll`
 * and the manager's offset math never touch disk), mirrored to a file so a
 * user can `tail`/open it with external tools. The disk mirror is
 * best-effort — if the path is unwritable the in-memory buffer still works
 * and the manager degrades to memory-only (design §7).
 *
 * Append to the mirror up to twice the window size, then compact it to the
 * retained tail. Closing also trims it. Readers of a live file take its tail.
 */

import {
  openSync,
  writeSync,
  readSync,
  ftruncateSync,
  closeSync,
  fsyncSync,
  fstatSync,
  existsSync,
} from "node:fs";

export class RingFile {
  private readonly blocks: Buffer[] = [];
  private retained = 0;
  private diskBytes = 0;
  private wrapped = false;
  private fd: number | null = null;
  private diskOk = true;
  private readonlyMode = false;
  /** Total bytes ever written to the logical stream (monotonic, NOT capped).
   *  The retained window is the last `min(total, cap)` of these. Readers track
   *  an ABSOLUTE position in this stream so incremental reads survive
   *  wraparound (a window-relative offset would silently skip new data once
   *  the window starts sliding). */
  private total = 0;

  constructor(
    private readonly path: string,
    private readonly capBytes: number,
    /** Read-only: load the EXISTING file's tail into memory and never truncate
     *  or write. Used to surface a recovered orphan shell's already-captured
     *  output (the live process owns the .log in another worker). */
    readonlyExisting = false,
  ) {
    if (readonlyExisting) {
      this.readonlyMode = true;
      this.fd = null;
      try {
        if (existsSync(path)) {
          // Read only the trailing `capBytes`, not the whole file. A reader
          // never keeps more than the cap (see write()), so slurping a
          // multi-MB .log just to discard all but the tail blocks the worker's
          // event loop on startup for nothing (see memory: main sync-fs freeze).
          const rfd = openSync(path, "r");
          try {
            const size = fstatSync(rfd).size;
            const toRead = Math.min(size, capBytes);
            const start = size - toRead;
            const data = Buffer.alloc(toRead);
            if (toRead > 0) readSync(rfd, data, 0, toRead, start);
            if (toRead) this.blocks.push(data);
            this.retained = toRead;
            this.total = size; // logical stream length stays the full file size
            this.wrapped = size > capBytes;
          } finally {
            closeSync(rfd);
          }
        }
      } catch {
        /* best effort — empty buf on read failure */
      }
      return;
    }
    try {
      // 'w' — truncate/create. One file per shell, owned by this RingFile.
      this.fd = openSync(path, "w");
    } catch {
      this.diskOk = false;
      this.fd = null;
    }
  }

  /** True if the disk mirror is usable (false → memory-only degraded mode). */
  diskAvailable(): boolean {
    return this.diskOk;
  }

  write(chunk: Buffer): void {
    if (!chunk.length || this.readonlyMode) return;
    this.total += chunk.length;
    this.wrapped ||= this.total > this.capBytes;
    if (!this.capBytes) return;

    // Own the bytes and pack small writes into bounded blocks. Only the head
    // and tail can be partial, even for a stream of single-byte writes.
    let offset = Math.max(0, chunk.length - this.capBytes);
    let discard = this.retained + chunk.length - offset - this.capBytes;
    while (discard > 0) {
      const first = this.blocks[0]!;
      const count = Math.min(discard, first.length);
      if (count === first.length) this.blocks.shift();
      else this.blocks[0] = first.subarray(count);
      this.retained -= count;
      discard -= count;
    }
    while (offset < chunk.length) {
      let last = this.blocks.at(-1);
      if (!last || last.byteOffset + last.length === last.buffer.byteLength) {
        last = Buffer.allocUnsafeSlow(Math.min(64 * 1024, this.capBytes)).subarray(0, 0);
        this.blocks.push(last);
      }
      const target = Buffer.from(last.buffer, last.byteOffset);
      const count = chunk.copy(target, last.length, offset);
      this.blocks[this.blocks.length - 1] = target.subarray(0, last.length + count);
      offset += count;
      this.retained += count;
    }
    if (this.diskBytes + chunk.length > 2 * this.capBytes) this.rewriteDisk();
    else this.appendToDisk(chunk);
  }

  /** Whether any bytes have been discarded by wraparound. */
  didWrap(): boolean {
    return this.wrapped;
  }

  /** The retained tail, decoded as UTF-8. */
  readAll(): string {
    return this.sliceFrom(0).toString("utf8");
  }

  /** Current retained byte length (for the agent read offset math). */
  byteLength(): number {
    return this.retained;
  }

  /** Bytes from `offset` (within the retained window) to the end. */
  sliceFrom(offset: number): Buffer {
    const length = this.retained - Math.max(0, Math.min(Math.trunc(offset), this.retained));
    const tail = Buffer.allocUnsafe(length);
    let remaining = length;
    for (let i = this.blocks.length - 1; i >= 0 && remaining > 0; i--) {
      const block = this.blocks[i]!;
      const count = Math.min(remaining, block.length);
      remaining -= count;
      block.copy(tail, remaining, block.length - count);
    }
    return tail;
  }

  /** Total bytes ever written to the logical stream (monotonic). Readers use
   *  this as their next cursor after a read. */
  totalWritten(): number {
    return this.total;
  }

  /**
   * Bytes from an ABSOLUTE stream position to the current end. `absOffset` is
   * a value previously returned by {@link totalWritten}. If it points before
   * the retained window (the bytes were discarded by wraparound), returns the
   * whole window. If it's at/after the end, returns empty.
   */
  sliceFromAbsolute(absOffset: number): Buffer {
    return this.sliceFrom(absOffset - (this.total - this.retained));
  }

  close(): void {
    if (this.fd !== null) {
      if (this.diskBytes > this.retained) this.rewriteDisk();
      try {
        fsyncSync(this.fd);
      } catch {
        /* best-effort */
      }
      try {
        closeSync(this.fd);
      } catch {
        /* best-effort */
      }
      this.fd = null;
    }
  }

  private appendToDisk(chunk: Buffer): void {
    if (this.fd === null) return;
    try {
      let offset = 0;
      while (offset < chunk.length) {
        const count = writeSync(this.fd, chunk, offset, chunk.length - offset, this.diskBytes);
        if (!count) throw Error("Log write made no progress");
        offset += count;
        this.diskBytes += count;
      }
    } catch {
      this.diskOk = false;
    }
  }

  private rewriteDisk(): void {
    if (this.fd === null) return;
    try {
      ftruncateSync(this.fd, 0);
      this.diskBytes = 0;
      this.appendToDisk(this.sliceFrom(0));
    } catch {
      this.diskOk = false;
    }
  }
}
