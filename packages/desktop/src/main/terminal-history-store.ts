// Saved terminal output, modeled on cmux: the shell does not survive a
// restart, only the text it printed. One gzip file per terminal, named by a
// hash of its history key so renderer-chosen keys never become paths.
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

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

export interface TerminalHistoryStoreOptions {
  now?: () => number;
  ttlMs?: number;
  totalMaxBytes?: number;
}

export class TerminalHistoryStore {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly totalMaxBytes: number;
  private readonly forgotten = new Set<string>();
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

  saveSync(key: string, text: string): void {
    if (this.forgotten.has(key)) return;
    if (!text) return this.removeFile(key);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const p = this.path(key);
    const tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, gzipSync(trimHistory(text)), { mode: 0o600 });
    renameSync(tmp, p);
  }

  async save(key: string, text: string): Promise<void> {
    if (this.forgotten.has(key)) return;
    if (!text) return this.removeFile(key);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const p = this.path(key);
    const tmp = `${p}.${process.pid}.tmp`;
    await writeFile(tmp, gzipSync(trimHistory(text)), { mode: 0o600 });
    await rename(tmp, p);
    // forget() may have run while this write was in flight.
    if (this.forgotten.has(key)) await rm(p, { force: true });
  }

  /** The user closed this terminal: delete its text and refuse later writes. */
  forget(key: string): void {
    this.forgotten.add(key);
    this.removeFile(key);
  }

  private removeFile(key: string): void {
    try {
      rmSync(this.path(key), { force: true });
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
    for (const name of names) {
      const p = join(this.dir, name);
      try {
        if (name.endsWith(".tmp")) {
          rmSync(p, { force: true });
          continue;
        }
        if (!name.endsWith(".gz")) continue;
        const st = statSync(p);
        if (now - st.mtimeMs > this.ttlMs) {
          rmSync(p, { force: true });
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
      if (total > this.totalMaxBytes) rmSync(join(this.dir, f.name), { force: true });
    }
  }
}
