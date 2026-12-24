/** Reads of the Claude Code / Codex session history, supplied by the loading Host. */
export type ExternalSessionEvent =
  | { type: "user"; text: string }
  | { type: "assistant"; text: string }
  | {
      type: "tool";
      id?: string;
      name: string;
      summary: string;
      args?: Record<string, unknown>;
    }
  | { type: "tool_result"; id?: string; result: string; isError: boolean }
  | { type: "turn_end"; reason: string };

/**
 * Registered roots use longest-ancestor matching; sessions outside every
 * registered root follow includeUnregistered.
 */
export interface ExternalSessionScope {
  includeUnregistered: boolean;
  projectRoots: readonly { cwd: string; enabled: boolean }[];
}

/** What a discovery `include` filter sees, before any content is read. */
export interface ExternalSessionIdentity {
  sessionId: string;
  cwd: string;
  entrypoint?: string;
  originator?: string;
}

export interface ExternalSessionCandidate extends ExternalSessionIdentity {
  file: string;
  /** The file mtime: the listing's order and paging position. */
  lastModified: number;
  /** Claude Code: the newest message's own time. */
  lastMessageAt?: number;
  firstMessage: string;
}

export interface ExternalSessionDiscovery {
  sinceMs?: number;
  limit?: number;
  now?: number;
  include?: (session: ExternalSessionIdentity, mtimeMs: number) => boolean;
}

export type DiscoverExternalSessions = (
  query: ExternalSessionDiscovery,
  home: string,
  scope: ExternalSessionScope,
) => ExternalSessionCandidate[];

export interface ExternalSessionReaders {
  discoverRecentClaudeSessions: DiscoverExternalSessions;
  discoverRecentCodexSessions: DiscoverExternalSessions;
  parseClaudeTranscriptLine(line: string): ExternalSessionEvent[];
  parseCodexTranscriptLine(line: string): ExternalSessionEvent[];
  /** PATH for starting an installed CLI from a GUI process. */
  pathWithCommonBins(): string;
  externalSessionCwdEnabled(cwd: string, scope: ExternalSessionScope): boolean;
  normalizeExternalSessionCwd(cwd: string): string;
}
