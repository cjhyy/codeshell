/** Evidence-preserving repair of an exclusively locked, proved unpublished tail. */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  writeSync,
  type Stats,
} from "node:fs";
import { basename, join } from "node:path";
import { logger } from "../logging/logger.js";
import { stampOutputDescriptor as stamp } from "./output-journal-file-stamp.js";
import type { sessionLocation } from "./output-journal-location.js";
import {
  invalid,
  isDiskFullError,
  type OutputFile,
  type Position,
} from "./output-journal-records.js";

/** Any pending receipt is a barrier, including malformed files and symlinks. */
export function isOutputJournalRepairPending(directory: string): boolean {
  try {
    lstatSync(join(directory, "output-journal-repair-pending.json"));
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw cause;
  }
}

function writeAll(fd: number, data: Buffer, position: number): void {
  let offset = 0;
  while (offset < data.length) {
    const count = writeSync(fd, data, offset, data.length - offset, position + offset);
    if (!count) throw new Error("Output repair evidence write made no progress");
    offset += count;
  }
}
function syncDirectory(directory: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(directory, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether a repair cut bytes off right after the record with `hash`. The receipt
 * outlives a repair that stopped before its caller recorded what was lost.
 */
export function wasOutputTailCutAfter(directory: string, hash: string): boolean {
  return readdirSync(directory)
    .filter((name) => /^\.output-repair-[0-9a-f-]{36}\.json$/.test(name))
    .some((name) => {
      try {
        const file = join(directory, name);
        if (!lstatSync(file).isFile()) return false;
        const receipt = JSON.parse(readFileSync(file, "utf8")) as {
          published?: { hash?: unknown };
        };
        return receipt.published?.hash === hash;
      } catch {
        // A receipt cut short belongs to a repair that never reached the journal.
        return false;
      }
    });
}

/** Each repair keeps one interrupted write, for diagnosis only. */
const KEPT_REPAIRS = 4;
const repairFiles = (id: string) =>
  [`.output-repair-${id}.evidence.jsonl`, `.output-repair-${id}.json`] as const;
function removeRepair(directory: string, id: string): void {
  for (const name of repairFiles(id))
    try {
      rmSync(join(directory, name), { force: true });
    } catch {
      // The repair itself is what succeeds or fails, not its housekeeping.
    }
}
function removeOlderRepairs(directory: string, current: string): void {
  try {
    const repairs = new Map<string, number>();
    for (const name of readdirSync(directory)) {
      const id = /^\.output-repair-([0-9a-f-]{36})\.(evidence\.jsonl|json)$/.exec(name)?.[1];
      if (!id || id === current) continue;
      const { mtimeMs } = lstatSync(join(directory, name));
      repairs.set(id, Math.max(repairs.get(id) ?? 0, mtimeMs));
    }
    const newest = [...repairs].sort((a, b) => b[1] - a[1]);
    for (const [id] of newest.slice(KEPT_REPAIRS - 1)) removeRepair(directory, id);
  } catch {
    // The next repair tries again.
  }
}

interface PublishedOutput {
  identity: string;
  sequence: number;
  offset: number;
  hash: string;
  logicalOffset?: number;
}
/** Make the tail (unless there is no room for it) and its receipt durable. */
function keepTail(
  journal: number,
  before: Stats,
  directory: string,
  id: string,
  published: PublishedOutput,
  copy: boolean,
): void {
  const [evidence, receipt] = repairFiles(id);
  const flags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const bytes = before.size - published.offset;
  let sha256: string | undefined;
  let target: number | undefined;
  try {
    if (copy) {
      const digest = createHash("sha256");
      const buffer = Buffer.allocUnsafe(64 * 1024);
      target = openSync(join(directory, evidence), flags, 0o600);
      for (let offset = 0; offset < bytes; ) {
        const length = Math.min(buffer.length, bytes - offset);
        const count = readSync(journal, buffer, 0, length, published.offset + offset);
        if (!count) throw new Error("Output repair source changed");
        const chunk = buffer.subarray(0, count);
        digest.update(chunk);
        writeAll(target, chunk, offset);
        offset += count;
      }
      fsyncSync(target);
      closeSync(target);
      target = undefined;
      sha256 = digest.digest("hex");
    }
    target = openSync(join(directory, receipt), flags, 0o600);
    const { dev, ino } = before;
    writeAll(
      target,
      Buffer.from(
        JSON.stringify({
          version: 2,
          reason: "unpublished-final-tail",
          ...(copy ? { evidence, sha256 } : {}),
          bytes,
          originalInode: { dev, ino },
          published,
        }) + "\n",
      ),
      0,
    );
    fsyncSync(target);
  } finally {
    if (target !== undefined) closeSync(target);
  }
  syncDirectory(directory);
}

function cutTail(
  journal: number,
  file: string,
  directory: string,
  published: PublishedOutput,
  receiptRequired: boolean,
  assertLease?: () => void,
): void {
  const before = fstatSync(journal);
  const originalStamp = stamp(journal);
  if (before.size <= published.offset) throw new Error("Invalid output repair boundary");
  const id = randomUUID();
  let truncating = false;
  try {
    for (const copy of [true, false])
      try {
        keepTail(journal, before, directory, id, published, copy);
        break;
      } catch (error) {
        // Whatever fitted would only fill the disk further.
        removeRepair(directory, id);
        if (!isDiskFullError(error) || (!copy && receiptRequired)) throw error;
        logger.warn("output_journal.repair_evidence_dropped", {
          sessionId: basename(directory),
          part: copy ? "evidence" : "receipt",
          bytes: before.size - published.offset,
        });
      }
    const named = lstatSync(file);
    if (
      stamp(journal) !== originalStamp ||
      named.isSymbolicLink() ||
      named.dev !== before.dev ||
      named.ino !== before.ino
    )
      throw new Error("Output repair source was replaced");
    assertLease?.();
    truncating = true;
    ftruncateSync(journal, published.offset);
    fsyncSync(journal);
  } finally {
    // Before the cut the journal still holds everything its copy does. Keeping
    // one per attempt would refill a full disk.
    if (!truncating) removeRepair(directory, id);
  }
  removeOlderRepairs(directory, id);
}

/**
 * Cut everything after `through`, keeping the piece beside it as evidence. The
 * caller holds state.json.lock and has proved the prefix against this file.
 * That proof alone permits the cut, so a disk too full for the evidence does
 * not prevent it. `receiptRequired`: refuse rather than cut without a receipt,
 * for a caller whose failure is later judged by it (wasOutputTailCutAfter).
 */
export function repairUncommittedOutputTail(
  output: OutputFile,
  { file, directory }: Pick<ReturnType<typeof sessionLocation>, "file" | "directory">,
  identity: string,
  { sequence, offset, hash }: Position,
  receiptRequired: boolean,
  assertLease?: () => void,
): void {
  const published = { identity, sequence, offset, hash };
  if (typeof output === "number")
    return cutTail(output, file, directory, published, receiptRequired, assertLease);
  const { fd, start } = output.active();
  const segment = join(directory, output.manifest.segments.at(-1)!.name);
  try {
    if (offset < start.offset) invalid("Output repair would cross a sealed segment");
    const local = { ...published, offset: offset - start.offset, logicalOffset: offset };
    cutTail(fd, segment, directory, local, receiptRequired, assertLease);
  } finally {
    output.release(segment, fd);
  }
}
