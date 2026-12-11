import type { Stats } from "node:fs";
import {
  readdirSync,
  readFileSync,
  statSync,
  existsSync,
  openSync,
  readSync,
  closeSync,
  fstatSync,
  constants,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { claudeSessionHomeCwd } from "./claude-session-home.js";
import { encodeCwd } from "./claude-session-paths.js";
import { parseRecentHistory } from "./session-history.js";
import { cachedSessionTitle } from "./session-title-cache.js";

export { encodeCwd } from "./claude-session-paths.js";

/** Session discovered from an external coding CLI. */
export interface DiscoveredSession {
  sessionId: string;
  /** The cwd recorded by the external CLI for this session. Consumers must
   *  open/resume the session with this path instead of assuming the currently
   *  selected CodeShell project has the same cwd (DriveAgent worktrees often
   *  do not). */
  cwd: string;
  firstMessage: string;
  lastModified: number;
  /**
   * Claude Code: the newest user/assistant record's timestamp. Display and
   * "worked on" checks use it; lastModified (the file mtime) stays the
   * listing's order and paging position, and also moves on bookkeeping writes.
   */
  lastMessageAt?: number;
  /** Omitted when bounded discovery cannot establish the full message count. */
  messageCount?: number;
}

/** A session discovered globally from an external CLI's own storage, with the
 *  file path so the Pet adapter can tail it. Shared by codex + claude paths. */
export interface RecentExternalSession {
  sessionId: string;
  cwd: string;
  file: string;
  lastModified: number;
  /**
   * Claude Code: the newest user/assistant record's timestamp. Display and
   * "worked on" checks use it; lastModified (the file mtime) stays the
   * listing's order and paging position, and also moves on bookkeeping writes.
   */
  lastMessageAt?: number;
  firstMessage: string;
  /** Claude Code `entrypoint` ("cli", "sdk-cli", ...), when recorded before content. */
  entrypoint?: string;
  /** Codex `session_meta.originator`. */
  originator?: string;
}

/** What a discovery `include` filter sees: only the cheap identity read. */
export interface DiscoveredSessionIdentity {
  sessionId: string;
  cwd: string;
  entrypoint?: string;
  originator?: string;
  /**
   * The file's modification time, from the stat pass the window already made,
   * so a filter can pass over a session unchanged since it was last handled
   * before it takes a place under the limit.
   */
  mtimeMs?: number;
}

/**
 * Discovered titles are the first typed message cut to this many UTF-16
 * units. A title this long may end mid-value, so a reader that must not keep
 * a cut-off fragment (a half secret the redactor no longer recognises) can
 * tell from the length alone.
 */
export const DISCOVERED_TITLE_MAX = 200;

/** One registered CodeShell project root and its effective visibility. */
export interface ExternalSessionProjectRoot {
  cwd: string;
  enabled: boolean;
}

/**
 * Source-level discovery scope. Registered roots use longest-ancestor matching;
 * sessions outside every registered root follow includeUnregistered (the user
 * global baseline).
 */
export interface ExternalSessionDiscoveryScope {
  includeUnregistered: boolean;
  projectRoots: readonly ExternalSessionProjectRoot[];
}

/** Resolve aliases such as a trailing slash before comparing project roots. */
export function normalizeExternalSessionCwd(cwd: string): string {
  return resolve(cwd);
}

function isWithinRoot(cwd: string, root: string): boolean {
  const child = relative(root, cwd);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}

/** Pick the most specific registered ancestor for a session cwd. */
export function externalSessionProjectRootFor(
  cwd: string,
  roots: readonly ExternalSessionProjectRoot[],
): ExternalSessionProjectRoot | undefined {
  const normalizedCwd = normalizeExternalSessionCwd(cwd);
  let best: ExternalSessionProjectRoot | undefined;
  for (const candidate of roots) {
    const normalizedRoot = normalizeExternalSessionCwd(candidate.cwd);
    if (!isWithinRoot(normalizedCwd, normalizedRoot)) continue;
    if (!best || normalizedRoot.length > normalizeExternalSessionCwd(best.cwd).length) {
      best = { ...candidate, cwd: normalizedRoot };
    }
  }
  return best;
}

/** Apply a discovery scope to one real cwd. */
export function externalSessionCwdEnabled(
  cwd: string,
  scope?: ExternalSessionDiscoveryScope,
): boolean {
  if (!scope) return true;
  return (
    externalSessionProjectRootFor(cwd, scope.projectRoots)?.enabled ?? scope.includeUnregistered
  );
}

/**
 * Scope for a session listed under `cwd` that started in `recordedCwd`. A
 * worktree outside every registered root (a sibling checkout) belongs to the
 * project the session started in; a registered root decides for itself.
 */
function movedSessionEnabled(
  cwd: string,
  recordedCwd: string,
  scope?: ExternalSessionDiscoveryScope,
): boolean {
  if (!scope) return true;
  const root = externalSessionProjectRootFor(cwd, scope.projectRoots);
  if (root) return root.enabled;
  return cwd === recordedCwd
    ? scope.includeUnregistered
    : externalSessionCwdEnabled(recordedCwd, scope);
}

/**
 * Cheap Claude-directory prefilter. Because encodeCwd is lossy, true only means
 * "this directory may contain an enabled cwd". The real cwd identity is always
 * checked before transcript content is read.
 */
export function claudeProjectDirEnabled(
  encodedProjectDir: string,
  scope?: ExternalSessionDiscoveryScope,
): boolean {
  if (!scope) return true;
  // With an enabled unregistered baseline, an encoded name can never prove a
  // directory is disabled: `/work/repo-other` looks like a descendant of
  // `/work/repo`, and `/foo-bar` collides exactly with `/foo/bar`. Probe only
  // the small identity prefix and decide from the real cwd later.
  if (scope.includeUnregistered) return true;
  return scope.projectRoots.some((candidate) => {
    if (!candidate.enabled) return false;
    const normalizedRoot = normalizeExternalSessionCwd(candidate.cwd);
    const exact = encodeCwd(normalizedRoot);
    const descendantPrefix = encodeCwd(
      normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`,
    );
    return encodedProjectDir === exact || encodedProjectDir.startsWith(descendantPrefix);
  });
}

/**
 * Bound how many sessions a discovery scan deep-reads + returns. Without this,
 * `discoverSessions` read EVERY `.jsonl` file fully (title + message count) on
 * every list open — O(all history) work that makes the CC/Codex room list slow
 * and unwieldy once a project accumulates sessions. The default surfaces only
 * the recent, useful slice; the UI fetches older ones on demand by passing a
 * larger `limit` (or `sinceMs: 0`).
 */
export interface DiscoverOptions {
  /** Max sessions to return (after the recency filter), newest first.
   *  undefined or <= 0 = no cap. */
  limit?: number;
  /** Only include sessions modified within this many ms of `now`.
   *  undefined or <= 0 = no window. */
  sinceMs?: number;
  /** Injectable clock for tests. Defaults to Date.now(). */
  now?: number;
  /**
   * Applied after the identity read, before the title read and the limit, so
   * excluded sessions never fill the result or cost a content read.
   * `modifiedAt` is the file's modification time, the same value as
   * `session.mtimeMs`.
   */
  include?: (session: DiscoveredSessionIdentity, modifiedAt: number) => boolean;
}

/** Default room-list window: last 2 weeks AND at most 20 — the intersection. */
export const DEFAULT_DISCOVER_LIMIT = 20;
export const DEFAULT_DISCOVER_SINCE_MS = 14 * 24 * 60 * 60 * 1000;

function claudeProjectsDir(claudeHome: string): string {
  return join(claudeHome, "projects");
}

/** Records the CLI writes into the user role: local command echoes and their output. */
const CLI_ECHO_PREFIXES = [
  "<local-command-caveat>",
  "<command-name>",
  "<local-command-stdout>",
  "<local-command-stderr>",
];

/** Extract first *real* user message text, skipping caveat/command noise. */
function firstUserMessage(lines: string[]): string {
  for (const line of lines) {
    if (!line.trim()) continue;
    let d: any;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (d?.type !== "user") continue;
    // Compaction summaries and meta records are written by Claude Code, not typed.
    if (d.isCompactSummary === true || d.isMeta === true || d.isVisibleInTranscriptOnly === true)
      continue;
    const c = d.message?.content;
    const text =
      typeof c === "string"
        ? c
        : Array.isArray(c)
          ? c.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("")
          : "";
    const t = text.trim();
    if (!t) continue;
    if (CLI_ECHO_PREFIXES.some((prefix) => t.startsWith(prefix))) continue;
    return t.slice(0, DISCOVERED_TITLE_MAX);
  }
  return "";
}

/** First top-level `cwd` recorded in a transcript: the launch cwd Claude used
 *  to name the project dir (later records may follow in-session `cd`s). */
function firstRecordedCwd(lines: string[]): string | undefined {
  for (const line of lines) {
    if (!line.trim()) continue;
    let d: unknown;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (!d || typeof d !== "object") continue;
    const recorded = (d as { cwd?: unknown }).cwd;
    if (typeof recorded === "string") return recorded;
  }
  return undefined;
}

/**
 * True when a transcript's recorded cwd is a different path that merely shares
 * `cwd`'s lossy project-dir encoding (`/foo-bar` vs `/foo/bar`). A missing
 * cwd cannot disprove ownership, so legacy transcripts stay in their bucket.
 */
function isCollidingClaudeCwd(recordedCwd: string | undefined, cwd: string): boolean {
  if (recordedCwd === undefined) return false;
  const recorded = resolve(recordedCwd);
  const expected = resolve(cwd);
  return recorded !== expected && encodeCwd(recorded) === encodeCwd(expected);
}

/** Cheap (sessionId, mtime) pairs for every session file — stat only, no read. */
function listSessionStats(
  dir: string,
): { sessionId: string; file: string; mtimeMs: number; ino: number }[] {
  const stats: { sessionId: string; file: string; mtimeMs: number; ino: number }[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    const file = join(dir, name);
    let st: Stats;
    try {
      st = statSync(file);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    stats.push({
      sessionId: name.replace(/\.jsonl$/, ""),
      file,
      mtimeMs: st.mtimeMs,
      ino: st.ino,
    });
  }
  return stats;
}

/**
 * Apply the recency window + limit to mtime-sorted stats, returning the slice to
 * deep-read. Shared by the claude + codex discovery paths so they bound work
 * identically. `total` (caller-side) lets the UI show a "load more" affordance.
 */
export function selectRecentStats<T extends { mtimeMs: number }>(
  stats: T[],
  opts: DiscoverOptions = {},
): T[] {
  const now = opts.now ?? Date.now();
  let sel = stats.slice().sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (opts.sinceMs && opts.sinceMs > 0) {
    const cutoff = now - opts.sinceMs;
    sel = sel.filter((s) => s.mtimeMs >= cutoff);
  }
  if (opts.limit && opts.limit > 0) sel = sel.slice(0, opts.limit);
  return sel;
}

/** List claude sessions for `cwd`. `claudeHome` defaults to ~/.claude (override
 *  for tests). Read-only, on-demand scan; no index. Stats every file cheaply,
 *  then deep-reads (title + count) ONLY the recent slice (opts) so an old,
 *  large history doesn't get fully read on every list open. */
export function discoverSessions(
  cwd: string,
  claudeHome = join(homedir(), ".claude"),
  opts: DiscoverOptions = {},
): DiscoveredSession[] {
  const dir = join(claudeProjectsDir(claudeHome), encodeCwd(cwd));
  if (!existsSync(dir)) return [];
  // Window first, then apply the limit while skipping collided identities so a
  // foreign session in the shared bucket never displaces one of this cwd's.
  const windowed = selectRecentStats(listSessionStats(dir), {
    sinceMs: opts.sinceMs,
    now: opts.now,
  });
  const limit = opts.limit && opts.limit > 0 ? opts.limit : Infinity;
  const out: DiscoveredSession[] = [];
  for (const s of windowed) {
    if (out.length >= limit) break;
    let raw: string;
    try {
      const fd = openRegularSessionFile(s.file);
      try {
        raw = readFileSync(fd, "utf-8");
      } finally {
        closeSync(fd);
      }
    } catch {
      continue;
    }
    const lines = raw.split("\n");
    if (isCollidingClaudeCwd(firstRecordedCwd(lines), cwd)) continue;
    const messageAt = lastMessageAt(lines);
    out.push({
      sessionId: s.sessionId,
      cwd,
      firstMessage: firstUserMessage(lines),
      lastModified: s.mtimeMs,
      ...(messageAt !== undefined ? { lastMessageAt: messageAt } : {}),
      messageCount: completeSnapshotMessageCount(raw),
    });
  }
  return out;
}

/** Recheck the opened descriptor: a file can become a FIFO after the stat pass.
 * O_NONBLOCK prevents its open from hanging before fstat can reject it. */
function openRegularSessionFile(file: string): number {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("Session transcript is not a regular file");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * When the conversation last moved: the newest user or assistant record's own
 * timestamp. A Claude Code process left open in a terminal keeps rewriting
 * bookkeeping lines (cost-state, mode, api-request-route) at the file's end,
 * so the file's mtime advances for hours after the last message.
 */
export function lastMessageAt(lines: readonly string[]): number | undefined {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (!line.includes('"timestamp"')) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) continue;
    const { type, timestamp } = record as { type?: unknown; timestamp?: unknown };
    if (type !== "user" && type !== "assistant") continue;
    const at = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
    if (Number.isFinite(at)) return at;
  }
  return undefined;
}

const MESSAGE_TAIL_BYTES = 512 * 1024;
const MAX_LAST_MESSAGE_ENTRIES = 1_000;
/** Per file, by inode + size + mtime: Mimi rescans recent sessions every few seconds. */
const lastMessages = new Map<
  string,
  { ino: number; size: number; mtimeMs: number; at: number | undefined }
>();

/** lastMessageAt from the file's tail, re-read only when the file changed. */
function cachedLastMessageAt(stat: { file: string; ino: number; mtimeMs: number }) {
  let size: number;
  try {
    size = statSync(stat.file).size;
  } catch {
    return undefined;
  }
  const hit = lastMessages.get(stat.file);
  if (hit && hit.ino === stat.ino && hit.size === size && hit.mtimeMs === stat.mtimeMs)
    return hit.at;
  let at: number | undefined;
  try {
    at = lastMessageAt(readBoundedTail(stat.file, MESSAGE_TAIL_BYTES));
  } catch {
    return undefined;
  }
  lastMessages.delete(stat.file);
  lastMessages.set(stat.file, { ino: stat.ino, size, mtimeMs: stat.mtimeMs, at });
  if (lastMessages.size > MAX_LAST_MESSAGE_ENTRIES)
    lastMessages.delete(lastMessages.keys().next().value!);
  return at;
}

/** The complete lines in the last maxBytes of a file. */
function readBoundedTail(file: string, maxBytes: number): string[] {
  const fd = openRegularSessionFile(file);
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    const n = readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString("utf-8", 0, n).split("\n");
    // A tail that starts mid-file starts mid-line.
    if (start > 0) lines.shift();
    return lines;
  } finally {
    closeSync(fd);
  }
}

/** Read up to maxBytes of a file as UTF-8 (may span many lines), without
 *  loading the whole transcript. Newlines are preserved so callers can split. */
function readBoundedPrefix(file: string, maxBytes: number): string {
  const fd = openRegularSessionFile(file);
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.toString("utf-8", 0, n);
  } finally {
    closeSync(fd);
  }
}

function completeSnapshotMessageCount(raw: string) {
  const lastLine = raw.slice(raw.lastIndexOf("\n") + 1).trim();
  if (lastLine) {
    try {
      JSON.parse(lastLine);
    } catch {
      return undefined;
    }
  }
  return parseRecentHistory(raw, 1).totalCount;
}

/** Leading records without cwd or message content (e.g. `mode`) that may precede identity. */
const MAX_IDENTITY_METADATA_LINES = 8;

/**
 * Read only enough of the transcript head to recover Claude's top-level cwd
 * identity. Current Claude Code transcripts may open with short metadata
 * records (`{"type":"mode",...}`) that carry neither cwd nor message content;
 * those are skipped. The field precedes message content in Claude's records;
 * if a nonstandard record puts it after a large payload, fail closed instead
 * of reading transcript content merely to classify visibility.
 */
function readSessionIdentityCwd(file: string, maxBytes = 16 * 1024): string | undefined {
  return readSessionIdentity(file, maxBytes)?.cwd;
}

function readSessionIdentity(
  file: string,
  maxBytes = 16 * 1024,
): { cwd: string; entrypoint?: string } | undefined {
  const fd = openRegularSessionFile(file);
  try {
    const buffer = Buffer.alloc(maxBytes);
    let total = 0;
    let lineStart = 0;
    let skipped = 0;
    while (total < maxBytes) {
      const read = readSync(fd, buffer, total, Math.min(256, maxBytes - total), total);
      if (read === 0) return undefined;
      total += read;
      const text = buffer.subarray(0, total).toString("utf-8");
      for (;;) {
        const newline = text.indexOf("\n", lineStart);
        const line = newline >= 0 ? text.slice(lineStart, newline) : text.slice(lineStart);
        const cwdIndex = line.indexOf('"cwd"');
        const messageIndex = line.indexOf('"message"');
        if (messageIndex >= 0 && (cwdIndex < 0 || cwdIndex > messageIndex)) return undefined;
        if (cwdIndex >= 0) {
          const match = line.slice(cwdIndex).match(/^"cwd"\s*:\s*("(?:\\.|[^"\\])*")/);
          if (!match) {
            if (newline >= 0) return undefined;
            break;
          }
          let cwd: unknown;
          try {
            cwd = JSON.parse(match[1]!) as unknown;
          } catch {
            return undefined;
          }
          if (typeof cwd !== "string") return undefined;
          // entrypoint is a top-level field written before message content.
          const head = messageIndex >= 0 ? line.slice(0, messageIndex) : line;
          const entry = head.match(/"entrypoint"\s*:\s*("(?:\\.|[^"\\])*")/);
          if (!entry && messageIndex < 0 && newline < 0 && total < maxBytes) break;
          let entrypoint: unknown;
          try {
            entrypoint = entry ? JSON.parse(entry[1]!) : undefined;
          } catch {
            entrypoint = undefined;
          }
          return typeof entrypoint === "string" ? { cwd, entrypoint } : { cwd };
        }
        if (newline < 0) break;
        // A complete metadata record: neither identity nor content.
        if (++skipped > MAX_IDENTITY_METADATA_LINES) return undefined;
        lineStart = newline + 1;
      }
    }
    return undefined;
  } finally {
    closeSync(fd);
  }
}

export interface ClaudeSessionDiscoveryDiagnostics {
  /** Called immediately before the 1 MiB title/content prefix is read. */
  onContentRead?: (file: string) => void;
}

/**
 * Discover ALL recent Claude Code sessions across every project dir. Claude
 * encodes cwd into the dir name lossily (encodeCwd), so the real cwd comes from
 * the session file's first-line `cwd` field. After the stat/recency pass, read a
 * small identity prefix first and apply scope. Only enabled identities receive
 * the larger bounded content read used to find the card title.
 */
export function discoverRecentClaudeSessions(
  opts: DiscoverOptions = {},
  claudeHome = join(homedir(), ".claude"),
  scope?: ExternalSessionDiscoveryScope,
  diagnostics?: ClaudeSessionDiscoveryDiagnostics,
): RecentExternalSession[] {
  const projects = claudeProjectsDir(claudeHome);
  if (!existsSync(projects)) return [];
  const stats: { file: string; sessionId: string; mtimeMs: number; ino: number }[] = [];
  for (const projectDir of readdirSync(projects)) {
    // Skip directories that cannot contain an enabled root. Ambiguous lossy
    // names proceed only to the small per-file identity read below.
    if (!claudeProjectDirEnabled(projectDir, scope)) continue;
    const dir = join(projects, projectDir);
    let dirStat: Stats;
    try {
      dirStat = statSync(dir);
    } catch {
      continue;
    }
    if (!dirStat.isDirectory()) continue;
    for (const entry of listSessionStats(dir)) {
      stats.push(entry);
    }
  }
  const windowed = selectRecentStats(stats, { sinceMs: opts.sinceMs, now: opts.now });
  const limit = opts.limit && opts.limit > 0 ? opts.limit : Infinity;
  const out: RecentExternalSession[] = [];
  for (const s of windowed) {
    if (out.length >= limit) break;
    let identity: { cwd: string; entrypoint?: string } | undefined;
    try {
      identity = readSessionIdentity(s.file);
    } catch {
      continue;
    }
    const recordedCwd = identity?.cwd;
    if (!recordedCwd) continue;
    // A session that moved (EnterWorktree) is filed under its new folder;
    // list it under that directory, the one opening it will look in.
    const cwd = claudeSessionHomeCwd(s.file, s.sessionId, recordedCwd) ?? recordedCwd;
    if (!movedSessionEnabled(cwd, recordedCwd, scope)) continue;
    const entrypoint = identity?.entrypoint;
    if (
      opts.include &&
      !opts.include({ sessionId: s.sessionId, cwd, entrypoint, mtimeMs: s.mtimeMs }, s.mtimeMs)
    )
      continue;
    let firstMessage = "";
    try {
      firstMessage = cachedSessionTitle(s.file, s.ino, () => {
        diagnostics?.onContentRead?.(s.file);
        return firstUserMessage(readBoundedPrefix(s.file, 1 << 20).split("\n"));
      });
    } catch {
      continue;
    }
    const messageAt = cachedLastMessageAt(s);
    out.push({
      sessionId: s.sessionId,
      cwd,
      file: s.file,
      lastModified: s.mtimeMs,
      ...(messageAt !== undefined ? { lastMessageAt: messageAt } : {}),
      firstMessage,
      ...(entrypoint ? { entrypoint } : {}),
    });
  }
  return out;
}

/** Count of session files for `cwd`, cheaply (stat + small identity probe).
 *  Lets the UI know whether a bounded `discoverSessions` left older sessions
 *  unshown. An identity the probe cannot read is counted, so this may only
 *  overestimate the authoritative discovered length. */
export function countSessions(cwd: string, claudeHome = join(homedir(), ".claude")): number {
  const dir = join(claudeProjectsDir(claudeHome), encodeCwd(cwd));
  if (!existsSync(dir)) return 0;
  let count = 0;
  for (const s of listSessionStats(dir)) {
    let recorded: string | undefined;
    try {
      recorded = readSessionIdentityCwd(s.file);
    } catch {
      continue;
    }
    if (!isCollidingClaudeCwd(recorded, cwd)) count++;
  }
  return count;
}
