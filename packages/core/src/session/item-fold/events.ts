/**
 * Events and event fields the item fold needs beyond today's `StreamEvent`.
 * Declarations only: producers are wired in later steps. The five new events
 * stay outside the `StreamEvent` union so existing exhaustive consumers keep
 * compiling; the fold accepts `FoldEvent`.
 */
import type { StreamEvent, TerminalReason, TurnCompletionKind, TurnOutcome } from "../../types.js";
import type { StreamEventMetadata } from "../../protocol/stream-event.js";
import type { SessionItemChannel } from "./limits.js";

/**
 * Which producer wrote this event and, for an external CLI, the CLI's own
 * stable identity of the item it belongs to (a Codex item id, a Claude Code
 * message uuid). Absent means the native engine.
 *
 * A type alias, not an interface: `StreamEvent` must stay assignable to
 * `Record<string, unknown>` for the hosts that pass events through as data.
 */
export type SessionItemEventMetadata = {
  itemSource?: {
    channel: SessionItemChannel;
    itemId?: string;
    /** Claude messages can contain multiple independently streamed content blocks. */
    blockIndex?: number;
  };
};

export type UserMessageDisplayPayload = {
  /** deliverAsyncUserAnswer must carry this through both steer and new-turn admission. */
  asyncAnswer?: { requestId: string; answer: string };
  /** Host-only attachment custody. Remote Item projection omits storage names and digests. */
  historyAttachments?: import("../history-attachments.js").HistoryAttachmentInput;
  /** Journal replay projection. Image bytes remain in the canonical input. */
  transcriptMessage?: {
    cwd?: string;
    content:
      | string
      | (
          | { type: "text"; text: string }
          | { type: "image"; source: { media_type: string; byteLength: number } }
        )[];
    displayText?: string;
  };
  /** Browser-projected attachment display metadata, never file contents. */
  attachments?: {
    name: string;
    size: number;
    path?: string;
    absPath?: string;
    mime?: string;
  }[];
};

/** Per-run usage recorded once on the top-level `turn_complete`. */
export type TurnUsage = {
  promptTokens?: number;
  completionTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  totalTokens?: number;
};

export type WorktreeDisposition = "kept" | "detached" | "discarded";

export type BackgroundWorktree = {
  path?: string;
  branch?: string;
  disposition?: WorktreeDisposition;
};

export type BackgroundWorkKind = "agent" | "shell" | "video" | "cc";

export type ApprovalDecision = "approved" | "denied" | "expired" | "cancelled";
export type ApprovalDecider =
  | { kind: "user"; surface: "desktop" | "mobile" | "hub" | "tui" | "im" | "other" }
  | { kind: "timeout" }
  | { kind: "host" };

type Meta = StreamEventMetadata & SessionItemEventMetadata;

export type SessionItemEvent = Meta &
  (
    | {
        type: "approval_requested";
        requestId: string;
        toolName: string;
        /** What the tool is about to do, already safe to show. */
        action: string;
        risk?: "low" | "medium" | "high";
        toolCallId?: string;
        agentId?: string;
      }
    | {
        type: "approval_resolved";
        requestId: string;
        decision: ApprovalDecision;
        decidedBy: ApprovalDecider;
        agentId?: string;
      }
    | {
        type: "question_closed";
        requestId: string;
        outcome: "cancelled" | "withdrawn" | "session_closed";
        agentId?: string;
      }
    | {
        type: "background_work_started";
        workId: string;
        /** The tool call that launched it. */
        toolCallId: string;
        workKind: BackgroundWorkKind;
        description: string;
        /** False for a foreground DriveAgent, which reports the same pair of events. */
        background: boolean;
        cli?: string;
        /** Native agent identity for `agent`, otherwise the agent owning the launch. */
        agentId?: string;
        isolation?: "none" | "worktree";
        worktree?: BackgroundWorktree;
        cwd?: string;
        originClientMessageId?: string;
      }
    | {
        type: "background_work_updated";
        workId: string;
        externalSessionId?: string;
        worktree?: BackgroundWorktree;
      }
  );

export type FoldEvent = StreamEvent | SessionItemEvent;

/** A journal position. Uncommitted live deltas reuse the last committed one. */
export interface FoldInput {
  event: FoldEvent;
  ordinal: number;
}

export type TurnCompleteEvent = {
  type: "turn_complete";
  reason: TerminalReason;
  /** Final run result, after tool/steer/Goal continuations have settled. */
  text?: string;
  /** True only when text is a shortened copy of the streamed answer, never a correction. */
  textTruncated?: true;
  completionKind?: TurnCompletionKind;
  backgroundWaitId?: string;
  outcome?: TurnOutcome;
  agentId?: string;
  /** Whole logical submission timing, independent of individual tool spans. */
  startedAt?: number;
  completedAt?: number;
  /** Monotonic elapsed milliseconds; unaffected by wall-clock adjustments. */
  durationMs?: number;
  /** This run's own usage, never the Session's cumulative counters. */
  usage?: TurnUsage;
};
