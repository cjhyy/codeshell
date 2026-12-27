/** Process marks that are kept in files, or looked at again and again. */
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import {
  currentProcessMark,
  parseProcessMark,
  processMarkStatus,
  type ProcessMark,
  type ProcessMarkStatus,
} from "./process-identity.js";

const MAX_MARKER_BYTES = 1024;
const PROOF_LASTS_MS = 30_000;
const MAX_PROOFS = 256;
const proofs = new Map<string, { status: ProcessMarkStatus; at: number }>();

/** Leaves this process's mark in a new file. */
export function writeProcessMarker(file: string): void {
  writeFileSync(file, JSON.stringify(currentProcessMark()), { flag: "wx", mode: 0o600 });
}

/**
 * The mark in `file`, whose name carries `pid`. Older versions left the file
 * empty; the time it was written then dates the pid. Throws once it is gone.
 */
export function readProcessMarker(file: string, pid: number): ProcessMark {
  const { size, mtimeMs } = lstatSync(file);
  let saved: unknown;
  try {
    if (size <= MAX_MARKER_BYTES) saved = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
  }
  const mark = parseProcessMark(saved, mtimeMs);
  return mark?.pid === pid ? mark : { pid, at: mtimeMs };
}

function pidInUse(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * `processMarkStatus` for a lock polled every second or a list drawn on every
 * change. Finding out whose process a pid is starts `ps` on macOS. A writer
 * that ended stays ended, and one proven running keeps its pid until it ends,
 * so for a while a look at the pid is enough. Then the full check repeats, in
 * case it ended and its number was taken between two looks.
 */
export function cachedProcessMarkStatus(mark: ProcessMark): ProcessMarkStatus {
  const key = `${mark.pid}/${mark.start ?? mark.at}`;
  const now = performance.now();
  const proof = proofs.get(key);
  if (proof?.status === "dead") return "dead";
  if (proof && now - proof.at < PROOF_LASTS_MS && pidInUse(mark.pid)) return "alive";
  const status = processMarkStatus(mark);
  proofs.delete(key);
  if (status !== "unknown") {
    if (proofs.size >= MAX_PROOFS) proofs.delete(proofs.keys().next().value!);
    proofs.set(key, { status, at: now });
  }
  return status;
}
