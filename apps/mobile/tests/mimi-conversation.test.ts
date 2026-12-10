import { expect, test } from "bun:test";
import type { ChatItem } from "@codeshell/web/lib/streamReducer";
import {
  MIMI_REPLY_FAILED,
  MIMI_REPLY_TIMEOUT,
  mimiConversation,
  mimiConversationRows,
  readMimiChatNotes,
  mimiNotices,
  mimiPendingAnswers,
  repliedMimiInputs,
  type MimiPendingInput,
} from "../src/mimi-conversation";

const user = (id: string, clientMessageId?: string): ChatItem => ({
  kind: "user",
  id,
  text: "ask " + id,
  ...(clientMessageId && { clientMessageId }),
});
const said = (id: string, text: string, extra: Partial<ChatItem> = {}): ChatItem =>
  ({ kind: "assistant", id, text, reasoning: "", done: true, ...extra }) as ChatItem;

test("Mimi's page shows only the owner's messages and her last reply of each turn", () => {
  const items: ChatItem[] = [
    user("u1", "mobile-a"),
    said("a1", "", { reasoning: "thinking…", reasoningDetailRef: "r1" } as Partial<ChatItem>),
    said("a2", "我先看看。"),
    { kind: "tool", id: "t1", name: "Sessions", done: true },
    { kind: "subagent", id: "s1", agentId: "child", label: "子任务", status: "done" },
    said("a3", "child text", { agentId: "child" } as Partial<ChatItem>),
    said("a4", "项目 A 已完成。", {
      reasoning: "why",
      reasoningDetailRef: "r4",
    } as Partial<ChatItem>),
    { kind: "system", id: "sys", text: "context note" },
    { kind: "system_error", id: "err", text: "模型出错" },
    user("u2"),
    said("a5", "好的"),
  ];
  const rows = mimiConversation(items);
  expect(rows.map((row) => row.id)).toEqual(["u1", "a4", "err", "u2", "a5"]);
  const reply = rows[1] as Extract<ChatItem, { kind: "assistant" }>;
  expect(reply.reasoning).toBe("");
  expect(reply).not.toHaveProperty("reasoningDetailRef");
  expect(reply.text).toBe("项目 A 已完成。");
});

test("the desktop's answer fills a turn with no reply, and steps aside once the Session has one", () => {
  const waiting: ChatItem[] = [
    user("u1", "mobile-a"),
    { kind: "tool", id: "t", name: "X", done: true },
  ];
  expect(repliedMimiInputs(waiting).has("mobile-a")).toBe(false);
  const outcomes = { "mobile-a": { kind: "reply", text: "收到，已经处理好了。" } } as const;
  expect(mimiConversation(waiting, outcomes)).toEqual([
    waiting[0]!,
    {
      kind: "assistant",
      id: "mimi-reply:mobile-a",
      text: "收到，已经处理好了。",
      reasoning: "",
      done: true,
    },
  ]);
  const caughtUp = [...waiting, said("a1", "收到，已经处理好了。")];
  expect(repliedMimiInputs(caughtUp).has("mobile-a")).toBe(true);
  expect(mimiConversation(caughtUp, outcomes).map((row) => row.id)).toEqual(["u1", "a1"]);
});

test("a failed or unanswered turn is said on that message", () => {
  const items = [user("u1", "mobile-a"), user("u2", "mobile-b"), user("u3", "mobile-c")];
  const rows = mimiConversation(items, {
    "mobile-a": { kind: "failed" },
    "mobile-b": { kind: "timeout" },
    "mobile-c": { kind: "none" },
  });
  expect(rows).toEqual([
    items[0]!,
    { kind: "system_error", id: "mimi-failed:mobile-a", text: MIMI_REPLY_FAILED },
    items[1]!,
    { kind: "system", id: "mimi-timeout:mobile-b", text: MIMI_REPLY_TIMEOUT },
    items[2]!,
  ]);
});

test("a message merged into another turn does not repeat that turn's reply", () => {
  // The first message's turn absorbed the second; both lookups return its text.
  const items = [user("u1", "mobile-a"), user("u2", "mobile-b"), said("a1", "两件事都办好了。")];
  const both = {
    "mobile-a": { kind: "reply", text: "两件事都办好了。" },
    "mobile-b": { kind: "reply", text: "两件事都办好了。" },
  } as const;
  expect(mimiConversation(items, both).map((row) => row.id)).toEqual(["u1", "u2", "a1"]);

  // Neither shown by the Session yet: only the first carries the shared answer.
  const pending: MimiPendingInput[] = [
    { clientMessageId: "mobile-a", text: "a", state: "delivered" },
    { clientMessageId: "mobile-b", text: "b", state: "delivered" },
    { clientMessageId: "mobile-c", text: "c", state: "delivered" },
    { clientMessageId: "mobile-d", text: "d", state: "delivered" },
  ];
  expect(
    mimiPendingAnswers(
      pending,
      { ...both, "mobile-c": { kind: "none" }, "mobile-d": { kind: "failed" } },
      [],
    ),
  ).toEqual({ "mobile-a": both["mobile-a"], "mobile-d": { kind: "failed" } });
  expect(mimiPendingAnswers(pending.slice(0, 1), both, [said("a1", "两件事都办好了。")])).toEqual(
    {},
  );
});

test("a WeChat message is marked, and so is what Mimi sent back: her GatewayReply text, else her reply", () => {
  const gateway = (id: string, text: string, extra: object = {}): ChatItem =>
    ({ kind: "tool", id, name: "GatewayReply", args: { text }, done: true, ...extra }) as ChatItem;
  const items: ChatItem[] = [
    user("u1", "im:wechat:abc"),
    gateway("g1", "明天九点提醒你"),
    said("a1", "已回复。"),
    user("u2", "im:wechat:def"),
    said("a2", "好的，收到"),
    user("u3", "mobile-x"),
    gateway("g3", "not for a channel"),
    said("a3", "手机上的回复"),
    user("u4", "im:wechat:ghi"),
    gateway("g4", "failed", { error: true }),
    gateway("g5", "child", { agentId: "child" }),
    said("a4", "最后的回复"),
  ];
  const { rows, marks } = mimiConversationRows(items);
  expect(
    rows.map((row) => [row.id, row.kind === "assistant" || row.kind === "user" ? row.text : ""]),
  ).toEqual([
    ["u1", "ask u1"],
    ["gateway:g1", "明天九点提醒你"],
    ["u2", "ask u2"],
    ["a2", "好的，收到"],
    ["u3", "ask u3"],
    ["a3", "手机上的回复"],
    ["u4", "ask u4"],
    ["a4", "最后的回复"],
  ]);
  expect(Object.fromEntries(marks)).toEqual({
    u1: { channel: "微信", direction: "from" },
    "gateway:g1": { channel: "微信", direction: "to" },
    u2: { channel: "微信", direction: "from" },
    a2: { channel: "微信", direction: "to" },
    u4: { channel: "微信", direction: "from" },
    a4: { channel: "微信", direction: "to" },
  });
});

test("only a delivery receipt joins the conversation; briefs and notices go to their own page", () => {
  const items: ChatItem[] = [
    user("u1", "im:wechat:a"),
    said("a1", "模型原话"),
    user("u2", "mobile-b"),
    said("a2", "好的"),
  ];
  const notes = readMimiChatNotes({
    notes: [
      { id: "first", text: "最早的提醒", at: 1 },
      {
        id: "receipt",
        text: "实际发到微信的话",
        replaces: "im:wechat:a",
        channel: "wechat",
        at: 2,
      },
      { id: "brief", text: "【早报】\n昨天做了两件事", after: "mobile-b", at: 3 },
      { id: "orphan", text: "不显示", replaces: "not-loaded" },
      { id: 3, text: "malformed" },
      null,
    ],
  });
  const { rows, marks } = mimiConversationRows(items, {}, notes);
  expect(rows.map((row) => row.id)).toEqual(["u1", "note:receipt", "u2", "a2"]);
  expect(marks.get("note:receipt")).toEqual({ channel: "微信", direction: "to" });
  expect(mimiNotices(notes)).toEqual([
    { id: "brief", title: "早报", body: "昨天做了两件事", at: 3 },
    { id: "first", title: "提醒", body: "最早的提醒", at: 1 },
  ]);
  expect(readMimiChatNotes(undefined)).toEqual([]);
});
