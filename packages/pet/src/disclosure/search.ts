/**
 * Bounded full-text grep over on-disk session transcripts. Candidates come
 * from listWorkSessionsOnDisk, so Pet/sub-agent/child/ephemeral sessions are
 * excluded for free. Reads whole transcript files (bounded by
 * MAX_FILE_BYTES) rather than the tail reader, since a match can be anywhere
 * in the conversation history, not just recent turns.
 */
import { join } from "node:path";
import { stripDelegationBrief } from "../delegation-brief.js";
import { listWorkSessionsOnDisk, type DiskWorkSession } from "./catalog.js";
import { readSessionFileWindow, textOfContent, type DiskTranscriptEvent } from "./jsonl.js";

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const SNIPPET_RADIUS = 80;
const CONCURRENCY = 8;
const DEFAULT_MAX_SESSIONS = 20;
const DEFAULT_MAX_SNIPPETS_PER_SESSION = 3;
const DEFAULT_BUDGET_MS = 10_000;
const CANDIDATE_LIMIT = 500;

export interface SessionSearchSnippet {
  text: string;
  turnNumber: number;
}

export interface SessionSearchMatch {
  sessionId: string;
  title: string;
  cwd: string | null;
  updatedAt: number;
  snippets: SessionSearchSnippet[];
}

export interface SessionSearchResult {
  matches: SessionSearchMatch[];
  scannedSessions: number;
  truncated: boolean;
}

function buildSnippet(text: string, index: number, matchLength: number): string {
  let start = Math.max(0, index - SNIPPET_RADIUS);
  let end = Math.min(text.length, index + matchLength + SNIPPET_RADIUS);
  if (/[\uDC00-\uDFFF]/u.test(text[start] ?? "")) start--;
  if (/[\uDC00-\uDFFF]/u.test(text[end] ?? "")) end++;
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

/**
 * Map an offset in `text.toLowerCase()` back to `text`. Lowercasing can
 * lengthen a string (e.g. "İ" becomes "i" plus a combining dot), so offsets in
 * the lowered copy drift past the original match.
 */
function originalOffset(text: string, loweredOffset: number): number {
  let lowered = 0;
  let index = 0;
  while (index < text.length && lowered < loweredOffset) {
    const char = String.fromCodePoint(text.codePointAt(index)!);
    lowered += char.toLowerCase().length;
    index += char.length;
  }
  return index;
}

export function sessionSearchSnippet(
  text: string,
  query: string,
  turnNumber: number,
): SessionSearchSnippet | null {
  const index = text.toLowerCase().indexOf(query);
  if (index === -1) return null;
  const start = originalOffset(text, index);
  const end = originalOffset(text, index + query.length);
  return { text: buildSnippet(text, start, end - start), turnNumber };
}

function findSnippetsInSession(
  events: DiskTranscriptEvent[],
  query: string,
  maxSnippets: number,
): SessionSearchSnippet[] {
  const snippets: SessionSearchSnippet[] = [];
  for (const event of events) {
    if (snippets.length >= maxSnippets) break;
    if (event.type !== "message") continue;
    const data = event.data ?? {};
    // Engine context (ledger, hook reminders) is not something anyone said.
    if (data.contextLedger !== undefined || data.hookReminder !== undefined) continue;
    // A user message matches as the user wrote it: the host's displayText, or
    // the content without Mimi's delegation brief (older transcripts).
    const text =
      data.role !== "user"
        ? textOfContent(data.content)
        : typeof data.displayText === "string" && data.displayText.trim()
          ? data.displayText
          : stripDelegationBrief(textOfContent(data.content));
    if (!text) continue;
    const snippet = sessionSearchSnippet(
      text,
      query,
      typeof event.turnNumber === "number" ? event.turnNumber : 0,
    );
    if (snippet) snippets.push(snippet);
  }
  return snippets;
}

export async function searchSessionTranscripts(
  sessionsRootDir: string,
  query: string,
  options: {
    maxSessions?: number;
    maxSnippetsPerSession?: number;
    budgetMs?: number;
    allowedIds?: ReadonlySet<string>;
    include?: (session: DiskWorkSession) => boolean;
  },
): Promise<SessionSearchResult> {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) {
    return { matches: [], scannedSessions: 0, truncated: false };
  }
  // The cheap whole-file prefilter runs on JSON text, where quotes, backslashes
  // and control characters in message content are escaped. Compare against the
  // query in the same encoding so it never rejects a real match.
  const encodedQuery = JSON.stringify(normalizedQuery).slice(1, -1);

  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const maxSnippetsPerSession = options.maxSnippetsPerSession ?? DEFAULT_MAX_SNIPPETS_PER_SESSION;
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
  const deadline = Date.now() + budgetMs;

  // Ask for one extra candidate: older sessions beyond the scanned band are not
  // searched, so their existence must surface as an incomplete result.
  const listed = await listWorkSessionsOnDisk(sessionsRootDir, {
    limit: CANDIDATE_LIMIT + 1,
    allowedIds: options.allowedIds,
    include: options.include,
  });
  const candidates = listed.slice(0, CANDIDATE_LIMIT);

  const matches: SessionSearchMatch[] = [];
  let scannedSessions = 0;
  let truncated = listed.length > CANDIDATE_LIMIT;
  let cursor = 0;

  async function worker(): Promise<void> {
    for (;;) {
      if (Date.now() > deadline || matches.length >= maxSessions) {
        truncated = truncated || cursor < candidates.length;
        return;
      }
      const myIndex = cursor;
      cursor += 1;
      if (myIndex >= candidates.length) return;
      const candidate = candidates[myIndex]!;

      const transcriptPath = join(sessionsRootDir, candidate.sessionId, "transcript.jsonl");
      const window = await readSessionFileWindow(transcriptPath, MAX_FILE_BYTES, "whole");
      if (!window) continue;
      if (window.cutEnd) {
        truncated = true;
        continue;
      }
      const { text } = window;
      scannedSessions += 1;

      if (!text.toLowerCase().includes(encodedQuery)) continue;

      const events: DiskTranscriptEvent[] = [];
      for (const rawLine of text.split("\n")) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as DiskTranscriptEvent;
          if (parsed && typeof parsed === "object") events.push(parsed);
        } catch {
          // skip malformed line
        }
      }

      const snippets = findSnippetsInSession(events, normalizedQuery, maxSnippetsPerSession);
      if (snippets.length > 0) {
        matches.push({
          sessionId: candidate.sessionId,
          title: candidate.title,
          cwd: candidate.cwd,
          updatedAt: candidate.updatedAt,
          snippets,
        });
      }
    }
  }

  const workers = Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, () => worker());
  await Promise.all(workers);

  matches.sort((a, b) => b.updatedAt - a.updatedAt);
  // Workers already reading when the cap was reached can still append matches;
  // dropping them here leaves the result incomplete.
  if (matches.length > maxSessions) truncated = true;
  return { matches: matches.slice(0, maxSessions), scannedSessions, truncated };
}
