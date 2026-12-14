import type { LatestAssistantText, LatestWorkContext } from "./disclosure/latest-result.js";
import type { SessionSearchSnippet } from "./disclosure/search.js";
import type { SessionTodoItem } from "./disclosure/todo-snapshot.js";

export const PET_SESSIONS_READ_ACTION = "pet.sessions.read";
export type SessionSource = "codeshell" | "claude" | "codex";
const prefix = { codeshell: "cs", claude: "cc", codex: "codex" } as const;
const nativeId = /^[A-Za-z0-9_-]{1,128}$/u;
const externalId = /^[A-Za-z0-9_.-]{1,256}$/u;
const qualifiedAlias = /^~session-[a-f0-9]{20}$/u;
const SESSION_REFERENCE_MAX_LENGTH = 128;

export function sessionReference(source: SessionSource, id: string, selector: string): string {
  const head = prefix[source];
  return `${head}:${head.length + 1 + id.length <= SESSION_REFERENCE_MAX_LENGTH ? id : `~${selector}`}`;
}

export function parseSessionReference(
  reference: string,
): { source: SessionSource; id: string } | null {
  const at = reference.indexOf(":");
  const key = at === -1 ? "cs" : reference.slice(0, at);
  const id = reference.slice(at + 1);
  if (key === "cs" && (nativeId.test(id) || (at !== -1 && qualifiedAlias.test(id))))
    return { source: "codeshell", id };
  if ((externalId.test(id) && id !== "." && id !== "..") || qualifiedAlias.test(id)) {
    if (key === "cc") return { source: "claude", id };
    if (key === "codex") return { source: "codex", id };
  }
  return null;
}

export type SessionDirectoryQuery =
  | { action: "list" }
  | { action: "search"; query: string }
  | { action: "describe"; session_id: string };

export function parseSessionDirectoryQuery(input: unknown): SessionDirectoryQuery {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Sessions requires an action.");
  }
  const args = input as Record<string, unknown>;
  const keys = Object.keys(args);
  if (args.action === "list") {
    if (keys.length === 1) return { action: "list" };
    throw new TypeError("Sessions list accepts no other arguments.");
  }
  if (
    args.action === "search" &&
    keys.length === 2 &&
    typeof args.query === "string" &&
    args.query.length <= 128 &&
    args.query.trim()
  ) {
    return { action: "search", query: args.query.trim() };
  }
  if (
    args.action === "describe" &&
    keys.length === 2 &&
    typeof args.session_id === "string" &&
    args.session_id.length <= SESSION_REFERENCE_MAX_LENGTH &&
    parseSessionReference(args.session_id.trim())
  ) {
    return { action: "describe", session_id: args.session_id.trim() };
  }
  throw new TypeError(
    "Sessions accepts list, search with a keyword, or describe with a session ID.",
  );
}

export interface SessionDirectoryRow {
  source: SessionSource;
  /** Backing identity. For external rows the tool exposes only the qualified reference. */
  sessionId: string;
  title: string;
  cwd: string | null;
  updatedAt: number;
  status?: string;
}

export interface SessionDirectoryMatch extends SessionDirectoryRow {
  snippets: SessionSearchSnippet[];
}

export interface SessionDirectoryDescription extends SessionDirectoryRow, LatestWorkContext {
  availability: "readable" | "unreadable";
  initialRequest: LatestAssistantText | null;
  /** Null means the source has no observed step snapshot. */
  openSteps: SessionTodoItem[] | null;
  truncated?: boolean;
}

export type SessionDirectoryReply =
  | { action: "list"; sessions: SessionDirectoryRow[]; truncated?: boolean }
  | { action: "search"; matches: SessionDirectoryMatch[]; truncated: boolean }
  | { action: "describe"; session: SessionDirectoryDescription | null };

export type SessionDirectoryReader = (
  query: SessionDirectoryQuery,
  callerSessionId?: string,
) => Promise<SessionDirectoryReply>;
