import type { ApprovalRequestEnvelope } from "../preload/types";
export type {
  ActiveGoal,
  GoalUserQuestion,
  AgentMessage,
  AskUserMessage,
  AskUserOption,
  AssistantMessage,
  ContextBoundaryMessage,
  ExternalFileOrigin,
  FileEditEntry,
  FilesChangedSummaryMessage,
  GoalProgressMessage,
  Message,
  SessionFileDiff,
  SystemMessage,
  TaskListMessage,
  ThinkingMessage,
  ToolImageBlock,
  ToolMessage,
  ToolStatus,
  TurnEndMessage,
  TurnUsageMessage,
  UserMessage,
} from "./messageTypes";

/**
 * Whose question a card answers. Another session may reuse the request id, so
 * a card says which session asked (`engineSessionId`, when it was stamped)
 * and the surface rendering it adds the bucket it shows.
 */
export interface AskUserAnswerOrigin {
  bucket?: string;
  engineSessionId?: string;
}

export type AskUserAnswerHandler = (
  requestId: string,
  answer: string,
  skip?: boolean,
  origin?: AskUserAnswerOrigin,
) => void | Promise<void>;

export type ApprovalState = ApprovalRequestEnvelope | null;
