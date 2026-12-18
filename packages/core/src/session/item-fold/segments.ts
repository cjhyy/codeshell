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
 * not yet marked replayed: only a later boundary seals them. The request keeps
 * just its text items, which is all a late message or tombstone consults.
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
  const request = scope.request;
  if (request)
    request.items = request.items
      .filter((item) => item.type === "agentMessage" || item.type === "reasoning")
      .slice(-foldStateLimits.replayedIds);
}
