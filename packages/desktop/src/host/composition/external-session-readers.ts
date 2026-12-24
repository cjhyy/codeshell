import {
  discoverRecentClaudeSessions,
  discoverRecentCodexSessions,
  externalSessionCwdEnabled,
  normalizeExternalSessionCwd,
  parseClaudeTranscriptLine,
  parseCodexTranscriptLine,
  pathWithCommonBins,
} from "@cjhyy/code-shell-capability-coding/orchestration";
import type { ExternalSessionReaders } from "./mimi-external-readers.js";

/** The coding capability's session history, as Mimi's readers take it. */
export const externalSessionReaders: ExternalSessionReaders = {
  discoverRecentClaudeSessions,
  discoverRecentCodexSessions,
  externalSessionCwdEnabled,
  normalizeExternalSessionCwd,
  parseClaudeTranscriptLine,
  parseCodexTranscriptLine,
  pathWithCommonBins,
};
