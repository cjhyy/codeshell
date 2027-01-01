import type {
  LargeText,
  SessionItem,
  SessionTurn,
  TurnStats,
} from "../../protocol/session-v3-items.js";
import type { BackgroundWorktree } from "./events.js";
import type { SessionItemChannel, SessionItemType } from "./limits.js";

export type TurnRow = Omit<SessionTurn, "items" | "itemsView" | "steps">;

type KeysOfUnion<T> = T extends T ? keyof T : never;
type FieldOf<K extends PropertyKey> =
  Extract<SessionItem, { [P in K]?: unknown }> extends infer Item
    ? Item extends { [P in K]?: infer Value }
      ? Value
      : never
    : never;
/** Any item field except its address, type and first position. */
export type ItemPatch = {
  [K in Exclude<
    KeysOfUnion<SessionItem>,
    | "itemId"
    | "turnId"
    | "type"
    | "ordinal"
    | "ordinalInFrame"
    | "updatedOrdinal"
    | "parentItemId"
    | "source"
  >]?: FieldOf<K>;
};
export type TurnPatch = Partial<Omit<TurnRow, "turnId" | "ordinal" | "updatedOrdinal">>;

/**
 * What one event does to the index. The projector applies these to SQLite and
 * the live layer turns the same list into notifications, so both agree.
 *
 * - `upsertItem` on an existing id replaces it but keeps its first position,
 *   `ordinal` and `ordinalInFrame`. No patch can move an item either.
 * - `appendItem.offset` is where `delta` starts in the field's full text.
 * - A patch for an item or turn that is not there is dropped.
 */
export type FoldOp =
  | { op: "startTurn"; turn: TurnRow }
  | { op: "patchTurn"; turnId: string; updatedOrdinal: number; fields: TurnPatch }
  | { op: "endTurn"; turnId: string; updatedOrdinal: number; fields: TurnPatch }
  | { op: "upsertItem"; item: SessionItem }
  | {
      op: "patchItem";
      turnId: string;
      itemId: string;
      updatedOrdinal: number;
      fields: ItemPatch;
      /** Remove stale launch fields when the real worker takes ownership. */
      clear?: (keyof ItemPatch)[];
      /** A receipt that arrived before registration was temporarily indexed by work id. */
      receiptFrom?: { turnId: string; itemId: string };
    }
  | {
      op: "appendItem";
      turnId: string;
      itemId: string;
      updatedOrdinal: number;
      field: "text";
      offset: number;
      delta: string;
    }
  | {
      op: "removeItems";
      turnId: string;
      itemIds: string[];
      ordinal: number;
      /**
       * Also every text and reasoning item of one layer of the turn (the top
       * level, or the children of `parentItemId`) first placed at or after this
       * position. A revoked request names its items this way when some of them
       * carry a producer's own id. Resolve it with `removedItemIds`.
       */
      since?: ItemPosition & { parentItemId?: string };
    };

/** Where an item was first placed: `ordinal`, then `ordinalInFrame`. */
export interface ItemPosition {
  ordinal: number;
  ordinalInFrame: number;
}

type TextKinds = { agentMessage: number; reasoning: number };

/**
 * The model request in flight in one scope, in a fixed size. Its text and
 * reasoning are exactly the items this scope placed since `from`: a new
 * request is a segment boundary, and nothing else places text in a scope.
 */
export interface ModelRequest {
  messageId?: string;
  /** Position of the first item it may place. */
  from: ItemPosition;
  /** The scope's derived-id counters at `from`: its native items are named from here on. */
  base: TextKinds;
  /** Its text and reasoning items still shown, for the turn's counts. */
  shown: TextKinds;
  /** Its first answer item, when it has one. */
  first?: string;
  /** Some of its items have a producer's own id, so only `from` reaches them. */
  unnamed?: true;
  /** The reply fingerprint has moved to one of its items. */
  replied?: true;
}

export interface OpenText {
  itemId: string;
  length: number;
  channel: SessionItemChannel;
  /** Created in a turn that had already ended, so it never was in progress. */
  done?: true;
}

export interface OpenTool {
  uiVisibility?: "milestones" | "full";
  browser?: import("./browser.js").BrowserActivity;
  browserName?: string;
  handoff?: true;
  itemId: string;
  type: SessionItemType;
  settled?: true;
  provisional?: true;
  suppressed?: true;
  withheld?: true;
  /** A `subAgent` or `todoList` tool call: its item comes from the events it causes. */
  hidden?: true;
  /** A hidden spawn that did produce its agent or work item. */
  bound?: true;
  declined?: true;
  /** Background work now owns this item's completion. */
  workId?: string;
}

/** Text segmentation and open tools of the turn itself or of one sub-agent. */
export interface FoldScope {
  counters: Record<string, number>;
  /** Last assistant segment still eligible for the terminal response. */
  replyId?: string;
  lastReply?: { itemId: string; length: number; first: number; second: number };
  requestsSeen?: string[];
  approvalsSeen?: string[];
  revokedTools?: string[];
  segmentKeys?: { id: string; type: "reasoning" | "agentMessage" }[];
  text?: OpenText;
  reasoning?: OpenText;
  /** The model request in flight: what a tombstone for its message id revokes. */
  request?: ModelRequest;
  tools: Record<string, OpenTool>;
  todo?: true;
}

export interface FoldTurn {
  turnId: string;
  closed: boolean;
  scope: FoldScope;
  stats: TurnStats;
  diffFiles?: { capturedAt?: number; paths: string[]; added: number; removed: number; cwd: string };
  workFiles?: { workId: string; paths: string[]; cwd?: string }[];
  firstUserItemId?: string;
  /** Client id of the first user message, to attribute late background results. */
  clientMessageId?: string;
  userIds: string[];
  /** Finished items of an external CLI, so a replay after takeover is skipped. */
  seen: string[];
  lastError?: LargeText;
  hasStart?: true;
}

export interface FoldAgent {
  turnId: string;
  itemId: string;
  parentAgentId?: string;
  scope: FoldScope;
  childCount: number;
  suppressed?: true;
  done: boolean;
  background?: true;
  /** Counted in its turn's `backgroundRunning`. */
  counted?: true;
}

export interface FoldWork {
  turnId: string;
  itemId: string;
  itemType: SessionItemType;
  done: boolean;
  /** A terminal item seen without its registration. */
  unbound?: true;
  foreground?: true;
  /** Closed with the parent. One actual completion may still replace this fallback. */
  provisionalFailure?: true;
  /** Native sub-agent work settles through its agent record. */
  agentId?: string;
  counted?: true;
  isolated?: true;
  cwd?: string;
  worktree?: BackgroundWorktree;
  /** A `fileChange` item was written for this work's files. */
  files?: number;
}

export interface FoldRequest {
  turnId: string;
  itemId: string;
  toolCallId?: string;
  agentId?: string;
}

/**
 * Plain JSON. Pending owners survive until resolution, settled history uses
 * `foldStateLimits`. User, assistant and tool bodies live in the ops.
 */
export interface FoldState {
  version: 1;
  sessionId: string;
  turns: Record<string, FoldTurn>;
  browserSettlements?: import("./browser-work.js").BrowserSettlement[];
  browserOwners?: import("./browser-work.js").BrowserOwner[];
  childBoundary?: number;
  /** The turn that unanchored events attach to. */
  latestTurnId?: string;
  /**
   * The frame being folded and how many items it has created. Live deltas
   * reuse the last committed ordinal, so the count runs on across events.
   */
  frame: { ordinal: number; next: number };
  /** Every other remembered turn, oldest first. Pending owners are pinned. */
  retiredTurns: string[];
  agents: Record<string, FoldAgent>;
  agentOrder: string[];
  works: Record<string, FoldWork>;
  workOrder: string[];
  questions: Record<string, FoldRequest>;
  approvals: Record<string, FoldRequest>;
}

export interface FoldSnapshot {
  turns: Record<string, TurnRow>;
  items: Record<string, Record<string, SessionItem>>;
  removed: { turnId: string; itemId: string; removedOrdinal: number }[];
}

export type { LargeText };
