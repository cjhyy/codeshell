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
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
function occupied(error: unknown) {
  return ["ENOTEMPTY", "EEXIST", "EPERM", "EACCES"].includes(
    (error as NodeJS.ErrnoException).code ?? "",
  );
}

function markerIn(directory: string): { name: string; live: boolean } | undefined {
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
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH")
        return { name: first.name, live: false };
      // A permission boundary is not proof of a dead process.
    }
    return { name: first.name, live: true };
  } finally {
    entries.closeSync();
  }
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
 * so two concurrent reclaimers can never remove the next owner's marker. */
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
    return markerIn(this.directory)?.live === true;
  }

  acquire(): boolean {
    if (this.marker) return this.current();
    const previous = markerIn(this.directory);
    if (previous?.live) return false;
    if (previous) {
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
      writeFileSync(source, "", { flag: "wx", mode: 0o600 });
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
