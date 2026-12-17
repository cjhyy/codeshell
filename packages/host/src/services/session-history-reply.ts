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
import {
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
import { historyJsonBytes } from "./session-history-item-size.js";
import { historyEnvelopeBytes } from "./session-history-pages.js";

type Read = "turns/list" | "items/list" | "items/read";
type ReadCommand = Extract<SessionHistoryReadCommand, { read: Read }>;
type Failure = { error: { code: number; message: string } };

/** 对应方法的 v3 结果，或错误。没有别的字段。 */
export type SessionHistoryReply<Command extends ReadCommand = ReadCommand> =
  | { result: SessionV3Result<`session-v2/${Command["read"]}`> }
  | Failure;

const READS: readonly string[] = ["turns/list", "items/list", "items/read"];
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
  const prepared = prepareSessionHistoryRead(command);
  if (typeof prepared !== "function") return failed(prepared);
  if (command.read === "items/read") {
    const { itemIds, range } = sessionV3["session-v2/items/read"].params.parse(command.params);
    return {
      result: { data: [], missing: itemIds, ...(range && { range: { status: "missing" } }) },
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
  const room = limits.pageBytes - envelope;

  if (status === "empty") {
    const sent = unpublished(command);
    if ("result" in sent && historyJsonBytes(sent.result) > room) return TOO_LARGE;
    return sent;
  }
  // 分页时已按完整结果计量，这里不再序列化整页。
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > room)
    return INTERNAL;
  return sessionV3[`session-v2/${command.read}`].result.safeParse(result).success
    ? { result }
    : INTERNAL;
}
