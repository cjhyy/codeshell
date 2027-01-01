import type {
  SessionItem,
  SessionItemOf,
  SessionTurn,
  SessionV3Params,
  SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";

import type { OptimisticInput } from "../../src/session/client.js";

export type HubSessionPhase = "empty" | "loading" | "failed" | "unpublished" | "ready";
export type HubItemRange = NonNullable<SessionV3Params<"session-v2/items/read">["range"]>;
export type HubItemRangePart = NonNullable<SessionV3Result<"session-v2/items/read">["range"]>;
export type HubItemsRead = Pick<SessionV3Result<"session-v2/items/read">, "data" | "missing">;

/** A message this browser submitted that the Host has not shown as an item yet. */
export interface HubOptimisticInput {
  clientMessageId: string;
  text: string;
  attachmentNames?: readonly string[];
  status: OptimisticInput["status"];
}

/**
 * The controlled v3 view of one opened Host Session. The adapter owns opening,
 * paging, subscription and optimistic inputs; the transcript only renders it.
 *
 * Binding a shared-client `SessionView` (next batch):
 * `{ hostId: connection.hostId, sessionId, generation: incarnation ?? phase,
 *    phase: state.phase, turns: state.turns, items: state.visibleItems,
 *    optimistic: state.optimistic mapped to text, hasOlder: state.hasOlder,
 *    loadOlder: () => view.older(), retry: () => view.refresh(),
 *    readItems: (r) => view.readItems(r), readRange: view.readRange.bind(view) }`.
 */
export interface HubSessionFeed {
  hostId: string;
  sessionId: string;
  /** Changes whenever the view is reopened (new incarnation, revocation, project). */
  generation: string;
  phase: HubSessionPhase;
  error?: string;
  turns: readonly SessionTurn[];
  /** Top-level visible items, already deduplicated by the shared client. */
  items: readonly SessionItem[];
  optimistic?: readonly HubOptimisticInput[];
  hasOlder?: boolean;
  loadingOlder?: boolean;
  olderError?: string;
  loadOlder?: () => Promise<unknown>;
  loadLatest?: () => Promise<void>;
  /** Reads every item of a turn whose summary left some replies out. */
  expandTurn?: (turnId: string) => Promise<void>;
  /** No group of the turn is open any more: its steps may come as lines again. */
  collapseTurn?: (turnId: string) => Promise<void>;
  retry?: () => void;
  readItems?: (request: { turnId: string; itemIds: string[] }) => Promise<HubItemsRead>;
  readRange?: (
    turnId: string,
    itemId: string,
    range: HubItemRange,
  ) => Promise<{ part: HubItemRangePart; next?: HubItemRange }>;
  listChildren?: (
    parentItemId: string,
    cursor?: string,
  ) => Promise<SessionV3Result<"session-v2/items/list">>;
  openSubAgent?: (item: SessionItemOf<"subAgent">) => void;
}
