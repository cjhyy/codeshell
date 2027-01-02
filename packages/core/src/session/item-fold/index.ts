/**
 * Stream events → turns and typed items. See `fold.ts` for the contract.
 *
 *   const state = stored ? parseFoldState(stored, sessionId) : createFoldState(sessionId);
 *   const ops = foldEvent(state, { event, ordinal });   // per journal event
 *   // apply `ops` and store serializeFoldState(state) in the same transaction
 */
export {
  createFoldState,
  foldEvent,
  foldEvents,
  parseFoldState,
  serializeFoldState,
} from "./fold.js";
export {
  appendLargeText,
  applyFoldOps,
  boundedArguments,
  createFoldSnapshot,
  boundedText,
  hasFollowUps,
  listChildren,
  listTurns,
  removedItemIds,
  summarizeTurn,
  summaryAgent,
  summaryReplies,
} from "./apply.js";
export { mergeSources } from "./sources.js";
export { browserHandoff, type BrowserHandoff } from "./browser.js";
export { stepFact, stepGroups, stepIndex, stepRole, type StepRole, type StepRow } from "./steps.js";
export {
  claudeCodeToolPresentation,
  codexItemPresentation,
  fallbackPresentation,
  nativeToolPresentation,
  redactEventForJournal,
  removesHistory,
  selectItemId,
} from "./presentation.js";
export {
  foldStateLimits,
  sessionItemChannels,
  sessionItemLimits,
  sessionItemStatuses,
  sessionItemTypes,
  sessionTurnStatuses,
  toolPresentations,
} from "./limits.js";
export type {
  SessionItemChannel,
  SessionItemStatus,
  SessionItemType,
  SessionTurnStatus,
  ToolPresentation,
} from "./limits.js";
export type {
  ApprovalDecider,
  ApprovalDecision,
  BackgroundWorkKind,
  BackgroundWorktree,
  FoldEvent,
  FoldInput,
  SessionItemEvent,
  SessionItemEventMetadata,
  TurnUsage,
  WorktreeDisposition,
} from "./events.js";
export type {
  FoldOp,
  FoldSnapshot,
  FoldState,
  ItemPatch,
  ItemPosition,
  TurnPatch,
  TurnRow,
} from "./types.js";
