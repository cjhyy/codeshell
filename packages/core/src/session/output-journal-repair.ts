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
} from "node:fs";
import { join } from "node:path";
import { stampOutputDescriptor as stamp } from "./output-journal-file-stamp.js";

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

/** Caller holds state.json.lock and has verified head against the original inode. */
export function repairUncommittedOutputTail(
  journal: number,
  file: string,
  directory: string,
  published: {
    identity: string;
    sequence: number;
    offset: number;
    hash: string;
    logicalOffset?: number;
  },
): void {
  const before = fstatSync(journal);
  const originalStamp = stamp(journal);
  if (before.size <= published.offset || before.size > 128 * 1024 * 1024)
    throw new Error("Invalid output repair boundary");
  let evidenceBytes = before.size + 4096;
  const existing = readdirSync(directory).filter((name) => /^\.output-repair-/.test(name));
  if (existing.length > 1024) throw new Error("Output repair evidence budget exhausted");
  for (const name of existing) {
    const at = lstatSync(join(directory, name));
    if (!at.isFile() || at.isSymbolicLink()) throw new Error("Invalid output repair evidence");
    evidenceBytes += at.size;
  }
  if (evidenceBytes > 128 * 1024 * 1024) throw new Error("Output repair evidence budget exhausted");
  const id = randomUUID();
  const evidence = `.output-repair-${id}.evidence.jsonl`;
  const receipt = `.output-repair-${id}.json`;
  const flags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const digest = createHash("sha256");
  let target: number | undefined;
  let truncating = false;
  try {
    target = openSync(join(directory, evidence), flags, 0o600);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (offset < before.size) {
      const count = readSync(
        journal,
        buffer,
        0,
        Math.min(buffer.length, before.size - offset),
        offset,
      );
      if (!count) throw new Error("Output repair source changed");
      const chunk = buffer.subarray(0, count);
      digest.update(chunk);
      writeAll(target, chunk, offset);
      offset += count;
    }
    fsyncSync(target);
    closeSync(target);
    target = undefined;
    if (stamp(journal) !== originalStamp) throw new Error("Output repair source changed");
    target = openSync(join(directory, receipt), flags, 0o600);
    writeAll(
      target,
      Buffer.from(
        JSON.stringify({
          version: 1,
          reason: "unpublished-final-tail",
          evidence,
          bytes: before.size,
          sha256: digest.digest("hex"),
          originalInode: { dev: before.dev, ino: before.ino },
          published,
        }) + "\n",
      ),
      0,
    );
    fsyncSync(target);
    closeSync(target);
    target = undefined;
    // Both the entire original file and its receipt must be durable first.
    syncDirectory(directory);
    const named = lstatSync(file);
    if (
      stamp(journal) !== originalStamp ||
      named.isSymbolicLink() ||
      named.dev !== before.dev ||
      named.ino !== before.ino
    )
      throw new Error("Output repair source was replaced");
    truncating = true;
    ftruncateSync(journal, published.offset);
    fsyncSync(journal);
  } finally {
    if (target !== undefined) closeSync(target);
    // No failure before the truncate can discard original bytes, so the source
    // still holds everything a partial copy does. Keeping one per attempt would
    // refill a full disk and use up the evidence budget of the later repair.
    if (!truncating)
      for (const name of [evidence, receipt])
        try {
          rmSync(join(directory, name), { force: true });
        } catch {
          // The repair's own failure is the one to report.
        }
  }
}
