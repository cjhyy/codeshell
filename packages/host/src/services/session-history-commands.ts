/**
 * 存储线程里的私有读命令：五个 v3 读方法和附件定位。只有受信任的 Host 调用，
 * 不是协议方法，也不公布任何能力。
 *
 *   const reply = worker.read({
 *     read: "turns/list",
 *     params,                                  // 客户端的原始参数
 *     context: { hostId, sessionId, access, expectedCoverageIdentity },
 *   });
 *   if (reply.status === "ok") respond(reply.result);   // 其余状态由上游映射
 *
 * `context` 由上游在核对登记、访问权限和根目录之后独立给出，绝不取自 `params`。
 * 命令和应答都是可结构化克隆的普通数据。附件定位返回的 `file` 含暂存文件名和
 * 完整摘要，只能交给 `readSessionAttachment`，不得进入任何回包。
 */
import {
  directoryEntry,
  sessionAttachmentParamsV3,
  sessionPending,
  sessionV3,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import { readProjectionState } from "./session-history-store.js";
import { verifyChanges, type HistoryRegistration } from "./session-history-changes.js";
import type { HistoryOpenInput } from "./session-history-pending.js";
import { resolveSessionHistoryAttachment } from "./session-history-attachment.js";
import type { SessionHistoryIndex } from "./session-history-index.js";
import {
  historyEnvelopeBytes,
  type HistoryRead,
  type HistoryReadFailure,
  type SessionHistoryPages,
} from "./session-history-pages.js";
import { readSessionHistoryItems } from "./session-history-read.js";
import type { HistoryAttachmentFile } from "./session-history-store.js";
import type { ChildLinks } from "./session-child-links.js";

/** 存储线程为一次读取给出的、父会话在这个登记身份下已核实的子会话关联。 */
export type HistoryChildLinks = (sessionId: string, coverage: string) => ChildLinks;

/** 上游为这一次读取核实过的事实。 */
export interface SessionHistoryReadTrust {
  /** 本 Host。 */
  hostId: string;
  /** 上游已核对访问权限的会话。参数里的地址必须与它一致。 */
  sessionId: string;
  /** 这条连接的访问域，游标与它绑定。 */
  access: string;
  /** 目录给出的登记身份（`SessionV2Directory.historyIdentity`），与实际日志核对。 */
  expectedCoverageIdentity: string;
  /** 传输层实测的回包信封字节数。省略时预留 1024。 */
  historyEnvelopeBytes?: number;
}

export type SessionHistoryOpenTrust = SessionHistoryReadTrust & HistoryOpenInput;

export type SessionHistoryReadCommand =
  | { read: "sessions/open"; params: unknown; context: SessionHistoryOpenTrust }
  | { read: "liveState"; params: unknown; context: SessionHistoryReadTrust }
  | { read: "verifyChanges"; params: unknown; context: SessionHistoryReadTrust }
  | { read: "sessions/changes"; params: unknown; context: SessionHistoryReadTrust }
  | { read: "turns/list"; params: unknown; context: SessionHistoryReadTrust }
  | { read: "items/list"; params: unknown; context: SessionHistoryReadTrust }
  | { read: "items/read"; params: unknown; context: SessionHistoryReadTrust }
  /** `params` 按 `sessionAttachmentParamsV3`。 */
  | { read: "attachment"; params: unknown; context: SessionHistoryReadTrust };

type PageRead = Exclude<
  SessionHistoryReadCommand["read"],
  "attachment" | "verifyChanges" | "liveState"
>;
/** 历史库已关闭、未配置或暂时打不开。可以重试，不代表会话有问题。 */
export interface SessionHistoryUnavailable {
  status: "unavailable";
}

export type SessionHistoryAttachmentLocation =
  /** 仅供 Host 内部读取文件。 */
  | { status: "ok"; file: HistoryAttachmentFile }
  /** `invalid` 带 `reason: "context"` 时是上游给的上下文不合法，否则是参数不合法。 */
  | { status: "invalid" | "denied" | "expired" | "missing" | "damaged"; reason?: "context" }
  | Extract<HistoryReadFailure, { status: "sourceFailed" }>;

export type SessionHistoryReadReply<
  Command extends SessionHistoryReadCommand = SessionHistoryReadCommand,
> =
  | SessionHistoryUnavailable
  | (Command extends { read: "liveState" }
      ?
          | { status: "expired" | "denied" }
          | {
              status: "current";
              watermark: number;
              foldState?: string;
              hash?: string;
              identity?: string;
            }
      : Command extends { read: "verifyChanges" }
        ? ReturnType<typeof verifyChanges>
        : Command extends { read: "attachment" }
          ? SessionHistoryAttachmentLocation
          : Command extends { read: infer Read extends PageRead }
            ? HistoryRead<SessionV3Result<`session-v2/${Read}`>>
            : never);

type Reply = SessionHistoryReadReply;
const READS: readonly string[] = [
  "sessions/open",
  "sessions/changes",
  "verifyChanges",
  "liveState",
  "turns/list",
  "items/list",
  "items/read",
  "attachment",
];
const IDENTITY = /^[a-f0-9]{64}$/;
const INVALID_CONTEXT = { status: "invalid", reason: "context" } as const;
const INVALID_PARAMS = { status: "invalid", reason: "params" } as const;
const INVALID_ADDRESS = { status: "invalid", reason: "address" } as const;
const NOT_REGISTERED = { status: "sourceFailed", cause: "unavailable" } as const;
const text = (value: unknown): value is string => typeof value === "string" && value !== "";

/**
 * 在打开历史库之前核对一条命令：命令和可信上下文的形状、登记身份、按 core 的
 * 严格 schema 解析的参数、参数地址与上游给出的地址。通过后返回只需索引的那一步。
 */
export function prepareSessionHistoryRead(
  command: unknown,
  registration?: HistoryRegistration,
  childLinks?: HistoryChildLinks,
): Reply | ((pages: SessionHistoryPages, index: SessionHistoryIndex, root: string) => Reply) {
  const { read, params, context } = (command ?? {}) as Partial<SessionHistoryReadCommand>;
  if (typeof read !== "string" || !READS.includes(read) || !context || typeof context !== "object")
    return INVALID_CONTEXT;
  const { hostId, sessionId, access, expectedCoverageIdentity: identity } = context;
  if (!text(hostId) || !text(sessionId) || !text(access)) return INVALID_CONTEXT;
  if (historyEnvelopeBytes(context) === undefined) return INVALID_CONTEXT;
  // 没有登记身份的读取不认磁盘上恰好同名的会话，也不替它登记。
  if (typeof identity !== "string" || !IDENTITY.test(identity)) return NOT_REGISTERED;
  const trusted = {
    hostId,
    access,
    expectedCoverageIdentity: identity,
    historyEnvelopeBytes: context.historyEnvelopeBytes,
    // 只由存储线程自己给出，命令里同名的字段不会被采用。
    childLinks: childLinks?.(sessionId, identity),
  };

  if (read === "attachment") {
    const parsed = sessionAttachmentParamsV3.safeParse(params);
    if (!parsed.success) return { status: "invalid" };
    const address = parsed.data;
    if (address.hostId !== hostId || address.sessionId !== sessionId) return { status: "denied" };
    return (_pages, index) => {
      const located = index.read(
        sessionId,
        (db, projection) => resolveSessionHistoryAttachment(db, projection, hostId, address),
        identity,
      );
      if (located.status === "ok") return located.value;
      // 没有发布过输出的会话没有任何附件。
      return located.status === "empty"
        ? { status: "missing" }
        : { status: "sourceFailed", cause: located.status };
    };
  }

  if (read === "verifyChanges" || read === "liveState") {
    const parsed = sessionV3["session-v2/sessions/changes"].params.safeParse(params);
    if (!parsed.success || parsed.data.hostId !== hostId || parsed.data.sessionId !== sessionId)
      return { status: "denied" };
    // Only the trusted Host needs the fold checkpoint. Never attach it to a public page.
    if (read === "liveState")
      return (_pages, index, root) => {
        let journal: string | undefined;
        const head = verifyChanges(
          root,
          context,
          parsed.data.incarnation,
          registration,
          (value) => (journal = value),
        );
        if (head.status !== "current" || !head.watermark) return head;
        if (head.watermark !== parsed.data.since) return { ...head, identity: journal };
        const projected = index.read(
          sessionId,
          (db, p) => {
            if (p.incarnation !== parsed.data.incarnation) return { status: "expired" } as const;
            if (p.watermark !== head.watermark)
              return { status: "current", watermark: p.watermark, identity: journal } as const;
            const stored = readProjectionState(db, sessionId);
            if (!stored || stored.position.hash !== p.head.hash)
              return { status: "unavailable" } as const;
            return { ...head, foldState: stored.foldState, hash: p.head.hash, identity: journal };
          },
          identity,
        );
        return projected.status === "ok" ? projected.value : { status: "unavailable" };
      };
    return (_pages, _index, root) =>
      verifyChanges(root, context, parsed.data.incarnation, registration);
  }
  const parsed = sessionV3[`session-v2/${read}`].params.safeParse(params);
  if (!parsed.success) return INVALID_PARAMS;
  const address = parsed.data;
  if (address.hostId !== hostId || address.sessionId !== sessionId) return INVALID_ADDRESS;
  if (read === "sessions/open") {
    // 会话记录和待处理请求只用上游给的，缺了或不合约定都不补造。
    const session = directoryEntry.safeParse((context as SessionHistoryOpenTrust).session);
    if (!session.success) return INVALID_CONTEXT;
    if (session.data.hostId !== hostId || session.data.sessionId !== sessionId)
      return INVALID_ADDRESS;
    const { waiters, pending: given } = context as SessionHistoryOpenTrust;
    if (Array.isArray(waiters) && given === undefined) {
      return (pages) => pages.open(address, { ...trusted, session: session.data, waiters });
    }
    const pending = sessionPending.safeParse(given);
    if (!pending.success || waiters !== undefined) return INVALID_CONTEXT;
    const open = { ...trusted, session: session.data, pending: pending.data };
    return (pages) => pages.open(address, open);
  }
  if (read === "sessions/changes") return (pages) => pages.changes(address, trusted, registration);
  if (read === "turns/list") return (pages) => pages.turns(address, trusted);
  if (read === "items/list") return (pages) => pages.items(address, trusted);
  return (_pages, index, root) => readSessionHistoryItems(index, root, address, trusted);
}
