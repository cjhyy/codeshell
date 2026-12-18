/**
 * 存储线程的历史读应答变成发给客户端的 JSON-RPC 结果或错误。桌面、手机和 Hub
 * 共用这一份规则。
 *
 *   const reply = worker.read(command);              // `turns/list`、`items/list`、`items/read`
 *   const sent = sessionHistoryReply(command, reply);
 *   respond("result" in sent ? { result: sent.result } : { error: sent.error });
 *
 * 同步纯函数，不读任何存储。应答里只有合法的 v3 结果，或一个数字错误码加固定的
 * 短文案。内部状态、字节数、定位信息和失败原因都不出去，客户端只按错误码处理。
 * 读取结果放不下是 `sessionHistoryTooLarge`；成功包自己不合约定或已越预算是内部错误。
 */
import { isDeepStrictEqual } from "node:util";
import { matchesPending } from "./session-history-pending.js";
import {
  sessionHistoryPageBytes,
  sessionAccessRevoked,
  sessionDirectoryChanged,
  sessionHistoryTooLarge,
  sessionItemLimits as limits,
  sessionV3,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import {
  prepareSessionHistoryRead,
  type SessionHistoryReadCommand,
  type SessionHistoryReadReply,
} from "./session-history-commands.js";
import { unpublishedIncarnation } from "./session-history-changes.js";
import { historyJsonBytes } from "./session-history-item-size.js";
import { historyEnvelopeBytes } from "./session-history-pages.js";

type Read = "sessions/open" | "sessions/changes" | "turns/list" | "items/list" | "items/read";
type ReadCommand = Extract<SessionHistoryReadCommand, { read: Read }>;
type Failure = { error: { code: number; message: string } };

/** 对应方法的 v3 结果，或错误。没有别的字段。 */
export type SessionHistoryReply<Command extends ReadCommand = ReadCommand> =
  | { result: SessionV3Result<`session-v2/${Command["read"]}`> }
  | Failure;

const READS: readonly string[] = [
  "sessions/open",
  "sessions/changes",
  "turns/list",
  "items/list",
  "items/read",
];
const failure = (code: number, message: string): Failure => ({ error: { code, message } });
// 每个错误对象的 JSON 都不超过桌面错误信封预检所用的那一个。
const INTERNAL = failure(-32603, "会话历史暂时无法读取");
const INVALID_PARAMS = failure(-32602, "会话历史读取参数无效");
const ACCESS_REVOKED = failure(sessionAccessRevoked, "会话访问已失效");
const CHANGED = failure(sessionDirectoryChanged, "会话已变化，请重新打开");
const TOO_LARGE = failure(sessionHistoryTooLarge, "会话历史读取结果过大");

/** 存储线程的各种失败。没有列出的状态、原因和形状都是内部错误。 */
function failed(reply: { status?: unknown; reason?: unknown }): Failure {
  switch (reply.status) {
    case "tooLarge":
      return TOO_LARGE;
    case "expired":
      return CHANGED;
    case "invalid":
      if (reply.reason === "address") return ACCESS_REVOKED;
      return reply.reason === "params" || reply.reason === "cursor" || reply.reason === "direction"
        ? INVALID_PARAMS
        : INTERNAL;
    default:
      return INTERNAL;
  }
}

/**
 * 已登记、确认尚未发布输出的会话：无游标的列表是空列表，批读把请求的条目按原
 * 顺序和重复次数全部记为缺项。命令先按存储线程的同一套规则重新核对。
 */
function unpublished(command: ReadCommand): { result: unknown } | Failure {
  if (command.read === "sessions/changes") return INTERNAL;
  const prepared = prepareSessionHistoryRead(command);
  if (typeof prepared !== "function") return failed(prepared);
  if (command.read === "sessions/open") {
    const { session, waiters, pending, expectedCoverageIdentity } = command.context;
    if (
      waiters?.length ||
      session.pendingQuestions ||
      session.pendingApprovals ||
      pending?.questions.length ||
      pending?.approvals.length
    )
      return INTERNAL;
    const incarnation = unpublishedIncarnation(session, expectedCoverageIdentity);
    return {
      result: {
        session,
        incarnation,
        turns: [],
        watermark: 0,
        pending: { questions: [], approvals: [] },
      },
    };
  }
  if (command.read === "items/read") {
    const { itemIds, range, imagePage } = sessionV3["session-v2/items/read"].params.parse(
      command.params,
    );
    return {
      result: {
        data: [],
        missing: itemIds,
        ...(range && { range: { status: "missing" } }),
        ...(imagePage && { imagePage: { status: "missing" } }),
      },
    };
  }
  const { cursor } = sessionV3[`session-v2/${command.read}`].params.parse(command.params);
  // 带游标的读取由存储线程核验后回过期或参数无效，不会是空会话。
  return cursor === undefined ? { result: { data: [] } } : INTERNAL;
}

export function sessionHistoryReply<Command extends ReadCommand>(
  command: Command,
  reply: SessionHistoryReadReply<Command>,
): SessionHistoryReply<Command> {
  return answer(command, reply) as SessionHistoryReply<Command>;
}

function answer(command: ReadCommand, reply: unknown): { result: unknown } | Failure {
  if (!command || typeof command !== "object" || !READS.includes(command.read)) return INTERNAL;
  if (!command.context || typeof command.context !== "object") return INTERNAL;
  if (!reply || typeof reply !== "object") return INTERNAL;
  const given: { status?: unknown; reason?: unknown; result?: unknown; bytes?: unknown } = reply;
  const { status, result, bytes } = given;
  if (status !== "ok" && status !== "empty") return failed(given);
  const envelope = historyEnvelopeBytes(command.context);
  if (envelope === undefined) return INTERNAL;
  const room =
    (command.read === "sessions/open"
      ? sessionHistoryPageBytes(
          "session-v2/sessions/open",
          command.params as Record<string, unknown>,
        )
      : limits.pageBytes) - envelope;

  if (status === "empty") {
    const sent = unpublished(command);
    if ("result" in sent && historyJsonBytes(sent.result) > room) return TOO_LARGE;
    return sent;
  }
  // 普通分页沿用分页器的计量。首屏还要复核上游附带的目录、待处理请求和完整字节数。
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > room)
    return INTERNAL;
  if (command.read === "sessions/changes") {
    if (
      typeof prepareSessionHistoryRead(command) !== "function" ||
      !sessionV3["session-v2/sessions/changes"].result.safeParse(result).success ||
      historyJsonBytes(result) !== bytes ||
      !fitsSessionChanges(command.params, result, envelope)
    )
      return INTERNAL;
    return { result };
  }
  if (command.read === "sessions/open") {
    const parsed = sessionV3["session-v2/sessions/open"].result.safeParse(result);
    if (
      !parsed.success ||
      typeof prepareSessionHistoryRead(command) !== "function" ||
      historyJsonBytes(result) !== bytes
    )
      return INTERNAL;
    const { session, pending } = parsed.data;
    if (
      !isDeepStrictEqual(session, command.context.session) ||
      !matchesPending(session, pending, command.context.waiters, parsed.data.turns) ||
      (command.context.pending && !isDeepStrictEqual(pending, command.context.pending))
    )
      return INTERNAL;
    return { result };
  }
  if (command.read === "items/read") {
    const schema = sessionV3["session-v2/items/read"];
    const request = schema.params.safeParse(command.params);
    const parsed = schema.result.safeParse(result);
    if (!request.success || !parsed.success) return INTERNAL;
    const { range, turnId, itemIds, imagePage } = request.data;
    const { data, missing } = parsed.data;
    if (!!imagePage !== !!parsed.data.imagePage) return INTERNAL;
    if (imagePage || range?.field === "image") {
      const part = parsed.data.imagePage ?? parsed.data.range;
      if (
        !part ||
        typeof prepareSessionHistoryRead(command) !== "function" ||
        historyJsonBytes(result) !== bytes
      )
        return INTERNAL;
      if (!data.length)
        return part.status === "missing" && missing.length === 1 && missing[0] === itemIds[0]
          ? { result }
          : INTERNAL;
      const item = data[0]!;
      if (
        data.length !== 1 ||
        missing.length ||
        item.turnId !== turnId ||
        item.itemId !== itemIds[0] ||
        item.updatedOrdinal !== (imagePage ?? range)?.updatedOrdinal
      )
        return INTERNAL;
      if (imagePage) {
        if ("imageCount" in item && item.imageCount && imagePage.offset >= item.imageCount)
          return INTERNAL;
        if (part.status === "ok" && (!("images" in part) || part.offset !== imagePage.offset))
          return INTERNAL;
      } else if (
        part.status === "ok" &&
        (!("field" in part) ||
          part.field !== "image" ||
          !range ||
          part.imageIndex !== range.imageIndex ||
          part.offset !== range.offset ||
          part.text.length > range.length)
      )
        return INTERNAL;
    } else if (parsed.data.range?.status === "ok" && parsed.data.range.field === "image")
      return INTERNAL;
    return { result };
  }
  return sessionV3[`session-v2/${command.read}`].result.safeParse(result).success
    ? { result }
    : INTERNAL;
}

/** The receiver already validated the v3 shape. Bind a successful open to its
 * request and remeasure it even on channels with a short envelope. */
export function fitsSessionOpen(params: unknown, result: unknown, envelopeBytes: number) {
  const method = "session-v2/sessions/open";
  const request = sessionV3[method].params.safeParse(params);
  if (!request.success) return false;
  const { session, pending, turns, backwardsCursor, watermark } = result as SessionV3Result<
    typeof method
  >;
  const { hostId, sessionId, initialTurnsPage } = request.data;
  return (
    session.hostId === hostId &&
    session.sessionId === sessionId &&
    matchesPending(session, pending, undefined, turns) &&
    (!backwardsCursor || turns.length > 0) &&
    new Set(turns.map((t) => t.turnId)).size === turns.length &&
    turns.every(
      (t) =>
        t.ordinal <= watermark &&
        t.updatedOrdinal <= watermark &&
        t.items?.every((item) => item.turnId === t.turnId) !== false &&
        (t.itemsView === "notLoaded"
          ? !t.items
          : t.items !== undefined &&
            initialTurnsPage?.itemsView !== "notLoaded" &&
            (t.itemsView === "summary" ||
              (initialTurnsPage?.itemsView === "full" && t.itemsView === "full"))),
    ) &&
    turns.length <= (initialTurnsPage?.limit ?? limits.turnsPageDefault) &&
    historyJsonBytes(result) + Math.max(1024, envelopeBytes) <=
      sessionHistoryPageBytes(method, request.data)
  );
}

/** After schema validation, check the request-relative bounds at delivery. */
export function fitsSessionChanges(params: unknown, result: unknown, envelopeBytes: number) {
  const method = "session-v2/sessions/changes";
  const request = sessionV3[method].params.safeParse(params);
  if (
    !request.success ||
    historyJsonBytes(result) + Math.max(1024, envelopeBytes) > limits.pageBytes
  )
    return false;
  const { since, limit = limits.changesBudgetEntries } = request.data;
  const page = result as SessionV3Result<typeof method>;
  if (page.reset) return typeof since !== "number" || page.watermark > since;
  const { turns, items, removed, next } = page;
  if (turns.length + items.length + removed.length > limit) return false;
  if (typeof since === "string") return next !== since;
  return (
    (typeof next !== "number" || next >= since) &&
    turns.every((t) => t.updatedOrdinal > since) &&
    items.every((i) => i.updatedOrdinal > since) &&
    removed.every((r) => r.removedOrdinal > since)
  );
}
