import type { FoldContext, FoldTarget } from "./context.js";
import { foldStateLimits } from "./limits.js";
import type { FoldScope } from "./types.js";

type Segment = { itemId: string; length: number; first: number; second: number };

/**
 * A terminal event can repeat a complete segment sealed before a tool. A
 * streaming fingerprint lets us recognize that duplicate across JSON restarts
 * without retaining the text or rescanning the prefix on every delta.
 */
function extend(itemId: string, body: string, prior?: Segment): Segment {
  let first = prior?.first ?? 2166136261;
  let second = prior?.second ?? 5381;
  for (let i = 0; i < body.length; i++) {
    const unit = body.charCodeAt(i);
    first = Math.imul(first ^ unit, 16777619);
    second = (Math.imul(second, 33) ^ unit) >>> 0;
  }
  return { itemId, length: (prior?.length ?? 0) + body.length, first, second };
}

export function trackReply(scope: FoldScope, itemId: string, text: string, offset?: number): void {
  const prior =
    offset !== undefined && scope.lastReply?.itemId === itemId ? scope.lastReply : undefined;
  const fresh = prior ? text.slice(Math.max(0, prior.length - offset!)) : text;
  scope.lastReply = extend(itemId, fresh, prior);
  scope.replyId = itemId;
  // While a request is in flight, the reply is always one of its own items.
  if (scope.request) scope.request.replied = true;
}

export function terminalSegment(scope: FoldScope, text: string | undefined): string | undefined {
  if (scope.replyId) return scope.replyId;
  const last = scope.lastReply;
  if (!last || !text || last.length !== text.length) return;
  const copy = extend(last.itemId, text);
  if (last.first === copy.first && last.second === copy.second) return last.itemId;
}

/** A message UUID can carry both reasoning and answer text. Prefer the
 * producer's block index. Otherwise preserve the first id and disambiguate
 * the second kind consistently when the transcript is replayed. */
export function segmentId(
  c: FoldContext,
  target: FoldTarget,
  stable: string | undefined,
  type: "agentMessage" | "reasoning",
) {
  if (stable === undefined) return;
  const id = c.childId(target, stable);
  const keys = (target.scope.segmentKeys ??= []);
  const first = keys.find((entry) => entry.id === id);
  if (first) return first.type === type ? id : `${id}:${type}`;
  keys.push({ id, type });
  if (keys.length > foldStateLimits.replayedIds) keys.shift();
  return id;
}

/**
 * The turn ended before its output was delivered. Its open segments are
 * finished for display, but they stay addressable so late output of the same
 * request continues at the original offset or corrects it in place. They are
 * not yet marked replayed: only a later boundary seals them. The request
 * itself is already of fixed size.
 */
export function holdSegments(c: FoldContext, turnId: string, scope: FoldScope): void {
  for (const key of ["reasoning", "text"] as const) {
    const open = scope[key];
    if (!open || open.done) continue;
    open.done = true;
    c.patch(turnId, open.itemId, {
      status: "completed",
      ...(c.at !== undefined ? { completedAt: c.at } : {}),
    });
  }
}

const TEXT_KINDS = ["reasoning", "agentMessage"] as const;

/** A request starts placing items here. A segment boundary closes what came before. */
export function startRequest(c: FoldContext, scope: FoldScope, messageId?: string): void {
  scope.request = {
    ...(messageId !== undefined ? { messageId } : {}),
    from: c.position(),
    base: {
      agentMessage: scope.counters.agentMessage ?? 0,
      reasoning: scope.counters.reasoning ?? 0,
    },
    shown: { agentMessage: 0, reasoning: 0 },
  };
}

/** A text or reasoning item placed in this scope belongs to its request. */
export function placeText(
  scope: FoldScope,
  itemId: string,
  type: "agentMessage" | "reasoning",
  derived: boolean,
): void {
  const request = scope.request;
  if (!request) return;
  request.shown[type]++;
  if (type === "agentMessage") request.first ??= itemId;
  if (!derived) request.unnamed = true;
}

/** Answer items of the request a whole message belongs to: how many, and the first. */
export function ownAnswers(
  scope: FoldScope,
  messageId: string | undefined,
): { count: number; first?: string } {
  const request = scope.request;
  if (!request || (messageId !== undefined && request.messageId !== messageId)) return { count: 0 };
  return { count: request.shown.agentMessage, first: request.first };
}

/**
 * Removes every text and reasoning item the request placed in this layer of
 * the turn, however many, across tools and blocks. Native items are named from
 * the scope's counters; producer ids are reached by position. Earlier requests,
 * tools, user messages and other layers are untouched, and the request starts
 * over at this point for the retry.
 */
export function revokeRequest(c: FoldContext, target: FoldTarget): void {
  const { scope, turnId, parent } = target;
  const request = scope.request!;
  const owner = parent?.agentId ?? turnId;
  const itemIds: string[] = [];
  for (const type of TEXT_KINDS)
    for (let n = request.base[type]; n < (scope.counters[type] ?? 0); n++)
      itemIds.push(`${owner}:${type}:${n}`);
  if (request.shown.agentMessage + request.shown.reasoning > 0) {
    c.ops.push({
      op: "removeItems",
      turnId,
      itemIds,
      ordinal: c.ordinal,
      ...(request.unnamed
        ? {
            since: {
              ...request.from,
              ...(parent ? { parentItemId: parent.agent.itemId } : {}),
            },
          }
        : {}),
    });
    for (const type of TEXT_KINDS)
      if (request.shown[type]) c.count(turnId, parent, type, -request.shown[type]);
  }
  // Whatever text is open, and the reply, were placed by this request.
  delete scope.text;
  delete scope.reasoning;
  delete scope.replyId;
  if (request.replied) delete scope.lastReply;
  startRequest(c, scope, request.messageId);
}
