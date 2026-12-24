import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { acquireLockOnPath } from "@cjhyy/code-shell-core/internal";
import {
  FOCUS_ID,
  FOCUS_LEGACY_FILE,
  FOCUS_LIMITS,
  FOCUS_LOG_FILE,
  focusLine,
  focusLogCall,
  type FocusEvent,
  type FocusLogReply,
} from "@cjhyy/code-shell-pet/browser";
import { claimBusinessCommit } from "./business-calls.js";
import {
  applyFocusEvent,
  checkFocusEdit,
  emptyFocusState,
  focusDaysView,
  FocusEditRefused,
  focusItemView,
  focusOverview,
  focusPlan,
  focusWeekView,
  parseFocusEvent,
  settleFocusRun,
  type FocusGone,
  type FocusState,
} from "./focus-log-state.js";

const LEGACY_MAX_BYTES = 1024 * 1024;
/** The old store (`.focus-v1.json`) never held more; this many still fit one import line. */
const LEGACY_MAX_ITEMS = 256;
const LEASE_FILE = ".focus-organize-lease.json";

export interface FocusLogStoreOptions {
  now?: () => number;
  newId?: () => string;
  /**
   * Cross-process lock on the log file itself; returns its release. While it
   * waits it calls `checkWait`, which throws once the call is withdrawn.
   */
  lock?: (file: string, checkWait?: () => void) => () => void;
}

type ImportEvent = Extract<FocusEvent, { kind: "import" }>;

/** Throws once Main has withdrawn the call. Claims nothing. */
function assertNotRevoked(permit: Int32Array): void {
  if (Atomics.load(permit, 0) !== 0) throw Error("Document write was revoked");
}

/** A JSON object: a stored change, even one only a newer version can read. */
function isObjectLine(line: string): boolean {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

/**
 * Lives on the storage thread. The log is only ever appended to; the state is
 * what replaying it gives. A change takes the file lock, replays whatever
 * another process appended, checks itself against that state, then appends.
 */
export class FocusLogStore {
  private readonly file: string;
  private readonly legacyFile: string;
  private readonly leaseFile: string;
  private state: FocusState = emptyFocusState();
  /** Bytes of complete lines already replayed. */
  private offset = 0;
  private bytes = 0;
  private identity = "";
  /** Some complete line is a JSON object: a change is stored, maybe by a newer version. */
  private stored = false;
  /** Set while no change is stored and the state is the old store's items. */
  private pendingImport?: ImportEvent;

  constructor(
    private readonly sessionsRoot: string,
    private readonly options: FocusLogStoreOptions = {},
  ) {
    this.file = join(sessionsRoot, FOCUS_LOG_FILE);
    this.legacyFile = join(sessionsRoot, FOCUS_LEGACY_FILE);
    this.leaseFile = join(sessionsRoot, LEASE_FILE);
  }

  /** CodeShell sessions whose folder is gone. Asks the disk at most once per session for one read. */
  private goneSessions(): FocusGone {
    const known = new Map<string, boolean>();
    return (session) => {
      if (!session.startsWith("codeshell:")) return false;
      let gone = known.get(session);
      if (gone === undefined) {
        gone = !existsSync(join(this.sessionsRoot, session.slice("codeshell:".length)));
        known.set(session, gone);
      }
      return gone;
    };
  }

  run(input: unknown, permit: Int32Array): FocusLogReply {
    const call = focusLogCall(input);
    if (call.type === "read" || (call.type === "plan" && !call.claim)) {
      this.catchUp();
      if (call.type === "plan") return focusPlan(this.state, call.now, this.bytes);
      const query = call.query;
      if (query.view === "overview") return focusOverview(this.state, this.bytes);
      if (query.view === "week") return focusWeekView(this.state, query.week);
      const gone = this.goneSessions();
      return query.view === "item"
        ? focusItemView(this.state, query.item, query.before, query.limit, gone)
        : focusDaysView(this.state, query.before, query.limit, gone);
    }
    this.ensureFile();
    const lock: NonNullable<FocusLogStoreOptions["lock"]> =
      this.options.lock ?? ((file, checkWait) => acquireLockOnPath(file, undefined, checkWait));
    // A call withdrawn while it waits stops waiting instead of holding up the thread.
    const release = lock(this.file, () => assertNotRevoked(permit));
    try {
      this.catchUp();
      // Only a call that appends seals a torn tail. A lease call reads the state
      // and writes the lease file alone, so a log that cannot be written (disk
      // full, read-only) does not hold up releasing it.
      if (
        this.bytes > this.offset &&
        (call.type === "edit" || call.type === "run" || call.type === "week")
      ) {
        // A writer died mid-line. Ending that line repairs its crash and records
        // nothing of this call, so it comes before the permit is claimed; then
        // every process reads the line the same way, and this call is checked
        // against it. A withdrawn call leaves even that to the next writer.
        assertNotRevoked(permit);
        this.endTornLine();
        this.catchUp();
      }
      if (call.type === "plan") {
        const plan = focusPlan(this.state, call.now, this.bytes);
        const now = this.now();
        const held = this.readLease();
        if (held && held.owner !== call.claim!.owner && held.until > now)
          return { ...plan, busy: true };
        claimBusinessCommit(permit);
        const temporary = `${this.leaseFile}.${randomUUID()}`;
        try {
          writeFileSync(
            temporary,
            JSON.stringify({ owner: call.claim!.owner, until: now + call.claim!.ttlMs }),
            { flag: "wx", mode: 0o600 },
          );
          renameSync(temporary, this.leaseFile);
        } catch (error) {
          try {
            unlinkSync(temporary);
          } catch {
            // The failed write or rename is the error worth reporting.
          }
          throw error;
        }
        return plan;
      }
      if (call.type === "release") {
        if (this.readLease()?.owner === call.owner) {
          claimBusinessCommit(permit);
          rmSync(this.leaseFile, { force: true });
        }
        return { status: "released" };
      }
      const base = { v: 1 as const, id: this.newId(), at: this.now() };
      if (call.type === "edit") {
        let checked: ReturnType<typeof checkFocusEdit>;
        try {
          checked = checkFocusEdit(this.state, call.edit, () => this.newId());
        } catch (error) {
          // The window shows why; nothing is stored.
          if (error instanceof FocusEditRefused) return { status: "refused", reason: error.reason };
          throw error;
        }
        if ("stale" in checked) return { status: "stale", item: checked.stale };
        this.append({ ...base, kind: "edit", edit: checked.edit }, permit);
        const item = checked.item ? this.state.items.get(checked.item) : undefined;
        return { status: "saved", ...(item ? { item: { ...item } } : {}) };
      }
      if (call.type === "week") {
        this.append({ ...base, kind: "week", ...call.week }, permit);
        return { status: "saved", report: { ...call.week, at: base.at } };
      }
      const run = settleFocusRun(this.state, call.run);
      this.append({ ...base, kind: "run", ...run }, permit);
      const items = new Set<string>();
      for (const record of run.records) if (record.item) items.add(record.item);
      return {
        status: "saved",
        records: run.records.length,
        newItems: run.newItems.length,
        items: [...items],
      };
    } finally {
      release();
    }
  }

  /** Who is organizing right now, if anyone said so and has not expired or finished. */
  private readLease(): { owner: string; until: number } | undefined {
    let fd: number;
    try {
      fd = openSync(this.leaseFile, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      return undefined;
    }
    try {
      if (fstatSync(fd).size > 1024) return undefined;
      const lease = JSON.parse(readFileSync(fd, "utf8")) as { owner?: unknown; until?: unknown };
      return typeof lease.owner === "string" && Number.isSafeInteger(lease.until)
        ? { owner: lease.owner, until: lease.until as number }
        : undefined;
    } catch {
      return undefined;
    } finally {
      closeSync(fd);
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private newId(): string {
    return this.options.newId?.() ?? randomUUID();
  }

  private reset(identity: string): void {
    this.state = emptyFocusState();
    this.offset = 0;
    this.bytes = 0;
    this.identity = identity;
    this.stored = false;
    this.pendingImport = undefined;
  }

  private ensureFile(): void {
    mkdirSync(this.sessionsRoot, { recursive: true, mode: 0o700 });
    try {
      closeSync(
        openSync(
          this.file,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        ),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }

  /** Replay every complete line appended since the last look. */
  private catchUp(): void {
    let fd: number;
    try {
      fd = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.reset("");
      this.projectLegacy();
      return;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw Error("Invalid Focus log");
      const identity = `${stat.dev}:${stat.ino}`;
      if (identity !== this.identity || stat.size < this.offset) this.reset(identity);
      // While no change is stored the view is the old store's items, projected afresh.
      if (this.pendingImport) this.reset(identity);
      this.bytes = stat.size;
      if (stat.size > this.offset) this.replay(fd, stat.size);
      if (!this.stored) this.projectLegacy();
    } finally {
      closeSync(fd);
    }
  }

  /** Apply the complete lines between the last replayed one and `size`. */
  private replay(fd: number, size: number): void {
    const buffer = Buffer.alloc(size - this.offset);
    let read = 0;
    while (read < buffer.length) {
      const count = readSync(fd, buffer, read, buffer.length - read, this.offset + read);
      if (count === 0) break;
      read += count;
    }
    // A line still being written (or torn by a crash) has no newline yet.
    const end = buffer.subarray(0, read).lastIndexOf(0x0a);
    if (end < 0) return;
    for (const line of buffer.subarray(0, end).toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      const event =
        Buffer.byteLength(line) <= FOCUS_LIMITS.lineBytes ? parseFocusEvent(line) : undefined;
      if (event) applyFocusEvent(this.state, event);
      else this.state.skipped += 1;
      // A torn or broken line stores nothing; a newer version's line does.
      if (!this.stored) this.stored = event !== undefined || isObjectLine(line);
    }
    this.offset += end + 1;
  }

  /** End the line a crashed writer left without its newline. Called with the lock held. */
  private endTornLine(): void {
    const fd = openSync(this.file, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
    try {
      writeSync(fd, "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  /** Until a change is stored, the log shows the old store's items. */
  private projectLegacy(): void {
    let fd: number;
    try {
      fd = openSync(this.legacyFile, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      return;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > LEGACY_MAX_BYTES) return;
      const body = JSON.parse(readFileSync(fd, "utf8")) as { schema?: unknown; items?: unknown };
      if (body.schema !== 1 || !Array.isArray(body.items)) return;
      const items: ImportEvent["items"] = [];
      const ids = new Set<string>();
      for (const row of body.items as unknown[]) {
        const item = row as { id?: unknown; title?: unknown; completed?: unknown } | null;
        if (typeof item?.id !== "string" || !FOCUS_ID.test(item.id) || ids.has(item.id)) continue;
        const title = focusLine(item.title, FOCUS_LIMITS.title);
        if (!title) continue;
        ids.add(item.id);
        items.push({ id: item.id, title, closed: item.completed === true });
        if (items.length === LEGACY_MAX_ITEMS) break;
      }
      if (!items.length) return;
      const event: ImportEvent = {
        v: 1,
        id: "legacy",
        at: Math.floor(stat.mtimeMs),
        kind: "import",
        items,
      };
      applyFocusEvent(this.state, event);
      this.pendingImport = event;
    } catch {
      // An unreadable old store imports nothing; it is never rewritten.
    } finally {
      closeSync(fd);
    }
  }

  /** Called with the file lock held and every line up to the end of the file replayed. */
  private append(event: FocusEvent, permit: Int32Array): void {
    const events: FocusEvent[] = this.pendingImport
      ? [{ ...this.pendingImport, id: this.newId(), at: event.at }, event]
      : [event];
    const lines = events.map((entry) => `${JSON.stringify(entry)}\n`);
    if (lines.some((line) => Buffer.byteLength(line) > FOCUS_LIMITS.lineBytes))
      throw Error("Focus change is too large");
    const data = Buffer.from(lines.join(""), "utf8");
    const fd = openSync(this.file, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      // The lock, then the replay, then any torn tail ended: the file cannot have
      // moved on since. If it has, that order broke, and appending could bury a line.
      if (`${stat.dev}:${stat.ino}` !== this.identity || stat.size !== this.offset)
        throw Error("Focus log changed while it was locked");
      claimBusinessCommit(permit);
      let written = 0;
      while (written < data.length) written += writeSync(fd, data, written, data.length - written);
      fsyncSync(fd);
      this.offset += data.length;
      this.bytes = this.offset;
    } finally {
      closeSync(fd);
    }
    if (!this.pendingImport) applyFocusEvent(this.state, event);
    else {
      // The projected items become real ones; replay both lines over a clean state.
      const identity = this.identity;
      const { offset, bytes } = this;
      const skipped = this.state.skipped;
      this.reset(identity);
      this.offset = offset;
      this.bytes = bytes;
      this.state.skipped = skipped;
      for (const entry of events) applyFocusEvent(this.state, entry);
    }
    this.stored = true;
  }
}
