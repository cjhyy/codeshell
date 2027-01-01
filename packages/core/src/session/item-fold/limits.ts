/**
 * Limits and closed vocabularies shared by the Session v3 contract and the
 * item fold. They live in the session layer so the protocol schema (a higher
 * layer) can import the values, while the fold only type-imports the protocol.
 */
export const sessionItemTypes = [
  "userMessage",
  "agentMessage",
  "reasoning",
  "commandExecution",
  "fileChange",
  "fileRead",
  "search",
  "webSearch",
  "mcpToolCall",
  "toolCall",
  "subAgent",
  "todoList",
  "question",
  "approval",
  "goal",
  "contextCompaction",
  "notice",
] as const;
export type SessionItemType = (typeof sessionItemTypes)[number];

/** Presentation a tool definition may declare. Undeclared tools are `toolCall`. */
export const toolPresentations = [
  "commandExecution",
  "fileChange",
  "fileRead",
  "search",
  "webSearch",
  "mcpToolCall",
  "question",
  "todoList",
  "subAgent",
  "toolCall",
] as const;
export type ToolPresentation = (typeof toolPresentations)[number];

export const sessionItemStatuses = [
  "inProgress",
  "completed",
  "failed",
  "declined",
  "waiting",
] as const;
export type SessionItemStatus = (typeof sessionItemStatuses)[number];

export const sessionTurnStatuses = ["inProgress", "completed", "interrupted", "failed"] as const;
export type SessionTurnStatus = (typeof sessionTurnStatuses)[number];

/** The four producers whose events reach one Session output journal. */
export const sessionItemChannels = [
  "native",
  "externalRuntime",
  "roomAgent",
  "fileTracker",
] as const;
export type SessionItemChannel = (typeof sessionItemChannels)[number];

export const sessionItemLimits = {
  /** One large field (command output, tool result, diff, message text), in UTF-8 bytes. */
  largeField: 64 * 1024,
  /** All diffs of one `fileChange` item together; later files keep only their counts. */
  itemDiffBudget: 4 * 64 * 1024,
  filesPerChange: 512,
  turnToolCalls: 4096,
  summaryUserText: 1024,
  summaryAgentText: 2048,
  /** JSON of the replies before the last one in a turn's summary, newest first. */
  summaryReplyBytes: 32 * 1024,
  turnsPageDefault: 25,
  turnsPageMax: 100,
  itemsPageDefault: 50,
  itemsPageMax: 200,
  itemsReadMax: 100,
  pageBytes: 1024 * 1024,
  readRangeBytes: 256 * 1024,
  toolImages: 12,
  /** Upper bound for one encoded image: the entire journal event budget. */
  toolImageBytes: 16 * 1024 * 1024,
  attachmentsPerMessage: 12,
  attachmentBytes: 20 * 1024 * 1024,
  changesBudgetEntries: 500,
  changesBudgetBytes: 1024 * 1024,
  remoteSubscriptions: 4,
  localDeltaMs: 50,
  relayDeltaMs: 250,
  relayDeltaBytes: 16 * 1024,
  liveOutputBytes: 256 * 1024,
  notificationBacklog: 4096,
  pollMs: 1500,
  /** `turn.stats.changedFiles.names` and other per-turn display lists. */
  statNames: 20,
  /** The step index of one turn: its newest groups, and the running steps each names. */
  stepGroups: 64,
  stepOpenItems: 16,
  /** Sub-agents a summary lists, newest first, and how much of each task it shows. */
  summaryAgents: 32,
  summaryAgentTask: 512,
  /** The web pages one turn lists, and how much of each address and title. */
  turnSources: 100,
  turnSourceBytes: 24 * 1024,
  sourceUrl: 2048,
  sourceTitle: 200,
  sourceRedirects: 5,
  todoItems: 256,
  pendingRequests: 64,
} as const;

/** Fold-state bounds. Evictions are first-in-first-out, so replay is deterministic. */
export const foldStateLimits = {
  closedTurns: 64,
  closedAgents: 256,
  settledWork: 128,
  replayedIds: 512,
  userItemsPerTurn: 64,
  /** Replay keys only. Waiting requests themselves are retained until resolved. */
  waitingRequests: 256,
} as const;
