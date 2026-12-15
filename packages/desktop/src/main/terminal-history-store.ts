// Saved terminal output, modeled on cmux: the shell does not survive a
// restart, only the text it printed. One gzip file per terminal, named by a
// hash of its history key so renderer-chosen keys never become paths.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { access, mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzipSync, gzip, gzipSync } from "node:zlib";
import { stageFile, stageFileSync } from "./staged-file.js";

const gzipAsync = promisify(gzip);
/** Another app instance on the same HOME may be mid-write; only reap old temps. */
const TMP_MIN_AGE_MS = 60_000;
let tmpSeq = 0;

/** Same cap as the live replay buffer in pty-service. */
export const HISTORY_MAX_CHARS = 256 * 1024;
export const HISTORY_TOTAL_MAX_BYTES = 30 * 1024 * 1024;
export const HISTORY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Keep the tail; when cut, start at the next line so no escape sequence is split. */
export function trimHistory(text: string, max = HISTORY_MAX_CHARS): string {
  if (text.length <= max) return text;
  const tail = text.slice(text.length - max);
  const nl = tail.indexOf("\n");
  return nl >= 0 ? tail.slice(nl + 1) : tail;
}

// Leave alt screen, show cursor, reset colors, stop mouse reporting and
// bracketed paste: a TUI that was running at quit must not leave the new shell
// in its modes.
const RESET = "\x1b[0m\x1b[?25h\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l";

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Language-neutral separator between restored text and the new shell. */
export function restoreBanner(savedAt: number): string {
  const d = new Date(savedAt);
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${RESET}\r\n\x1b[2m──── ${stamp} ────\x1b[0m\r\n`;
}

// Kept outside the renderer-supplied PTY history key grammar.
export function remoteHistoryKey(id: string): string {
  return "remote/" + id;
}

export interface RemoteTerminalRecord {
  id: string;
  cwd: string;
  startedAt: number;
}

export interface TerminalHistoryStoreOptions {
  now?: () => number;
  ttlMs?: number;
  totalMaxBytes?: number;
}

export class TerminalHistoryStore {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly totalMaxBytes: number;
  /** Bumped by saveSync/forget so an older in-flight async save drops its result. */
  private readonly generation = new Map<string, number>();
  private swept = false;

  constructor(
    private readonly dir: string,
    options: TerminalHistoryStoreOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? HISTORY_TTL_MS;
    this.totalMaxBytes = options.totalMaxBytes ?? HISTORY_TOTAL_MAX_BYTES;
  }

  fileName(key: string): string {
    return `${createHash("sha256").update(key).digest("hex")}.gz`;
  }

  private path(key: string): string {
    return join(this.dir, this.fileName(key));
  }

  load(key: string): { text: string; savedAt: number } | null {
    if (!this.swept) {
      this.swept = true;
      this.sweep();
    }
    try {
      const p = this.path(key);
      const savedAt = statSync(p).mtimeMs;
      return { text: gunzipSync(readFileSync(p)).toString("utf8"), savedAt };
    } catch {
      return null;
    }
  }

  /** A phone-created shell has no saved dock tab to supply its scrollback key. */
  rememberRemote(record: RemoteTerminalRecord): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const name = this.path(remoteHistoryKey(record.id)) + ".remote.json";
    const staged = stageFileSync(this.temporary(name), JSON.stringify(record));
    try {
      staged.publish(name);
    } finally {
      staged.discard();
    }
  }

  private remoteRecord(raw: string, name: string): RemoteTerminalRecord | null {
    const record = JSON.parse(raw) as RemoteTerminalRecord;
    return typeof record?.id === "string" &&
      record.id.startsWith("term:remote::") &&
      typeof record.cwd === "string" &&
      Number.isFinite(record.startedAt) &&
      this.fileName(remoteHistoryKey(record.id)) + ".remote.json" === name
      ? record
      : null;
  }

  async remoteHistory(cwd: string): Promise<RemoteTerminalRecord[]> {
    if (!this.swept) {
      this.swept = true;
      this.sweep();
    }
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return [];
    }
    const records: RemoteTerminalRecord[] = [];
    for (const name of names) {
      if (!name.endsWith(".gz.remote.json")) continue;
      try {
        const record = this.remoteRecord(await readFile(join(this.dir, name), "utf8"), name);
        if (!record || record.cwd !== cwd) continue;
        await access(this.path(remoteHistoryKey(record.id)));
        records.push(record);
      } catch {
        /* A concurrent sweep may have removed it. */
      }
    }
    return records;
  }

  loadRemote(id: string, cwd: string): { text: string; savedAt: number } | null {
    const key = remoteHistoryKey(id);
    const name = this.fileName(key) + ".remote.json";
    try {
      const record = this.remoteRecord(readFileSync(join(this.dir, name), "utf8"), name);
      return record?.id === id && record.cwd === cwd ? this.load(key) : null;
    } catch {
      return null;
    }
  }

  private gen(key: string): number {
    return this.generation.get(key) ?? 0;
  }

  private bump(key: string): void {
    this.generation.set(key, this.gen(key) + 1);
  }

  saveSync(key: string, text: string): void {
    this.bump(key);
    if (!text) return this.removeFile(key);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const p = this.path(key);
    const staged = stageFileSync(this.temporary(p), gzipSync(trimHistory(text)));
    try {
      staged.publish(p);
    } finally {
      staged.discard();
    }
  }

  async save(key: string, text: string): Promise<void> {
    const gen = this.gen(key);
    if (!text) return this.removeFile(key);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const p = this.path(key);
    const data = await gzipAsync(trimHistory(text));
    const staged = await stageFile(this.temporary(p), data);
    try {
      // A newer saveSync or a forget() ran while this write was in flight: drop it.
      // The check, identity check and rename are synchronous together, so
      // nothing can slip between.
      if (this.gen(key) !== gen) return;
      staged.publish(p);
    } finally {
      staged.discard();
    }
  }

  /**
   * pid and sequence keep names readable; the random part keeps a name left by
   * an interrupted run that had the same pid from colliding with a new write.
   */
  private temporary(file: string): string {
    return `${file}.${process.pid}.${tmpSeq++}.${randomUUID()}.tmp`;
  }

  /** The user closed this terminal: delete its text and cancel in-flight saves. */
  forget(key: string): void {
    this.bump(key);
    this.removeFile(key);
  }

  private removeFile(key: string): void {
    try {
      rmSync(this.path(key), { force: true });
      rmSync(this.path(key) + ".remote.json", { force: true });
    } catch {
      /* best effort */
    }
  }

  /** Drop stale temp files, files past the TTL, then the oldest past the total cap. */
  sweep(): void {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return;
    }
    const now = this.now();
    const kept: Array<{ name: string; size: number; mtime: number }> = [];
    const rm1 = (name: string) => {
      try {
        rmSync(join(this.dir, name), { force: true });
        if (name.endsWith(".gz")) rmSync(join(this.dir, name + ".remote.json"), { force: true });
      } catch {
        /* best effort */
      }
    };
    for (const name of names) {
      try {
        if (name.endsWith(".tmp")) {
          if (now - statSync(join(this.dir, name)).mtimeMs > TMP_MIN_AGE_MS) rm1(name);
          continue;
        }
        if (name.endsWith(".gz.remote.json")) {
          if (
            !existsSync(join(this.dir, name.slice(0, -".remote.json".length))) &&
            now - statSync(join(this.dir, name)).mtimeMs > this.ttlMs
          )
            rm1(name);
          continue;
        }
        if (!name.endsWith(".gz")) continue;
        const st = statSync(join(this.dir, name));
        if (now - st.mtimeMs > this.ttlMs) {
          rm1(name);
          continue;
        }
        kept.push({ name, size: st.size, mtime: st.mtimeMs });
      } catch {
        /* raced with another writer */
      }
    }
    kept.sort((a, b) => b.mtime - a.mtime);
    let total = 0;
    for (const f of kept) {
      total += f.size;
      if (total > this.totalMaxBytes) rm1(f.name);
    }
  }
}
