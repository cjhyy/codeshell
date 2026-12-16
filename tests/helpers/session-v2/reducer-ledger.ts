/** §9.1 的对照单位是同一组输入产生的两组轨迹。只读夹具，不接受任何一侧的输出。 */
import assert from "node:assert/strict";
import type { Message } from "../../../packages/desktop/src/renderer/messageTypes";
import type { SessionItem } from "../../../packages/core/src/protocol/session-v3-items.js";
import type {
  FoldEvent,
  SessionItemEvent,
} from "../../../packages/core/src/session/item-fold/index.js";
import type { ReplayCase } from "./replay-cases.js";

// 独立于 journalCarries 约束旧侧输入，并用于查询时逐帧标注。
export const newEvents = new Set<string>([
  "approval_requested",
  "approval_resolved",
  "question_closed",
  "background_work_started",
  "background_work_updated",
] satisfies SessionItemEvent["type"][]);

export const reasons = {
  user: "§4.3、13.2 用户回显按 clientMessageId 定位，旧 sourceEventId 和 turnTiming 对应新轮的 runId 与终态。",
  reuse:
    "§13.2 无用户的后续 run 在旧 streamRuns 复用上一条 user 并重置其计时，新轮独立且没有 firstUserItemId。",
  answer: "§13.4 旧侧是普通 user，新 userMessage.answers 回指原轮提问，原始答案只取 asyncAnswer。",
  text: "§4.3、13.3 旧请求可先有空 assistant，新段从首个增量开始。done 对应段完成，只有轮终态正文指定 final。",
  empty: "§13.3 tool_use_start 清掉旧空占位，未产生文字，不建新段。",
  aborted: "§13.2 中断时旧 assistant 空占位变为 done，既无增量也无终态正文，新轮无此项。",
  revoke:
    "§4.3 tombstone 按请求撤销两侧半截文字，新侧另记 removed，重试复用旧 messageId 但另起段号。",
  terminal:
    "§13.2 只有顶层 turn_complete.text，旧 stream 只收尾，新建 final 段并指向 finalAgentItemId。",
  codex:
    "§13.6 旧侧重放增量另开 assistant，完整消息仍命中原 id。新侧按 Codex itemId 只保留跟踪时的段。",
  claude:
    "§13.6 旧侧重放请求再建同 id 占位，增量另开一段，完整消息填回占位。新侧按 uuid 和 blockIndex 去重。",
  compact: "§5.1 context_boundary 的 strategy、before、after 原样进入 compact 边界。",
  tool: "§5.1、13.3 同一调用按 presentation 归类，args 和 argsLive 对照参数快照及命令，结果、错误和状态按调用 id 回填。",
  todo: "§13.3 TodoWrite 调用及回包仅旧侧有。新待办来自 task_update，片段没有任务清单。",
  spawn:
    "§13.3 旧 Agent 启动工具独占一行，新侧只认 agent_start。这段没有 toolCallId 绑定，不能猜配。",
  child: "§13.3 旧 agent.toolCalls 按 agentId 和调用 id 对应子项，迟到结果仍写回原轮。",
  agent:
    "§13.3 旧 agent.textBuffer 在 agent_end 被结果取代，新侧按工具边界保留内部文字，childCount 含文字，toolCount 含待办调用。",
  native:
    "§13.2、13.3 子轮 turn_complete 不结束父轮。两侧都由 agent_end.text 结算，未把子轮终态文本另列。旧 backgrounded 清零后另列完成行，新 background 保留且不重复结算。",
  question:
    "§13.4 旧工具保留 result 字符串，缺结构化 question 时新卡只记参数和完成状态，不推断答案。",
  replayQuestion:
    "§13.4、13.6 接管重放同一提问，工具 id 不变，旧保留原回包，新不更新已完成问题的位置和水位。",
  replied:
    "§13.4 旧工具 succeeded 仍带 asked，新问题 waiting 跨轮由请求 id 和结构化答案结算，关联回答消息。",
  closed:
    "§13.4 旧工具停在 succeeded 和 asked，新问题由 question_closed 从 waiting 转为 sessionClosed，无答案。",
  approval:
    "§13.4 两个审批事件没有旧 stream 输入，新卡记录 waiting、expired 和决定方。旧 Host 审批和 ask_user 另走旁路。",
  long: "§13.1、13.6 旧工具保留全文，新结果按 64 KiB 上限截至 65535 个完整字节，记 totalLength=65542、utf16Length=65540。",
  withheld: "§13.6 两侧收到的结果都已无正文，旧工具不保留 withheld，新项显式区分隐藏与缺失。",
  repeat: "§4.3 重复同一已结算结果，两侧保持一项，新 updatedOrdinal 停在首次结算。",
  diff: "§4.3、13.3 旧 turnDiff 标记含 trackedPaths 和调用引用，files_changed 拼 cwd 并在轮末重建。新 scope=turn 保留首位、原路径、逐文件 diff 和轮统计。",
  looseShell:
    "§13.12 无登记的 shell 回执，旧系统行带任务描述，新建独立后台命令，只保留已知 workId、终态和错误。",
  looseCli:
    "§13.12 旧在第二轮之后追加完成行，新按 originClientMessageId 找回原轮。没有登记，不能绑定到先前的 DriveAgent 调用。",
  orphan:
    "§13.2、13.12 旧在取消工具之后另列系统行，回执的 originClientMessageId 在片段中没有对应用户，新在最近轮单列 failed、cancelled，不绑定管理调用。",
  looseFiles:
    "§13.12 无登记、无 cwd 的 cc 回执，旧仅系统行，新按发起用户归轮并另列工作文件，只有路径，不估算行数。",
  drive:
    "§13.12 旧 DriveAgent 工具与第二轮中的系统行分列。新按登记的 workId 撤下启动工具，回填第一轮 externalCli，启动成功不代表任务完成。",
  tree: "§13.12 登记替换启动工具并补关联会话，旧无 cwd 仅有完成行，新另列已丢弃工作树路径组，不并入当前目录。",
  foreground:
    "§13.12 前台登记也替换启动工具，完成先于旧工具回包，后者不能覆盖已完成的 externalCli。",
  cancel: "§13.12 旧启动工具成功、系统行报取消，新代理 failed 且 cancelled。管理调用独立完成。",
  restart: "§13.12 模拟重启补发失败回执，旧启动工具成功，另有失败行，新代理由 workId 回填错误。",
  shell:
    "§13.12 旧 Bash 启动即 succeeded，退出码另见系统行。新命令跨轮末保持 inProgress，回执写回错误和退出码。",
};
export type Rule = keyof typeof reasons;
export type Legacy = { kind: Message["kind"]; id: string } & Record<string, unknown>;
export type Item = Pick<
  SessionItem,
  | "itemId"
  | "type"
  | "ordinal"
  | "ordinalInFrame"
  | "turnId"
  | "parentItemId"
  | "status"
  | "updatedOrdinal"
> &
  Record<string, unknown>;
export type Of<T extends FoldEvent["type"]> = Extract<FoldEvent, { type: T }>;

/** One appearance, including all its expected changes, even if it later disappears. */
export class Track<T extends Legacy | Item> {
  changes: { at: number; patch: Partial<T> }[] = [];
  until?: number;
  constructor(
    readonly first: number,
    readonly initial: T,
    readonly parent?: string,
  ) {}
  update(at: number, patch: Partial<T>) {
    assert(at > this.first && !this.changes.some((c) => c.at === at));
    this.changes.push({ at, patch });
    this.changes.sort((a, b) => a.at - b.at);
  }
  read(through: number): T | undefined {
    if (through < this.first || (this.until && through >= this.until)) return;
    const value = { ...this.initial };
    for (const { at, patch } of this.changes) {
      if (at > through) break;
      Object.assign(value, patch);
      if ("itemId" in value) value.updatedOrdinal = at;
    }
    return value;
  }
}

export class Link {
  old: Track<Legacy>[] = [];
  items: Track<Item>[] = [];
  constructor(
    readonly rule: Rule,
    readonly refs: number[],
  ) {}
  message(first: number, body: Legacy, parent?: string) {
    const track = new Track(first, body, parent);
    this.old.push(track);
    return track;
  }
  // 本组无 runId 的原生子项和后台工作都归 id2，包括跨到 id7/id8 才送达的帧。
  item(
    first: number,
    itemId: string,
    type: Item["type"],
    fields: Record<string, unknown>,
    turnId = "id2",
    parentItemId?: string,
    channel = "native",
    ordinalInFrame = 0,
  ) {
    const track = new Track<Item>(first, {
      itemId,
      type,
      turnId,
      parentItemId,
      ordinal: first,
      ordinalInFrame,
      updatedOrdinal: first,
      source: { channel, agentId: parentItemId },
      status: "completed",
      ...fields,
    });
    this.items.push(track);
    return track;
  }
}

export class Ledger {
  links: Link[] = [];
  readonly key: string;
  constructor(readonly sample: ReplayCase) {
    this.key = sample.name.split(":")[0]!;
  }
  event<T extends FoldEvent["type"]>(at: number, type: T): Of<T> {
    const event = this.sample.frames[at - 1]?.event;
    assert.equal(event?.type, type, this.sample.name + " #" + at + " 需要 " + type);
    return event as Of<T>;
  }
  find<T extends FoldEvent["type"]>(type: T) {
    return this.sample.frames.flatMap(({ event, ordinal }) =>
      event.type === type ? [{ at: ordinal, e: event as Of<T> }] : [],
    );
  }
  link(rule: Rule, ...refs: number[]) {
    const link = new Link(rule, refs);
    this.links.push(link);
    return link;
  }
}
