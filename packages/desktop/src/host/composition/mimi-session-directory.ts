import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import {
  boundedSessionText,
  createCodeShellSessionDirectory,
  LATEST_RESULT_MAX_CHARS,
  parseSessionDirectoryQuery,
  parseSessionReference,
  sessionSearchSnippet,
  sessionSelectorId,
  type LatestAssistantText,
  type SessionDirectoryDescription,
  type SessionDirectoryMatch,
  type SessionDirectoryReply,
  type SessionDirectoryRow,
  type SessionTodoItem,
} from "@cjhyy/code-shell-pet/disclosure";
import {
  recentRangeStart,
  type MimiRecentRange,
  type MimiRecentSource,
} from "@cjhyy/code-shell-pet/browser";
import type { ExternalSessionEvent, ExternalSessionReaders } from "./mimi-external-readers.js";
import {
  discoverMimiExternalSessions,
  mimiExternalEvents,
  mimiExternalHome,
  mimiExternalRow,
  MIMI_EXTERNAL_TAIL_BYTES,
  MIMI_RECENT_SESSION_LIMIT,
  readCodexThreadNames,
  uniqueMimiExternalSessions,
  type MimiRecentSessionsOptions,
} from "./mimi-recent-sessions.js";

import { readCodexRolloutDirectory, readCodexThreadEvidence } from "./mimi-codex-rollouts.js";

type Options = Pick<MimiRecentSessionsOptions, "readers" | "scopes" | "claudeHome" | "codexHome">;
type Candidate = ReturnType<typeof discoverMimiExternalSessions>[number];
type CandidateFilter = NonNullable<Parameters<typeof discoverMimiExternalSessions>[3]["include"]>;
const SOURCES = ["claude", "codex"] as const;
const MAX_LIST = 50;
const MAX_MATCHES = 20;
const MAX_SNIPPETS = 3;
const MAX_STEPS = 30;
const SEARCH_BUDGET_MS = 10_000;

/** Internal Host payload. IDs are admitted by the Host's native catalog. */
export interface MimiSessionDirectoryRead {
  query: unknown;
  nativeIds: readonly string[];
  /** Internal list window shared with the workbench. Tool queries have no range field. */
  sinceDays?: MimiRecentRange;
}

function discover(
  source: MimiRecentSource,
  options: Options,
  limit: number,
  include?: CandidateFilter,
) {
  const scope = options.scopes[source];
  if (!scope) return [];
  return discoverMimiExternalSessions(source, scope, options, { limit, include });
}

function externalRow(
  source: MimiRecentSource,
  candidate: Candidate,
  names?: Map<string, string>,
): SessionDirectoryRow {
  const { lastActiveAt, ...row } = mimiExternalRow(source, candidate, names);
  return { ...row, updatedAt: lastActiveAt };
}

/** Fixed history roots only. Each disclosure gets a complete bounded prefix and tail. */
function evidence(
  readers: ExternalSessionReaders,
  file: string,
  home: string,
  source: MimiRecentSource,
) {
  const resolved = realpathSync(file);
  const subpath = relative(realpathSync(home), resolved);
  if (!subpath || isAbsolute(subpath) || subpath === ".." || subpath.startsWith(`..${sep}`)) {
    throw Error("External transcript is outside its history directory");
  }
  const fd = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw Error("External transcript is not a regular file");
    const size = stat.size;
    const length = Math.min(size, MIMI_EXTERNAL_TAIL_BYTES);
    const read = (start: number) => {
      const bytes = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const next = readSync(fd, bytes, offset, length - offset, start + offset);
        if (!next) break;
        offset += next;
      }
      return bytes.subarray(0, offset).toString("utf8").split("\n");
    };
    const head = read(0);
    if (size <= length) {
      const events = mimiExternalEvents(readers, source, head);
      return { head: events, tail: events, truncated: false };
    }
    head.pop();
    const tail = read(size - length);
    tail.shift();
    return {
      head: mimiExternalEvents(readers, source, head),
      tail: mimiExternalEvents(readers, source, tail),
      truncated: true,
    };
  } finally {
    closeSync(fd);
  }
}

function excerpt(
  events: ExternalSessionEvent[],
  role: "user" | "assistant",
  first = false,
): LatestAssistantText | null {
  const match = first
    ? events.find((event) => event.type === role && event.text.trim())
    : [...events].reverse().find((event) => event.type === role && event.text.trim());
  return match?.type === role
    ? boundedSessionText(match.text.trim(), LATEST_RESULT_MAX_CHARS)
    : null;
}

function planSteps(events: ExternalSessionEvent[], source: MimiRecentSource) {
  const steps: SessionTodoItem[] = [];
  const tool = [...events]
    .reverse()
    .find(
      (event) =>
        event.type === "tool" && event.name === (source === "claude" ? "TodoWrite" : "update_plan"),
    );
  const plan =
    tool?.type === "tool" ? tool.args?.[source === "claude" ? "todos" : "plan"] : undefined;
  if (!Array.isArray(plan)) return { steps: null, truncated: false };
  let truncated = false;
  for (const item of plan) {
    const subject = item?.[source === "claude" ? "content" : "step"];
    const status = item?.status;
    if (typeof subject !== "string" || (status !== "pending" && status !== "in_progress")) continue;
    if (steps.length === MAX_STEPS) {
      truncated = true;
      break;
    }
    const label = boundedSessionText(subject, 256);
    truncated ||= label.truncated;
    steps.push({
      id: String(steps.length + 1),
      subject: label.text,
      activeForm: label.text,
      status,
    });
  }
  return { steps, truncated };
}

type CodexEvidence = ReturnType<typeof readCodexThreadEvidence>;

function codexRow({ newest, parts }: CodexEvidence, names: Map<string, string>) {
  return externalRow(
    "codex",
    {
      ...newest,
      lastModified: newest.stat.mtimeMs,
      firstMessage: excerpt(parts[0]?.head ?? [], "user", true)?.text ?? "",
    },
    names,
  );
}

function codexDescription(
  history: CodexEvidence,
  names: Map<string, string>,
): SessionDirectoryDescription {
  const { parts, firstCertain, latestCertain, tied, truncated } = history;
  let initialRequest: LatestAssistantText | null = null;
  if (firstCertain) {
    for (let index = parts.length - 1; index >= 0; index--) {
      const part = parts[index];
      if (!part) break;
      initialRequest = excerpt(part.head, "user", true);
      if (initialRequest && tied[index]) initialRequest = null;
      if (initialRequest || tied[index] || part.gap) break;
    }
  }
  const latest = latestCertain ? (parts[0]?.tail ?? []) : [];
  let openSteps: SessionTodoItem[] | null = null;
  let stepsTruncated = false;
  if (latestCertain) {
    for (const part of parts) {
      if (!part) break;
      const plan = planSteps(part.tail, "codex");
      openSteps = plan.steps;
      stepsTruncated = plan.truncated;
      if (openSteps || part.gap) break;
    }
  }
  return {
    ...codexRow(history, names),
    initialRequest,
    latestRequest: excerpt(latest, "user"),
    latestResult: excerpt(latest, "assistant"),
    openSteps,
    truncated: truncated || stepsTruncated,
    availability:
      openSteps ||
      parts.some(
        (part) =>
          part &&
          [...part.head, ...part.tail].some(
            (event) => (event.type === "user" || event.type === "assistant") && event.text.trim(),
          ),
      )
        ? "readable"
        : "unreadable",
  };
}

function externalDescription(
  source: MimiRecentSource,
  reference: string,
  options: Options,
  deadline: number,
): SessionDirectoryDescription | null {
  const matches = (row: { sessionId: string }) =>
    reference.startsWith("~")
      ? sessionSelectorId(row.sessionId) === reference.slice(1)
      : row.sessionId === reference;
  const home = mimiExternalHome(source, options);
  if (source === "codex") {
    const scope = options.scopes.codex;
    if (!scope) return null;
    const { byThread, incomplete } = readCodexRolloutDirectory(
      options.readers,
      home,
      scope,
      deadline,
      matches,
    );
    const group = byThread.values().next().value;
    return group
      ? codexDescription(
          readCodexThreadEvidence(options.readers, group, incomplete, deadline),
          readCodexThreadNames(home),
        )
      : null;
  }
  const [candidate] = discover(source, options, 1, matches);
  if (!candidate) return null;
  const row = externalRow(source, candidate);
  try {
    const present = evidence(options.readers, candidate.file, home, source);
    const initialRequest = excerpt(present.head, "user", true);
    const latestRequest = excerpt(present.tail, "user");
    const latestResult = excerpt(present.tail, "assistant");
    const { steps: openSteps, truncated } = planSteps(present.tail, source);
    return {
      ...row,
      initialRequest,
      latestRequest,
      latestResult,
      openSteps,
      truncated: truncated || present.truncated,
      availability:
        initialRequest || latestRequest || latestResult || openSteps ? "readable" : "unreadable",
    };
  } catch {
    return {
      ...row,
      availability: "unreadable",
      initialRequest: null,
      latestRequest: null,
      latestResult: null,
      openSteps: null,
    };
  }
}

function searchCodex(options: Options, query: string, deadline: number) {
  const matches: SessionDirectoryMatch[] = [];
  if (!options.scopes.codex) return { matches, truncated: false };
  const home = mimiExternalHome("codex", options);
  const { byThread, incomplete } = readCodexRolloutDirectory(
    options.readers,
    home,
    options.scopes.codex,
    deadline,
  );
  const names = byThread.size ? readCodexThreadNames(home) : new Map<string, string>();
  let truncated = incomplete || byThread.size > MIMI_RECENT_SESSION_LIMIT;
  for (const group of [...byThread.values()].slice(0, MIMI_RECENT_SESSION_LIMIT)) {
    if (performance.now() >= deadline) {
      truncated = true;
      break;
    }
    const history = readCodexThreadEvidence(options.readers, group, incomplete, deadline);
    truncated ||= history.truncated;
    const snippets: SessionDirectoryMatch["snippets"] = [];
    const seen = new Set<string>();
    for (const part of history.parts) {
      if (!part) continue;
      let turn = 0;
      const events = part.head === part.tail ? part.head : [...part.head, ...part.tail];
      for (const event of events) {
        if (event.type === "user") turn++;
        if (event.type !== "user" && event.type !== "assistant") continue;
        const snippet = sessionSearchSnippet(event.text, query, turn);
        if (!snippet || seen.has(snippet.text)) continue;
        seen.add(snippet.text);
        snippets.push(snippet);
        if (snippets.length >= MAX_SNIPPETS) break;
      }
      if (snippets.length >= MAX_SNIPPETS) break;
    }
    if (snippets.length) matches.push({ ...codexRow(history, names), snippets });
  }
  return { matches, truncated };
}

const byActivity = (a: SessionDirectoryRow, b: SessionDirectoryRow) =>
  b.updatedAt - a.updatedAt ||
  a.source.localeCompare(b.source) ||
  a.sessionId.localeCompare(b.sessionId);

export async function readMimiSessionDirectory(
  reading: Omit<Options, "scopes">,
  scopes: () => Options["scopes"],
  sessionsDir: string,
  input: MimiSessionDirectoryRead,
): Promise<SessionDirectoryReply> {
  const query = parseSessionDirectoryQuery(input.query);
  const now = Date.now();
  const deadline = performance.now() + SEARCH_BUDGET_MS;
  const since =
    query.action === "list" && input.sinceDays !== undefined
      ? recentRangeStart(input.sinceDays, now)
      : undefined;
  const native = createCodeShellSessionDirectory(sessionsDir, {
    visible: async () => new Set(input.nativeIds),
    since,
  });
  if (query.action === "describe") {
    const ref = parseSessionReference(query.session_id)!;
    if (ref.source === "codeshell") return native(query);
    try {
      return {
        action: "describe",
        session: externalDescription(
          ref.source,
          ref.id,
          { ...reading, scopes: scopes() },
          deadline,
        ),
      };
    } catch {
      return { action: "describe", session: null };
    }
  }

  const cs = await native(query);
  const options = { ...reading, scopes: scopes() };
  const sessions = cs.action === "list" ? cs.sessions : [];
  const found: SessionDirectoryMatch[] = cs.action === "search" ? cs.matches : [];
  let truncated = cs.action !== "describe" && !!cs.truncated;
  for (const source of SOURCES) {
    try {
      if (source === "codex" && query.action === "search") {
        const result = searchCodex(options, query.query.toLowerCase(), deadline);
        found.push(...result.matches);
        truncated ||= result.truncated;
        continue;
      }
      const candidates = discover(
        source,
        options,
        MIMI_RECENT_SESSION_LIMIT + 1,
        since === undefined ? undefined : (_session, time) => time >= since,
      );
      const home = mimiExternalHome(source, options);
      const names =
        candidates.length && source === "codex" ? readCodexThreadNames(home) : undefined;
      truncated ||= candidates.length > MIMI_RECENT_SESSION_LIMIT;
      for (const candidate of uniqueMimiExternalSessions(
        candidates.slice(0, MIMI_RECENT_SESSION_LIMIT),
      )) {
        const row = externalRow(source, candidate, names);
        if (query.action === "list") {
          sessions.push(row);
        } else {
          if (performance.now() >= deadline) {
            truncated = true;
            break;
          }
          try {
            const parts = evidence(options.readers, candidate.file, home, source);
            truncated ||= parts.truncated;
            const snippets: SessionDirectoryMatch["snippets"] = [];
            const events = parts.head === parts.tail ? parts.head : [...parts.head, ...parts.tail];
            let turn = 0;
            for (const event of events) {
              if (event.type === "user") turn++;
              if (event.type !== "user" && event.type !== "assistant") continue;
              const snippet = sessionSearchSnippet(event.text, query.query.toLowerCase(), turn);
              if (snippet) snippets.push(snippet);
              if (snippets.length >= MAX_SNIPPETS) break;
            }
            if (snippets.length) found.push({ ...row, snippets });
          } catch {
            truncated = true;
          }
        }
      }
    } catch {
      // One failed external source does not hide a healthy source or ordinary work.
      truncated = true;
    }
  }
  if (query.action === "list") {
    return {
      action: "list",
      sessions: sessions.sort(byActivity).slice(0, MAX_LIST),
      truncated: truncated || sessions.length > MAX_LIST,
    };
  }
  return {
    action: "search",
    matches: found.sort(byActivity).slice(0, MAX_MATCHES),
    truncated: truncated || found.length > MAX_MATCHES,
  };
}
