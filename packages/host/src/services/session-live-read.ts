import {
  parseFoldState,
  sessionAccessRevoked,
  sessionDirectoryChanged,
  type FoldState,
  type SessionV3Notification,
  type SessionV3Params,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import { DirectoryError } from "./session-directory-service.js";
import type {
  SessionHistoryReadCommand,
  SessionHistoryReadReply,
} from "./session-history-commands.js";
import { openSessionHistory } from "./session-history-open.js";
import { recoverSessionHistory } from "./session-history-recovery.js";

export type LiveParams = SessionV3Params<"session-v2/sessions/subscribe">;
type Changes = Exclude<SessionV3Result<"session-v2/sessions/changes">, { reset: true }>;
export type LiveStatus = SessionV3Notification<"session-v2/session/status">["status"];
export interface LiveBatch extends Pick<Changes, "turns" | "items" | "removed"> {
  watermark: number;
  scope: string;
  status?: LiveStatus;
  state?: FoldState;
  hash?: string;
  identity?: string;
  expiresAt?: number;
  advanced?: boolean;
  assertCurrent(): void;
}
type Options = Omit<Parameters<typeof openSessionHistory>[0], "params" | "read"> & {
  read<C extends SessionHistoryReadCommand>(command: C): Promise<SessionHistoryReadReply<C>>;
  assertCurrent(): void;
};
const changed = () => new DirectoryError(sessionDirectoryChanged, "会话已变化，请重新打开");

/** Drain an entire bounded changes round before accepting a subscription. The
 * checkpoint used for speculative text must correspond to exactly that head. */
export async function readLiveChanges(
  params: LiveParams,
  options: Pick<Options, "context" | "read" | "assertCurrent">,
): Promise<LiveBatch> {
  const { hostId, sessionId, incarnation } = params;
  const { context, read } = options;
  const batch: LiveBatch = {
    scope: JSON.stringify([context.hostId, context.expectedCoverageIdentity, context.access]),
    turns: [],
    items: [],
    removed: [],
    watermark: params.since,
    assertCurrent: options.assertCurrent,
  };
  let since: number | string = params.since;
  for (;;) {
    const answer = await recoverSessionHistory(
      context,
      { hostId, sessionId, incarnation, since },
      read,
    );
    if ("error" in answer) throw new DirectoryError(answer.error.code, answer.error.message);
    const page = answer.result;
    if (page.reset) throw changed();
    batch.turns.push(...page.turns);
    batch.items.push(...page.items);
    batch.removed.push(...page.removed);
    if (typeof page.next === "number") {
      batch.watermark = page.next;
      break;
    }
    since = page.next;
  }
  return batch;
}
export async function readSessionLive(
  params: LiveParams,
  options: Options,
  refresh = true,
): Promise<LiveBatch> {
  const { hostId, sessionId, incarnation } = params;
  const { context } = options;
  // A concurrent atomic state commit can invalidate Core's metadata stamp.
  // Repeat the complete worker check once under the same grant. A second
  // failure is terminal, as are gaps, expired streams and rejected addresses.
  async function read<C extends SessionHistoryReadCommand>(
    command: C,
  ): Promise<SessionHistoryReadReply<C>> {
    const reply = await options.read(command);
    if (
      reply.status !== "unavailable" &&
      !(reply.status === "sourceFailed" && reply.cause !== "gap")
    )
      return reply;
    options.assertCurrent();
    return options.read(command);
  }
  const batch = await readLiveChanges(params, { ...options, read });
  if (refresh || batch.watermark !== params.since) {
    const opened = await openSessionHistory({
      ...options,
      read,
      params: { hostId, sessionId, initialTurnsPage: { limit: 1, itemsView: "notLoaded" } },
    });
    const { answer } = opened;
    if ("error" in answer) throw new DirectoryError(answer.error.code, answer.error.message);
    if (answer.result.incarnation !== incarnation) throw changed();
    const { session, pending } = answer.result;
    batch.status = {
      sessionId,
      runState: session.runState,
      ...(opened.activeGoal !== undefined && { activeGoal: opened.activeGoal }),
      pending,
      ...(session.link && { link: session.link }),
    };
    for (const { expiresAt } of options.decisions.snapshot(sessionId).waiters) {
      if (expiresAt !== undefined && (batch.expiresAt === undefined || batch.expiresAt > expiresAt))
        batch.expiresAt = expiresAt;
    }
    batch.assertCurrent = () => {
      options.assertCurrent();
      opened.assertCurrent();
    };
  }
  const proof = await read({
    read: "liveState",
    context,
    params: { hostId, sessionId, incarnation, since: batch.watermark },
  });
  batch.assertCurrent();
  if (proof.status === "expired") throw changed();
  if (proof.status === "denied") throw new DirectoryError(sessionAccessRevoked, "会话访问已失效");
  if (
    proof.status !== "current" ||
    !Number.isSafeInteger(proof.watermark) ||
    proof.watermark < batch.watermark
  )
    throw new DirectoryError(-32603, "会话历史暂时无法读取");
  batch.identity = proof.identity;
  batch.advanced = proof.watermark > batch.watermark;
  if (proof.watermark === batch.watermark && proof.foldState && proof.hash) {
    batch.state = parseFoldState(proof.foldState, sessionId);
    batch.hash = proof.hash;
  }
  return batch;
}
