import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { acquireLockOnPath } from "@cjhyy/code-shell-core/internal";
import {
  FOCUS_LEGACY_FILE,
  FOCUS_LIMITS,
  FOCUS_LOG_FILE,
  focusLogCall,
  type FocusEvent,
  type FocusLogReply,
} from "../../shared/focus-log.js";
import { claimBusinessCommit } from "./business-calls.js";
import {
  applyFocusEvent,
  checkFocusEdit,
  emptyFocusState,
  focusDaysView,
  focusItemView,
  focusOverview,
  focusPlan,
  parseFocusEvent,
  settleFocusRun,
  type FocusState,
} from "./focus-log-state.js";

const LEGACY_MAX_BYTES = 1024 * 1024;
const LEASE_FILE = ".focus-organize-lease.json";

export interface FocusLogStoreOptions {
  now?: () => number;
  newId?: () => string;
  /** Cross-process lock on the log file itself; returns its release. */
  lock?: (file: string) => () => void;
}

type ImportEvent = Extract<FocusEvent, { kind: "import" }>;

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
  /** Set while the log is empty and the state is the old store's items. */
  private pendingImport?: ImportEvent;

  constructor(
    private readonly sessionsRoot: string,
    private readonly options: FocusLogStoreOptions = {},
  ) {
    this.file = join(sessionsRoot, FOCUS_LOG_FILE);
    this.legacyFile = join(sessionsRoot, FOCUS_LEGACY_FILE);
    this.leaseFile = join(sessionsRoot, LEASE_FILE);
  }

  run(input: unknown, permit: Int32Array): FocusLogReply {
    const call = focusLogCall(input);
    if (call.type === "read" || (call.type === "plan" && !call.claim)) {
      this.catchUp();
      if (call.type === "plan") return focusPlan(this.state, call.now, this.bytes);
      const query = call.query;
      if (query.view === "overview") return focusOverview(this.state, this.bytes);
      return query.view === "item"
        ? focusItemView(this.state, query.item, query.before, query.limit)
        : focusDaysView(this.state, query.before, query.limit);
    }
    this.ensureFile();
    const release = (this.options.lock ?? acquireLockOnPath)(this.file);
    try {
      this.catchUp();
      if (call.type === "plan") {
        const plan = focusPlan(this.state, call.now, this.bytes);
        const now = this.now();
        const held = this.readLease();
        if (held && held.owner !== call.claim!.owner && held.until > now)
          return { ...plan, busy: true };
        claimBusinessCommit(permit);
        const temporary = `${this.leaseFile}.${randomUUID()}`;
        writeFileSync(
          temporary,
          JSON.stringify({ owner: call.claim!.owner, until: now + call.claim!.ttlMs }),
          { flag: "wx", mode: 0o600 },
        );
        renameSync(temporary, this.leaseFile);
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
        const checked = checkFocusEdit(this.state, call.edit, () => this.newId());
        if ("stale" in checked) return { status: "stale", item: checked.stale };
        this.append({ ...base, kind: "edit", edit: checked.edit }, permit);
        const item = checked.item ? this.state.items.get(checked.item) : undefined;
        return { status: "saved", ...(item ? { item: { ...item } } : {}) };
      }
      const run = settleFocusRun(this.state, call.run);
      this.append({ ...base, kind: "run", ...run }, permit);
      return { status: "saved", records: run.records.length, newItems: run.newItems.length };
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
      this.bytes = stat.size;
      if (stat.size === 0) {
        this.reset(identity);
        this.projectLegacy();
        return;
      }
      if (stat.size === this.offset) return;
      if (this.pendingImport) this.reset(identity);
      this.bytes = stat.size;
      const buffer = Buffer.alloc(stat.size - this.offset);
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
      }
      this.offset += end + 1;
    } finally {
      closeSync(fd);
    }
  }

  /** Until the first change is stored, an empty log shows the old store's items. */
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
      const event: ImportEvent = {
        v: 1,
        id: "legacy",
        at: Math.floor(stat.mtimeMs),
        kind: "import",
        items: body.items.flatMap((row: unknown) => {
          const item = row as { id?: unknown; title?: unknown; completed?: unknown } | null;
          return typeof item?.id === "string" && typeof item.title === "string"
            ? [
                {
                  id: item.id,
                  title: item.title.trim().slice(0, FOCUS_LIMITS.title),
                  closed: item.completed === true,
                },
              ]
            : [];
        }),
      };
      if (!event.items.length) return;
      applyFocusEvent(this.state, event);
      this.pendingImport = event;
    } catch {
      // An unreadable old store imports nothing; it is never rewritten.
    } finally {
      closeSync(fd);
    }
  }

  /** Called with the file lock held and the state caught up. */
  private append(event: FocusEvent, permit: Int32Array): void {
    const events: FocusEvent[] = this.pendingImport
      ? [{ ...this.pendingImport, id: this.newId(), at: event.at }, event]
      : [event];
    const lines = events.map((entry) => `${JSON.stringify(entry)}\n`);
    if (lines.some((line) => Buffer.byteLength(line) > FOCUS_LIMITS.lineBytes))
      throw Error("Focus change is too large");
    const fd = openSync(this.file, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
    try {
      const size = fstatSync(fd).size;
      // Bytes past the replayed lines are a line torn by a crashed writer: end it.
      const torn = size > this.offset;
      const data = Buffer.from((torn ? "\n" : "") + lines.join(""), "utf8");
      claimBusinessCommit(permit);
      let written = 0;
      while (written < data.length) written += writeSync(fd, data, written, data.length - written);
      fsyncSync(fd);
      if (torn) this.state.skipped += 1;
      this.offset = size + data.length;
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
  }
}
