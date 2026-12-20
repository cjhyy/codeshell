import {
  DEFAULT_DISCOVER_LIMIT,
  DEFAULT_DISCOVER_SINCE_MS,
  countRelatedSessions,
  discoverRelatedSessions,
  listRelatedCodexSessions,
} from "@cjhyy/code-shell-capability-coding/orchestration";
import type { CliList } from "../../shared/cc-room-reads.js";

/** Full-file scans and JSONL parsing execute on the history worker thread. */
export function externalSessions({ cwd, kind, all }: CliList) {
  const opts = all ? {} : { limit: DEFAULT_DISCOVER_LIMIT, sinceMs: DEFAULT_DISCOVER_SINCE_MS };
  if (kind === "codex") return listRelatedCodexSessions(cwd, opts);
  const sessions = discoverRelatedSessions("claude", cwd, opts);
  return { sessions, total: all ? sessions.length : countRelatedSessions("claude", cwd) };
}
