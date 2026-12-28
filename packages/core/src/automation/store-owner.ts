import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  opendirSync,
  realpathSync,
  renameSync,
  rmSync,
  type Dir,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ProcessMark } from "../utils/process-identity.js";
import {
  cachedProcessMarkStatus,
  readProcessMarker,
  writeProcessMarker,
} from "../utils/process-marker.js";

/** Nobody can tell whether the process that wrote a marker is still running. */
export class CronOwnerUnverifiedError extends Error {
  constructor(readonly pid: number) {
    super(
      `Process ${pid} may already be running scheduled tasks. ` +
        "If it is not CodeShell, end it or restart the computer, then try again.",
    );
  }
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
function occupied(error: unknown) {
  return ["ENOTEMPTY", "EEXIST", "EPERM", "EACCES"].includes(
    (error as NodeJS.ErrnoException).code ?? "",
  );
}

function markerIn(directory: string): { name: string; writer: ProcessMark } | undefined {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) throw Error("Unsafe automation owner directory");
  let entries: Dir;
  try {
    entries = opendirSync(directory);
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  try {
    const first = entries.readSync();
    if (!first) return;
    const match = /^(\d{1,10})-[0-9a-f-]{36}$/.exec(first.name);
    if (!match || !first.isFile() || entries.readSync() || Number(match[1]) < 1)
      throw Error("Invalid automation owner marker");
    const writer = readProcessMarker(join(directory, first.name), Number(match[1]));
    return { name: first.name, writer };
  } catch (error) {
    // Released between the two reads.
    if (missing(error)) return;
    throw error;
  } finally {
    entries.closeSync();
  }
}

/** An unproven writer may be running, so it is never replaced; whoever asked must say why. */
function isRunning(writer: ProcessMark): boolean {
  const status = cachedProcessMarkStatus(writer);
  if (status === "unknown") throw new CronOwnerUnverifiedError(writer.pid);
  return status === "alive";
}

function removeEmpty(directory: string) {
  try {
    rmdirSync(directory);
  } catch (error) {
    if (!missing(error) && !occupied(error)) throw error;
  }
}

/** Publish an already-populated directory, as in Hub tool-job storage. A
 * suspended owner is still live. Reclaim only its unique marker after OS death,
 * so two concurrent reclaimers can never remove the next owner's marker.
 * `present` and `acquire` throw CronOwnerUnverifiedError when nothing proves
 * whether the writer of the marker is still running. */
export class CronStoreOwner {
  private readonly directory: string;
  private marker?: string;
  constructor(
    file: string,
    private readonly lost: () => void,
  ) {
    this.directory = join(realpathSync(dirname(file)), basename(file) + ".scheduler");
  }

  present(): boolean {
    const marker = markerIn(this.directory);
    return !!marker && isRunning(marker.writer);
  }

  acquire(): boolean {
    if (this.marker) return this.current();
    const previous = markerIn(this.directory);
    if (previous) {
      if (isRunning(previous.writer)) return false;
      try {
        unlinkSync(join(this.directory, previous.name));
      } catch (error) {
        if (!missing(error)) throw error;
      }
      removeEmpty(this.directory);
    }
    const name = process.pid + "-" + randomUUID();
    const staging = this.directory + "." + name;
    mkdirSync(staging, { mode: 0o700 });
    const source = join(staging, name);
    try {
      writeProcessMarker(source);
      try {
        renameSync(staging, this.directory);
      } catch (error) {
        if (!occupied(error)) throw error;
        // Windows cannot replace even an empty directory left by a process
        // that exited during release. A concurrently published claim is nonempty.
        if (markerIn(this.directory)) return false;
        removeEmpty(this.directory);
        try {
          renameSync(staging, this.directory);
        } catch (retry) {
          if (occupied(retry) && markerIn(this.directory)) return false;
          throw retry;
        }
      }
      this.marker = join(this.directory, name);
      return true;
    } finally {
      rmSync(source, { force: true });
      removeEmpty(staging);
    }
  }

  current(): boolean {
    if (!this.marker) return false;
    if (lstatSync(this.marker, { throwIfNoEntry: false })?.isFile()) return true;
    this.marker = undefined;
    this.lost();
    return false;
  }

  close() {
    if (!this.current()) return;
    unlinkSync(this.marker!);
    this.marker = undefined;
    removeEmpty(this.directory);
  }
}
