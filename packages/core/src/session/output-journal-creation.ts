/** A Session's first journal, until its state admits the published watermark. */
import { closeSync, constants, fstatSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { readDescriptorInto } from "../utils/bounded-file.js";
import { OUTPUT_SEGMENTS } from "./output-journal-backup-format.js";
import { unadmittedOutputSequence } from "./output-journal-head.js";
import { openRegular, readHeader, type sessionLocation } from "./output-journal-location.js";
import { MAX_RECORD_BYTES } from "./output-journal-records.js";
import { HISTORY_ARCHIVE_NAME } from "./output-journal-storage.js";

/** Whether nothing follows the first line, which may itself be cut short. */
function holdsNoRecord(fd: number): boolean {
  const { size } = fstatSync(fd);
  if (size > MAX_RECORD_BYTES) return false;
  const data = Buffer.alloc(size);
  if (readDescriptorInto(fd, data, 0) !== size) return false;
  const newline = data.indexOf(0x0a);
  return newline < 0 || newline === size - 1;
}

/**
 * Whether this Session provably never published output: it has no journal, or
 * its first writer stopped before the state admitted a watermark. That writer
 * pins the identity of a durable header, creates the watermark file, admits it
 * and only then writes a record. So it leaves a header at most, and a watermark
 * that names no record. Anything beyond that is published output, or evidence
 * that some was lost.
 */
export function neverPublishedOutput(location: ReturnType<typeof sessionLocation>): boolean {
  const { state, directory, file } = location;
  // Even a malformed pin or a dangling sidecar link rules out an unpublished Session.
  if (
    Object.hasOwn(state, "outputJournalBinding") ||
    Object.hasOwn(state, "outputJournalHead") ||
    Object.hasOwn(state, "outputJournalStorage") ||
    [OUTPUT_SEGMENTS, HISTORY_ARCHIVE_NAME].some((name) =>
      lstatSync(join(directory, name), { throwIfNoEntry: false }),
    )
  )
    return false;
  const pinned = state.outputJournalIdentity !== undefined;
  const claimed = unadmittedOutputSequence(directory);
  if (claimed !== undefined && (claimed > 0 || !pinned)) return false;
  let fd: number;
  try {
    fd = openRegular(file, constants.O_RDONLY);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return !pinned;
  }
  try {
    if (!holdsNoRecord(fd)) return false;
    // An older format has no watermark to wait for: its header alone is complete.
    return !pinned || readHeader(fd, location).header.durableHead === 1;
  } catch {
    // The ordinary read reports what is wrong with this header.
    return false;
  } finally {
    closeSync(fd);
  }
}
