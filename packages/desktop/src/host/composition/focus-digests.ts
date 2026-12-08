import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  discoverRecentClaudeSessions,
  discoverRecentCodexSessions,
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
  FOCUS_SESSION,
  type FocusDigestRequest,
  type FocusDigests,
  type FocusSegment,
  type FocusSegmentState,
} from "../../shared/focus-log.js";
import {
  focusSegments,
  type FocusEntry,
  type FocusSegmentSession,
} from "./focus-digest-segments.js";
import type { FocusNativeSession } from "./focus-native-sessions.js";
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
} from "./mimi-recent-sessions.js";

/** How much of each session's end is read. */
export const FOCUS_TAIL_BYTES = 1024 * 1024;
const DISCOVERY_LIMIT = 200;
/** An open turn with no write for this long is reported without a state. */
const RUNNING_QUIET_MS = 10 * 60_000;

export interface FocusDigestOptions extends FocusDigestRequest {
  sessionsDir: string;
  native: readonly FocusNativeSession[];
  /** The same visibility the workbench's recent sessions use; null turns a source off. */
  scopes: MimiRecentScopes;
  claudeHome?: string;
  codexHome?: string;
  dayOf?: (at: number) => string;
}

function scrub(text: string): string {
  const cleaned = redactSecrets({ text })?.text;
  return typeof cleaned === "string" ? cleaned : text;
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
    if (data.role !== "assistant") return [];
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
): { entries: FocusEntry[]; turnOpen: boolean } {
  const entries: FocusEntry[] = [];
  const all: SessionTailEvent[] = [];
  for (const line of lines) {
    const events = parse(line);
    all.push(...events);
    const at = lineTime(line);
    if (at === undefined) continue;
    for (const event of events)
      if ((event.type === "user" || event.type === "assistant") && event.text.trim())
        entries.push({ role: event.type, text: event.text, at });
  }
  return { entries, turnOpen: summarizeTail(all).turnOpen };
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
export async function readFocusDigests(options: FocusDigestOptions): Promise<FocusDigests> {
  const { now } = options;
  const ignored = new Set(options.ignored);
  const after = (ref: string) => Math.max(options.seen[ref] ?? 0, options.since);
  const segments: FocusSegment[] = [];
  const add = (session: FocusSegmentSession, entries: readonly FocusEntry[]) =>
    segments.push(
      ...focusSegments(session, entries, {
        after: after(session.session),
        dayOf: options.dayOf,
        scrub,
      }),
    );

  for (const row of options.native) {
    const ref = `codeshell:${row.id}`;
    if (!FOCUS_SESSION.test(ref) || ignored.has(ref)) continue;
    try {
      assertSafeSessionId(row.id);
      const file = join(options.sessionsDir, row.id, "transcript.jsonl");
      const state = fileState(file);
      if (!state || state.mtime <= after(ref)) continue;
      const events = await readTranscriptTail(file, { maxBytes: FOCUS_TAIL_BYTES });
      add(
        {
          session: ref,
          source: "codeshell",
          title: row.title,
          project: projectOf(row.cwd),
          state: nativeState(row.status, now - state.mtime > RUNNING_QUIET_MS),
          partial: state.size > FOCUS_TAIL_BYTES,
        },
        nativeFocusEntries(events),
      );
    } catch {
      // A session removed or replaced during the read contributes nothing this time.
    }
  }

  const sources: FocusDigests["sources"] = {
    claude: { enabled: false },
    codex: { enabled: false },
  };
  const external = (
    source: "claude" | "codex",
    discover: () => RecentExternalSession[],
    parse: (line: string) => SessionTailEvent[],
    titleOf: (session: RecentExternalSession) => string,
  ) => {
    if (!options.scopes[source]) return;
    sources[source] = { enabled: true };
    try {
      for (const session of discover()) {
        const ref = `${source}:${session.sessionId}`;
        if (!FOCUS_SESSION.test(ref) || ignored.has(ref) || session.lastModified <= after(ref))
          continue;
        try {
          const tail = externalFocusEntries(readTailLines(session.file, FOCUS_TAIL_BYTES), parse);
          add(
            {
              session: ref,
              source,
              title: titleOf(session) || session.sessionId,
              project: projectOf(session.cwd),
              state: !tail.turnOpen
                ? "done"
                : now - session.lastModified <= RUNNING_QUIET_MS
                  ? "running"
                  : "unknown",
              partial: (fileState(session.file)?.size ?? 0) > FOCUS_TAIL_BYTES,
            },
            tail.entries,
          );
        } catch {
          // A transcript removed between discovery and this read is skipped.
        }
      }
    } catch (error) {
      sources[source] = { enabled: true, error: errorText(error) };
    }
  };
  const window = { sinceMs: now - options.since, limit: DISCOVERY_LIMIT, now };
  const claudeHome = options.claudeHome ?? join(homedir(), ".claude");
  external(
    "claude",
    () =>
      discoverRecentClaudeSessions(
        { ...window, include: includeClaudeSession },
        claudeHome,
        options.scopes.claude!,
      ),
    claudeLineEvents,
    (session) => claudeTitleText(session.firstMessage),
  );
  const codexHome = options.codexHome ?? join(homedir(), ".codex");
  let names: Map<string, string> | undefined;
  external(
    "codex",
    () =>
      discoverRecentCodexSessions(
        { ...window, include: includeCodexSession },
        codexHome,
        options.scopes.codex!,
      ),
    codexLineEvents,
    (session) =>
      (names ??= readCodexThreadNames(codexHome)).get(session.sessionId) ||
      codexTitleText(session.firstMessage),
  );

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
  };
}
