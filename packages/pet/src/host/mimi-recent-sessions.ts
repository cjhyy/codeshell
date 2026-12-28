import { resolveExecutable } from "@cjhyy/code-shell-core/extension";
import { spawn } from "node:child_process";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type ExternalSessionPageRequest,
  type ExternalSessionPage,
  type MimiRecentExternalSession,
  type MimiRecentRange,
  type MimiRecentSessionsSnapshot,
  type MimiRecentSource,
  type MimiRecentStatus,
  MIMI_RECENT_RANGES,
  recentRangeStart,
} from "../browser/mimi-recent-sessions.js";
import type {
  ExternalSessionCandidate as Candidate,
  ExternalSessionDiscovery,
  ExternalSessionEvent,
  ExternalSessionReaders,
  ExternalSessionScope,
} from "./mimi-external-readers.js";

/** Rows kept per source. CodeShell's own runs are excluded before this limit applies. */
export const MIMI_RECENT_SESSION_LIMIT = 30;
export const MIMI_EXTERNAL_TAIL_BYTES = 256 * 1024;
const NAME_INDEX_BYTES = 4 * 1024 * 1024;
const TITLE_MAX = 160;
const LATEST_MAX = 400;
const ERROR_MAX = 200;
/** A Codex turn with no write for this long is reported without a status. */
const CODEX_RUNNING_QUIET_MS = 10 * 60_000;
const AGENTS_TIMEOUT_MS = 3_000;
const AGENTS_STDOUT_MAX = 512 * 1024;
/** CodeShell's external runtime / model discovery, and `codex exec` (DriveAgent, CC Room). */
const HIDDEN_CODEX_ORIGINATORS = new Set(["codeshell", "codex_exec"]);

/**
 * `claude -p` and the Agent SDK record an `sdk-*` entrypoint; CodeShell's own
 * Claude runs all go through them. Interactive and IDE sessions do not.
 */
export function includeClaudeSession(session: { entrypoint?: string }): boolean {
  return !session.entrypoint?.startsWith("sdk-");
}

export function includeCodexSession(session: { originator?: string }): boolean {
  return !HIDDEN_CODEX_ORIGINATORS.has(session.originator ?? "");
}

/** `{ sinceDays: 1 | 3 | 7 }` only; anything else is rejected before any read. */
export function parseMimiRecentSessionsParams(params: unknown): { sinceDays: MimiRecentRange } {
  const record =
    params && typeof params === "object" && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : undefined;
  const sinceDays = record?.sinceDays;
  if (
    !record ||
    Object.keys(record).some((key) => key !== "sinceDays") ||
    !MIMI_RECENT_RANGES.includes(sinceDays as MimiRecentRange)
  )
    throw new TypeError("Invalid recent sessions request");
  return { sinceDays: sinceDays as MimiRecentRange };
}

/** Codex injects goal and context updates as `<codex_internal_context …>` user records. */
const CODEX_INTERNAL_CONTEXT = /<codex_internal_context\b[^>]*>[\s\S]*?<\/codex_internal_context>/g;
/** Discovery titles are cut at 200 characters, which can drop the closing tag. */
const CODEX_INTERNAL_CONTEXT_TAIL = /<codex_internal_context\b[\s\S]*$/;
const CODEX_GOAL =
  /^\s*<codex_internal_context source="user_goal">\s*User set the goal: "([^"\n]+)/;

/**
 * A readable Codex title: a goal-started thread is titled by its goal; other
 * injected context blocks are removed. Only Codex's generated tag is parsed.
 */
export function codexTitleText(text: string): string {
  const goal = CODEX_GOAL.exec(text)?.[1]?.trim();
  if (goal) return goal;
  return text.replace(CODEX_INTERNAL_CONTEXT, "").replace(CODEX_INTERNAL_CONTEXT_TAIL, "").trim();
}

/** One Codex rollout line as the session's own events. */
export function codexLineEvents(
  readers: Pick<ExternalSessionReaders, "parseCodexTranscriptLine">,
  line: string,
): ExternalSessionEvent[] {
  const record = parseObject(line);
  const payload = record?.payload as Record<string, unknown> | undefined;
  // An interrupted turn writes turn_aborted instead of task_complete.
  if (record?.type === "event_msg" && payload?.type === "turn_aborted")
    return [{ type: "turn_end", reason: "aborted" }];
  return readers.parseCodexTranscriptLine(line).flatMap((event): ExternalSessionEvent[] => {
    if (event.type !== "user") return [event];
    const text = codexTitleText(event.text);
    return text ? [{ ...event, text }] : [];
  });
}

export type MimiRecentScopes = Record<MimiRecentSource, ExternalSessionScope | null>;

export interface MimiRecentSessionsOptions {
  readers: ExternalSessionReaders;
  sinceDays: MimiRecentRange;
  /** null disables a source entirely; a scope applies the existing visibility rules. */
  scopes: MimiRecentScopes;
  now?: number;
  claudeHome?: string;
  codexHome?: string;
  /** Returns `claude agents --json` stdout. Injectable for tests. */
  claudeAgents?: () => Promise<string>;
  /** Only the workbench requests Claude's live status adapter. */
  liveStatus?: boolean;
  /** The global switches can be displayed before the project's overrides are known. */
  projectScopeKnown?: boolean;
}

function bounded(value: string, maximum: number): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > maximum ? `${text.slice(0, maximum - 1)}…` : text;
}

function errorText(error: unknown): string {
  return bounded(error instanceof Error ? error.message : String(error), ERROR_MAX);
}

/** Read `[start, start + length)` fully, looping over short reads. */
function readRange(fd: number, start: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const read = readSync(fd, buffer, offset, length - offset, start + offset);
    if (read === 0) break;
    offset += read;
  }
  return buffer.subarray(0, offset);
}

/** Complete lines from the end of a file. A cut first line is dropped, never parsed. */
export function readTailLines(file: string, maximum = MIMI_EXTERNAL_TAIL_BYTES): string[] {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maximum);
    const lines = readRange(fd, start, size - start)
      .toString("utf8")
      .split("\n");
    if (start > 0) lines.shift();
    return lines.filter((line) => line.trim());
  } finally {
    closeSync(fd);
  }
}

function parseObject(line: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Thread names from Codex's append-only `session_index.jsonl`; the last entry wins. */
export function codexThreadNames(text: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const line of text.split("\n")) {
    const record = parseObject(line);
    if (typeof record?.id !== "string" || typeof record.thread_name !== "string") continue;
    const name = record.thread_name.trim();
    if (name) names.set(record.id, name);
  }
  return names;
}

export function readCodexThreadNames(codexHome: string): Map<string, string> {
  try {
    return codexThreadNames(
      readTailLines(join(codexHome, "session_index.jsonl"), NAME_INDEX_BYTES).join("\n"),
    );
  } catch {
    return new Map();
  }
}

export interface TailSummary {
  latest?: { role: "user" | "assistant"; text: string };
  /** Activity was recorded after the last completed turn. */
  turnOpen: boolean;
}

export function summarizeTail(events: readonly ExternalSessionEvent[]): TailSummary {
  let latest: TailSummary["latest"];
  let turnOpen = false;
  for (const event of events) {
    if (event.type === "turn_end") {
      turnOpen = false;
      continue;
    }
    turnOpen = true;
    if ((event.type === "user" || event.type === "assistant") && event.text.trim())
      latest = { role: event.type, text: bounded(event.text, LATEST_MAX) };
  }
  return { latest, turnOpen };
}

/** Claude Code's own paste wrapper around user-typed content. */
const CLAUDE_PASTE_TAG = /<\/?pasted_content\b[^>]*>/g;
const CLAUDE_CLI_ECHO = ["<local-command-stdout>", "<local-command-stderr>"];

export function claudeTitleText(text: string): string {
  return text.replace(CLAUDE_PASTE_TAG, "").trim();
}

/** One Claude Code transcript line as the session's own events. */
export function claudeLineEvents(
  readers: Pick<ExternalSessionReaders, "parseClaudeTranscriptLine">,
  line: string,
): ExternalSessionEvent[] {
  const record = parseObject(line);
  // Sub-agent turns, compaction summaries and meta records are not the session's own progress.
  if (
    record?.isSidechain === true ||
    record?.isCompactSummary === true ||
    record?.isVisibleInTranscriptOnly === true ||
    record?.isMeta === true
  )
    return [];
  return readers.parseClaudeTranscriptLine(line).flatMap((event): ExternalSessionEvent[] => {
    if (event.type !== "user") return [event];
    if (CLAUDE_CLI_ECHO.some((prefix) => event.text.startsWith(prefix))) return [];
    const text = claudeTitleText(event.text);
    return text ? [{ ...event, text }] : [];
  });
}

export interface ClaudeLiveState {
  status: MimiRecentStatus;
  waitingFor?: string;
}

/** Statuses from `claude agents --json`; unknown values are left out, not guessed. */
export function parseClaudeAgents(stdout: string): Map<string, ClaudeLiveState> {
  const states = new Map<string, ClaudeLiveState>();
  let entries: unknown;
  try {
    entries = JSON.parse(stdout);
  } catch {
    return states;
  }
  if (!Array.isArray(entries)) return states;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.sessionId !== "string" || !record.sessionId) continue;
    const waitingFor =
      typeof record.waitingFor === "string" && record.waitingFor ? record.waitingFor : undefined;
    let status: MimiRecentStatus | undefined;
    if (record.status === "busy") status = "running";
    else if (record.status === "waiting") status = "waiting";
    else if (record.status === "idle") status = "idle";
    else if (record.state === "working") status = "running";
    else if (record.state === "blocked") status = "waiting";
    if (status) states.set(record.sessionId, { status, ...(waitingFor ? { waitingFor } : {}) });
  }
  return states;
}

/** Bounded `claude agents --json`; a missing or slow CLI yields no live states. */
export function runClaudeAgents(
  readers: Pick<ExternalSessionReaders, "pathWithCommonBins">,
  timeoutMs = AGENTS_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, PATH: readers.pathWithCommonBins() };
    const child = spawn(resolveExecutable("claude", env), ["agents", "--json"], {
      env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        try {
          child.kill("SIGKILL");
        } catch {
          // The process may already have exited.
        }
        reject(error);
      } else resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const timer = setTimeout(() => finish(new Error("claude agents timed out")), timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      if (size >= AGENTS_STDOUT_MAX) return;
      const kept = chunk.subarray(0, AGENTS_STDOUT_MAX - size);
      chunks.push(Buffer.from(kept));
      size += kept.length;
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) =>
      code === 0 ? finish() : finish(new Error(`claude agents exited with ${code}`)),
    );
  });
}

function sortByActivity(rows: MimiRecentExternalSession[]): MimiRecentExternalSession[] {
  return rows.sort(
    (a, b) => b.lastActiveAt - a.lastActiveAt || a.sessionId.localeCompare(b.sessionId),
  );
}

type Homes = Pick<MimiRecentSessionsOptions, "claudeHome" | "codexHome">;
type Reading = Homes & Pick<MimiRecentSessionsOptions, "readers">;
const externalSources = {
  claude: {
    discover: "discoverRecentClaudeSessions",
    include: includeClaudeSession,
    title: claudeTitleText,
    events: claudeLineEvents,
  },
  codex: {
    discover: "discoverRecentCodexSessions",
    include: includeCodexSession,
    title: codexTitleText,
    events: codexLineEvents,
  },
} as const;

export function mimiExternalHome(source: MimiRecentSource, homes: Homes): string {
  return (source === "codex" ? homes.codexHome : homes.claudeHome) ?? join(homedir(), `.${source}`);
}

export function discoverMimiExternalSessions(
  source: MimiRecentSource,
  scope: ExternalSessionScope,
  options: Reading,
  query: ExternalSessionDiscovery,
): Candidate[] {
  const adapter = externalSources[source];
  return options.readers[adapter.discover](
    {
      ...query,
      include: (session, time) =>
        adapter.include(session) &&
        /^[A-Za-z0-9_.-]{1,256}$/u.test(session.sessionId) &&
        session.sessionId !== "." &&
        session.sessionId !== ".." &&
        (query.include?.(session, time) ?? true),
    },
    mimiExternalHome(source, options),
    scope,
  );
}

/** One native provider identity per source. Claude relocations can expose it twice. */
export function uniqueMimiExternalSessions(candidates: Candidate[]): Candidate[] {
  const seen = new Set<string>();
  return candidates.filter(({ sessionId }) => {
    if (seen.has(sessionId)) return false;
    seen.add(sessionId);
    return true;
  });
}

export function mimiExternalEvents(
  readers: ExternalSessionReaders,
  source: MimiRecentSource,
  lines: readonly string[],
): ExternalSessionEvent[] {
  return lines.flatMap((line) => externalSources[source].events(readers, line));
}

export function mimiExternalRow(
  source: MimiRecentSource,
  session: Candidate,
  names?: ReadonlyMap<string, string>,
): MimiRecentExternalSession {
  return {
    source,
    sessionId: session.sessionId,
    cwd: session.cwd,
    title: bounded(
      names?.get(session.sessionId) ||
        externalSources[source].title(session.firstMessage) ||
        session.sessionId,
      TITLE_MAX,
    ),
    lastActiveAt: activeAt(session),
  };
}

async function readSource(
  source: MimiRecentSource,
  scope: ExternalSessionScope,
  options: MimiRecentSessionsOptions,
  sinceMs: number,
  now: number,
): Promise<MimiRecentExternalSession[]> {
  const kept = discoverMimiExternalSessions(source, scope, options, {
    sinceMs,
    limit: MIMI_RECENT_SESSION_LIMIT,
    now,
  });
  if (!kept.length) return [];
  const names =
    source === "codex" ? readCodexThreadNames(mimiExternalHome(source, options)) : undefined;
  const rows = uniqueMimiExternalSessions(kept).map((session) => {
    let tail: TailSummary = { turnOpen: false };
    try {
      tail = summarizeTail(
        mimiExternalEvents(options.readers, source, readTailLines(session.file)),
      );
    } catch {
      // A transcript removed after discovery keeps its listing.
    }
    const row = mimiExternalRow(source, session, names);
    if (tail.latest) row.latest = tail.latest;
    if (
      source === "codex" &&
      tail.turnOpen &&
      now - session.lastModified <= CODEX_RUNNING_QUIET_MS
    ) {
      row.status = "running";
    }
    return row;
  });
  if (source === "claude" && options.liveStatus !== false) {
    const live = await (options.claudeAgents ?? (() => runClaudeAgents(options.readers)))()
      .then(parseClaudeAgents)
      .catch(() => new Map<string, ClaudeLiveState>());
    for (const row of rows) {
      const state = live.get(row.sessionId);
      if (state) Object.assign(row, state);
    }
  }
  return rows;
}

/**
 * When a session was last worked on: its last message (Claude Code records
 * one), else the file mtime. An idle Claude Code process keeps rewriting
 * bookkeeping at the file's end, so its mtime is not that.
 */
function activeAt(session: { lastModified: number; lastMessageAt?: number }): number {
  return session.lastMessageAt ?? session.lastModified;
}

/** One on-demand read. Nothing here keeps a watcher, timer or file handle open. */
export async function readMimiRecentSessions(
  options: MimiRecentSessionsOptions,
): Promise<MimiRecentSessionsSnapshot> {
  const now = options.now ?? Date.now();
  // The same rolling window the workbench applies to CodeShell rows.
  const sinceMs = now - recentRangeStart(options.sinceDays, now);
  const snapshot: MimiRecentSessionsSnapshot = {
    refreshedAt: now,
    sinceDays: options.sinceDays,
    sources: { claude: { enabled: false }, codex: { enabled: false } },
    sessions: [],
  };
  const read = async (
    source: MimiRecentSource,
    run: (scope: ExternalSessionScope) => Promise<MimiRecentExternalSession[]>,
  ) => {
    const scope = options.scopes[source];
    if (!scope) return;
    snapshot.sources[source] = { enabled: true };
    if (options.projectScopeKnown === false) {
      snapshot.sources[source] = { enabled: true, error: "project list not loaded", waiting: true };
      return;
    }
    try {
      snapshot.sessions.push(...(await run(scope)));
    } catch (error) {
      snapshot.sources[source] = { enabled: true, error: errorText(error) };
    }
  };
  await read("claude", (scope) => readSource("claude", scope, options, sinceMs, now));
  await read("codex", (scope) => readSource("codex", scope, options, sinceMs, now));
  sortByActivity(snapshot.sessions);
  return snapshot;
}

/** Metadata only. Read one extra visible row to decide whether another page exists. */
export function externalSessionPage(
  request: ExternalSessionPageRequest,
  scopes: MimiRecentScopes,
  options: Reading,
): ExternalSessionPage {
  const { source, before, skipped = 0 } = request;
  const scope = scopes[source];
  if (!scope) return { sessions: [], enabled: false, next: null };
  const size = 40;
  let ties = 0;
  const afterCursor = (time: number) =>
    before === undefined || time < before || (time === before && ++ties > skipped);
  const found = discoverMimiExternalSessions(source, scope, options, {
    limit: size + 1,
    include: (_session, time) => afterCursor(time),
  });
  const names =
    source === "codex" && found.length
      ? readCodexThreadNames(mimiExternalHome(source, options))
      : undefined;
  const page = found.slice(0, size);
  const sessions = page.map((session) => mimiExternalRow(source, session, names));
  // The page position is the file mtime the discovery orders by, never the
  // displayed message time (the two disagree while a CLI rewrites bookkeeping).
  const last = page.at(-1)?.lastModified;
  const next =
    found.length > size && last !== undefined
      ? {
          source,
          before: last,
          skipped:
            (last === before ? skipped : 0) + page.filter((s) => s.lastModified === last).length,
        }
      : null;
  return { sessions, enabled: true, next };
}
