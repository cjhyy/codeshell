import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  DISCOVERED_TITLE_MAX,
  discoverRecentClaudeSessions,
  discoverRecentCodexSessions,
  type DiscoveredSessionIdentity,
  type RecentExternalSession,
  type SessionTailEvent,
} from "@cjhyy/code-shell-capability-coding/orchestration";
import {
  readTranscriptTail,
  stripDelegationBrief,
  textOfContent,
  type DiskTranscriptEvent,
} from "@cjhyy/code-shell-pet/disclosure";
import { assertSafeSessionId } from "@cjhyy/code-shell-server/storage";
import { redactSecrets } from "../../main/redact-secrets.js";
import {
  FOCUS_LIMITS,
  FOCUS_SESSION,
  type FocusDigestRequest,
  type FocusDigests,
  type FocusSegment,
  type FocusSegmentState,
} from "@cjhyy/code-shell-pet/browser";
import {
  focusSegments,
  type FocusEntry,
  type FocusSegmentSession,
} from "./focus-digest-segments.js";
import type { FocusNativeSession } from "./focus-native-sessions.js";
import { externalSessionReaders } from "./external-session-readers.js";
import {
  claudeLineEvents,
  claudeTitleText,
  codexLineEvents,
  codexTitleText,
  includeClaudeSession,
  includeCodexSession,
  readCodexThreadNames,
  readTailLines,
  summarizeTail,
  type MimiRecentScopes,
} from "@cjhyy/code-shell-pet/host";

/** How much of each session's end is read. */
export const FOCUS_TAIL_BYTES = 1024 * 1024;
const DISCOVERY_LIMIT = 200;
// Bound tail probes even when every file is idle or unreadable. Allow for a
// cold reader with a full plan of previously organized sessions.
const PROBE_LIMIT = FOCUS_LIMITS.planSessions + DISCOVERY_LIMIT;
/** An open turn with no write for this long is reported without a state. */
const RUNNING_QUIET_MS = 10 * 60_000;
/**
 * Some file systems keep whole seconds (HFS+, ext3, some network shares) or
 * two-second steps (FAT): a file can look older than its own last line by up
 * to this much, so a file this close before its mark is still read.
 */
const MTIME_GRANULARITY_MS = 2_000;
/** A line stamped further ahead of the read than this was written under a wrong clock. */
const FUTURE_SLACK_MS = 5 * 60_000;

/** One external source's read. */
export interface FocusSourceRead {
  enabled: boolean;
  error?: string;
  /** More sessions changed than one read takes; the oldest of them were left for a later run. */
  truncated?: true;
}

/** The read, with what the shared shape does not carry: which bounds left sessions unread. */
export interface FocusDigestsRead extends FocusDigests {
  sources: Record<"claude" | "codex", FocusSourceRead>;
  /** The Host's listing stopped at its page bound, so older CodeShell sessions were not listed. */
  native?: { truncated: true };
}

/** What one read of a session saw: the file's time, when it was read, and the last time it handed on. */
export interface FocusReadNote {
  mtime: number;
  readAt: number;
  through: number;
}

export interface FocusDigestOptions extends FocusDigestRequest {
  sessionsDir: string;
  /** The Host revokes this shared read permit on timeout or withdrawal. */
  permit?: Int32Array;
  native: readonly FocusNativeSession[];
  /** The same visibility the workbench's recent sessions use; null turns a source off. */
  scopes: MimiRecentScopes;
  claudeHome?: string;
  codexHome?: string;
  dayOf?: (at: number) => string;
  /**
   * Notes the caller keeps from earlier reads, updated by this one. Marks are
   * message times and a file is always written after its last message, so the
   * time gate alone never passes over a session the organizer has caught up
   * with: a file still at the time it was read, quiet for a while before that
   * read, whose excerpts are all behind the mark now, has nothing new and takes
   * no place under the bound.
   */
  readBefore?: Map<string, FocusReadNote>;
}

/**
 * How much of one message the redactor sees. Its quoted-pair patterns
 * backtrack across a whole stretch between two quotes, so a long paste costs
 * time growing with the square of its length, on the thread that also renders
 * Mimi's replies. Excerpts keep only the first few hundred characters.
 */
export const FOCUS_SCRUB_HEAD = 16 * 1024;

/** A message's head with known secrets masked; a value the head cuts open is dropped. */
export function focusScrub(text: string): string {
  const head =
    text.length > FOCUS_SCRUB_HEAD ? withoutOpenValue(text, text.slice(0, FOCUS_SCRUB_HEAD)) : text;
  const cleaned = redactSecrets({ text: head })?.text;
  return typeof cleaned === "string" ? cleaned : head;
}

function fileState(file: string): { size: number; mtime: number } | undefined {
  try {
    const stat = statSync(file);
    return stat.isFile() ? { size: stat.size, mtime: stat.mtimeMs } : undefined;
  } catch {
    return undefined;
  }
}

function projectOf(cwd: string): string | undefined {
  return cwd ? basename(cwd) || undefined : undefined;
}

/** The owner's own requests and the assistant's text; never tools or injected turns. */
export function nativeFocusEntries(events: readonly DiskTranscriptEvent[]): FocusEntry[] {
  return events.flatMap((event): FocusEntry[] => {
    if (event.type !== "message" || typeof event.timestamp !== "number") return [];
    const data = event.data ?? {};
    if (data.injected === true) return [];
    if (data.role === "user") {
      if (data.authority !== undefined && data.authority !== "user") return [];
      const shown = typeof data.displayText === "string" ? data.displayText.trim() : "";
      const text = shown || stripDelegationBrief(textOfContent(data.content)).trim();
      return text ? [{ role: "user", text, at: event.timestamp }] : [];
    }
    // The Host writes its own corrections as assistant messages (authority "system"); not a reply.
    if (data.role !== "assistant" || data.authority !== undefined) return [];
    const text = textOfContent(data.content).trim();
    return text ? [{ role: "assistant", text, at: event.timestamp }] : [];
  });
}

/** Claude Code and Codex both write an ISO `timestamp` at the top of each line. */
function lineTime(line: string): number | undefined {
  try {
    const stamp = (JSON.parse(line) as { timestamp?: unknown }).timestamp;
    const at =
      typeof stamp === "string" ? Date.parse(stamp) : typeof stamp === "number" ? stamp : NaN;
    return Number.isFinite(at) ? at : undefined;
  } catch {
    return undefined;
  }
}

export function externalFocusEntries(
  lines: readonly string[],
  parse: (line: string) => SessionTailEvent[],
): { entries: FocusEntry[]; turnOpen: boolean; firstAt?: number } {
  const entries: FocusEntry[] = [];
  const all: SessionTailEvent[] = [];
  /** The time of the first line read: how far back the read reaches. */
  let firstAt: number | undefined;
  for (const line of lines) {
    const events = parse(line);
    all.push(...events);
    const at = lineTime(line);
    if (at === undefined) continue;
    firstAt ??= at;
    for (const event of events)
      if ((event.type === "user" || event.type === "assistant") && event.text.trim())
        entries.push({ role: event.type, text: event.text, at });
  }
  return {
    entries,
    turnOpen: summarizeTail(all).turnOpen,
    ...(firstAt === undefined ? {} : { firstAt }),
  };
}

/**
 * Discovery titles are the first message cut at DISCOVERED_TITLE_MAX, which
 * can end inside a quoted value, and the redactors only know a quoted secret
 * by its closing quote. A title that reached the bound and ends inside a
 * string (JSON string rules, a line at a time) loses it when the quote opens
 * a value: after punctuation, as in `: ： = => [ ( ,`. Structure only: a quote
 * after a letter or digit, spaces aside (27", 在 "C:\), or at the very start
 * is the owner's text and stays.
 */
function withoutOpenValue(firstMessage: string, title: string): string {
  if (firstMessage.length < DISCOVERED_TITLE_MAX) return title;
  let open = -1;
  for (let index = 0; index < title.length; index += 1) {
    // A string in JSON, an env file or a call never holds a raw line break.
    if (title[index] === "\n") open = -1;
    else if (open >= 0 && title[index] === "\\") index += 1;
    else if (title[index] === '"') open = open >= 0 ? -1 : index;
  }
  if (open < 0) return title;
  const head = title.slice(0, open);
  const before = head.trimEnd().at(-1);
  return before === undefined || /[\p{L}\p{N}]/u.test(before) ? title : head;
}

function nativeState(status: string | undefined, quiet: boolean): FocusSegmentState {
  if (status === "completed") return "done";
  if (status === "failed") return "failed";
  return status === "active" && !quiet ? "running" : "unknown";
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

/**
 * One on-demand read for an organize run: every session with activity after
 * its mark, cut into day segments. Runs in the history worker; opens no
 * watcher and keeps no handle.
 */
export async function readFocusDigests(options: FocusDigestOptions): Promise<FocusDigestsRead> {
  const { now, permit } = options;
  const check = () => {
    if (permit && Atomics.load(permit, 0) < 0) throw Error("Focus digest read revoked");
  };
  check();
  const ignored = new Set(options.ignored);
  const after = (ref: string) => Math.max(options.seen[ref] ?? 0, options.since);
  /** Written since its mark, allowing for file systems that keep coarse times. */
  const changed = (mtime: number, ref: string) => mtime + MTIME_GRANULARITY_MS > after(ref);
  /**
   * The read began inside the file and does not reach back to the mark, so
   * the oldest new activity may be missing. `size` is taken before the read.
   */
  const partial = (size: number, firstAt: number | undefined, ref: string) =>
    size > FOCUS_TAIL_BYTES && !(firstAt !== undefined && firstAt <= after(ref));
  const notes = options.readBefore;
  // A file last written before the window holds nothing a read could still want.
  if (notes)
    for (const [ref, note] of notes)
      if (note.mtime + MTIME_GRANULARITY_MS <= options.since) notes.delete(ref);
  /** Read before at this same file time, quiet for a while before that read, and organized since. */
  const caughtUp = (ref: string, mtime: number) => {
    const note = notes?.get(ref);
    return (
      note !== undefined &&
      note.mtime === mtime &&
      // A write just after a read can keep a coarse file time unchanged.
      note.mtime + MTIME_GRANULARITY_MS <= note.readAt &&
      note.through <= after(ref)
    );
  };
  const segments: FocusSegment[] = [];
  const add = (session: FocusSegmentSession, entries: readonly FocusEntry[], mtime: number) => {
    // A line stamped ahead of the read would carry the mark past work still to come.
    const current = entries.filter((entry) => entry.at <= now + FUTURE_SLACK_MS);
    const made = focusSegments(session, current, {
      after: after(session.session),
      dayOf: options.dayOf,
      scrub: focusScrub,
    });
    segments.push(...made);
    // Lines held back are still to come: no note may say this file was caught up with.
    if (current.length < entries.length) notes?.delete(session.session);
    else
      notes?.set(session.session, {
        mtime,
        readAt: now,
        through: made.reduce((last, segment) => Math.max(last, segment.to), after(session.session)),
      });
  };

  // A run must not repeat a (session, day): a session listed twice is read once.
  const nativeTaken = new Set<string>();
  for (const row of options.native) {
    check();
    const ref = `codeshell:${row.id}`;
    if (!FOCUS_SESSION.test(ref) || ignored.has(ref)) continue;
    try {
      assertSafeSessionId(row.id);
      const file = join(options.sessionsDir, row.id, "transcript.jsonl");
      const state = fileState(file);
      if (!state || !changed(state.mtime, ref) || caughtUp(ref, state.mtime)) continue;
      if (nativeTaken.has(ref)) continue;
      nativeTaken.add(ref);
      const events = await readTranscriptTail(file, { maxBytes: FOCUS_TAIL_BYTES });
      check();
      const firstAt = events.find((event) => typeof event.timestamp === "number")?.timestamp;
      add(
        {
          session: ref,
          source: "codeshell",
          title: row.title,
          project: projectOf(row.cwd),
          state: nativeState(row.status, now - state.mtime > RUNNING_QUIET_MS),
          partial: partial(state.size, firstAt, ref),
        },
        nativeFocusEntries(events),
        state.mtime,
      );
    } catch {
      check();
      // A session removed or replaced during the read contributes nothing this time.
    }
  }

  const sources: FocusDigestsRead["sources"] = {
    claude: { enabled: false },
    codex: { enabled: false },
  };
  const external = async (
    source: "claude" | "codex",
    discover: (
      limit: number,
      wanted: (session: DiscoveredSessionIdentity) => boolean,
    ) => RecentExternalSession[],
    parse: (line: string) => SessionTailEvent[],
    titleOf: (session: RecentExternalSession) => string,
  ) => {
    check();
    if (!options.scopes[source]) return;
    sources[source] = { enabled: true };
    try {
      // One Claude Code session id can sit in two project folders; discovery gives the newest first.
      const taken = new Set<string>();
      // Decided before the title read and the bound: a session passed over takes no place.
      const wanted = (session: DiscoveredSessionIdentity) => {
        check();
        const ref = `${source}:${session.sessionId}`;
        if (!FOCUS_SESSION.test(ref) || ignored.has(ref) || taken.has(ref)) return false;
        const mtime = session.mtimeMs;
        if (mtime !== undefined && (!changed(mtime, ref) || caughtUp(ref, mtime))) return false;
        taken.add(ref);
        return true;
      };
      // Bookkeeping can advance mtime without adding a message. Keep the
      // cursor at the message time and refill those slots from older pages.
      let active = 0;
      let probed = 0;
      for (;;) {
        check();
        const found = discover(DISCOVERY_LIMIT + 1, wanted);
        for (const session of found) {
          if (active === DISCOVERY_LIMIT || probed === PROBE_LIMIT) {
            sources[source].truncated = true;
            return;
          }
          probed++;
          // Each transcript is read synchronously: let the worker's other requests in between.
          await new Promise<void>((resolve) => setImmediate(resolve));
          check();
          const ref = `${source}:${session.sessionId}`;
          try {
            const size = fileState(session.file)?.size ?? 0;
            const before = segments.length;
            const tail = externalFocusEntries(readTailLines(session.file, FOCUS_TAIL_BYTES), parse);
            add(
              {
                session: ref,
                source,
                title: titleOf(session) || session.sessionId,
                project: projectOf(session.cwd),
                cwd: session.cwd,
                state: !tail.turnOpen
                  ? "done"
                  : now - session.lastModified <= RUNNING_QUIET_MS
                    ? "running"
                    : "unknown",
                partial: partial(size, tail.firstAt, ref),
              },
              tail.entries,
              session.lastModified,
            );
            if (segments.length > before) active++;
          } catch {
            // A transcript removed between discovery and this read is skipped.
          }
        }
        if (found.length <= DISCOVERY_LIMIT) break;
      }
    } catch (error) {
      check();
      sources[source] = { enabled: true, error: errorText(error) };
    }
  };
  const window = { sinceMs: now - options.since + MTIME_GRANULARITY_MS, now };
  const claudeHome = options.claudeHome ?? join(homedir(), ".claude");
  await external(
    "claude",
    (limit, wanted) =>
      discoverRecentClaudeSessions(
        {
          ...window,
          limit,
          include: (session) => includeClaudeSession(session) && wanted(session),
        },
        claudeHome,
        options.scopes.claude!,
      ),
    (line) => claudeLineEvents(externalSessionReaders, line),
    (session) => withoutOpenValue(session.firstMessage, claudeTitleText(session.firstMessage)),
  );
  const codexHome = options.codexHome ?? join(homedir(), ".codex");
  let names: Map<string, string> | undefined;
  await external(
    "codex",
    (limit, wanted) =>
      discoverRecentCodexSessions(
        { ...window, limit, include: (session) => includeCodexSession(session) && wanted(session) },
        codexHome,
        options.scopes.codex!,
      ),
    (line) => codexLineEvents(externalSessionReaders, line),
    (session) =>
      (names ??= readCodexThreadNames(codexHome)).get(session.sessionId) ||
      withoutOpenValue(session.firstMessage, codexTitleText(session.firstMessage)),
  );

  check();
  segments.sort(
    (a, b) =>
      (a.day < b.day ? -1 : a.day > b.day ? 1 : 0) ||
      a.from - b.from ||
      (a.session < b.session ? -1 : a.session > b.session ? 1 : 0),
  );
  return {
    segments: segments.slice(0, options.limit),
    left: Math.max(0, segments.length - options.limit),
    sources,
    ...(options.native.some((row) => row.truncated) ? { native: { truncated: true } } : {}),
  };
}
