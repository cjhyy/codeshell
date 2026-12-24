import { isDeepStrictEqual } from "node:util";
import {
  sessionAccessRevoked,
  sessionHistoryTooLarge,
  sessionItemLimits,
} from "@cjhyy/code-shell-core/session-v2";
import {
  DirectoryError,
  type DirectoryAuthority,
  type SessionDirectoryService,
} from "./session-directory-service.js";
import type { SessionLiveDecisions } from "./session-live-decisions.js";
import type {
  SessionHistoryReadCommand,
  SessionHistoryReadReply,
  SessionHistoryReadTrust,
} from "./session-history-commands.js";
import { historyWaiter } from "./session-history-pending.js";
import { historyEnvelopeBytes } from "./session-history-pages.js";
import type { SessionLiveSource } from "./session-live-output.js";
import { sessionHistoryReply } from "./session-history-reply.js";

type Command = Extract<SessionHistoryReadCommand, { read: "sessions/open" }>;
const changed = () => new DirectoryError(-32012, "首屏已变化，请重试");
const denied = () => new DirectoryError(sessionAccessRevoked, "会话访问已失效");

/** Runs inside the established history grant. Capture the directory on both
 * sides of the worker read. A changed waiter may be retried only on this grant. */
export async function openSessionHistory(options: {
  service: SessionDirectoryService;
  authority: DirectoryAuthority;
  decisions: SessionLiveDecisions;
  subagents?: SessionLiveSource["subagents"];
  context: SessionHistoryReadTrust;
  params: unknown;
  /** Diagnostics only: requests waiting for an answer that this page cannot offer. */
  log?(event: string, data: Record<string, unknown>): void;
  read(command: Command): Promise<SessionHistoryReadReply<Command>>;
}) {
  const { authority, service, decisions, context, params } = options;
  const { sessionId, hostId, expectedCoverageIdentity } = context;
  const initial = await service.single(authority, sessionId, expectedCoverageIdentity);
  const single = async () => {
    const after = await service.single(authority, sessionId, expectedCoverageIdentity);
    if (
      initial.scope !== after.scope ||
      initial.epoch !== after.epoch ||
      after.activity.coverage !== expectedCoverageIdentity ||
      initial.session.projectId !== after.session.projectId
    )
      throw denied();
    if (initial.activity.incarnation && after.activity.incarnation !== initial.activity.incarnation)
      throw changed();
    return after;
  };
  let before = initial;
  for (let attempt = 0; attempt < 2; attempt++) {
    authority.assertCurrent();
    const { session, activity } = before;
    if (
      session.sessionId !== sessionId ||
      session.hostId !== hostId ||
      activity.coverage !== expectedCoverageIdentity
    )
      throw denied();
    const { waiters, current } = decisions.snapshot(sessionId);
    const questions = waiters.filter((d) => d.kind === "question").length;
    const approvals = waiters.length - questions;
    if (Math.max(questions, approvals) > sessionItemLimits.pendingRequests)
      throw new DirectoryError(sessionHistoryTooLarge, "待处理请求过多");
    if (session.pendingQuestions !== questions || session.pendingApprovals !== approvals) {
      before = await single();
      continue;
    }
    // Reserve the complete live permission fields before pagination. The
    // index worker never receives or persists an attempt.
    const controls = options.subagents?.(sessionId);
    const controlsCurrent = () => controls === options.subagents?.(sessionId);
    const extra = controls ? Buffer.byteLength(JSON.stringify({ subagents: controls })) - 1 : 0;
    const command: Command = {
      read: "sessions/open",
      params,
      context: {
        ...context,
        ...(extra && { historyEnvelopeBytes: historyEnvelopeBytes(context)! + extra }),
        session,
        waiters: waiters.map(historyWaiter),
      },
    };
    const reply = await options.read(command);
    const after = await single();
    if (!current() || !controlsCurrent() || !isDeepStrictEqual(before, after)) {
      before = after;
      continue;
    }
    if (
      (reply.status === "empty" && activity.incarnation) ||
      (reply.status === "ok" &&
        (!activity.incarnation ||
          reply.result?.incarnation !== activity.incarnation ||
          reply.result.watermark !== activity.watermark))
    )
      throw new DirectoryError(-32603, "会话历史暂时无法读取");
    if (reply.status === "sourceFailed" && reply.cause === "busy") throw changed();
    const answer = sessionHistoryReply(command, reply);
    if ("result" in answer) {
      const { pending } = answer.result;
      const offered = pending.questions.length + pending.approvals.length;
      if (offered < waiters.length)
        options.log?.("pending.unlocated", { sessionId, waiting: waiters.length, offered });
      // History storage is never the authority for a running child.
      delete answer.result.pending.subagents;
      if (controls) answer.result.pending.subagents = controls;
    }
    return {
      answer,
      activeGoal: after.activeGoal,
      assertCurrent() {
        authority.assertCurrent();
        if (!current() || !controlsCurrent()) throw changed();
      },
    };
  }
  throw changed();
}
