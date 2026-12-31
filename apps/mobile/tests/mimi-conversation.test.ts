import { expect, test } from "bun:test";
import { mimiTurnStarts } from "../src/mimi-avatar";
import {
  EMPTY_MIMI_CHAT_VIEW,
  mergeMimiChatPage,
  readMimiChatPage,
  applyMimiChatLines,
  type MimiChatEntry,
} from "../src/mimi-chat";
import {
  mimiDeliveryNote,
  mimiNotices,
  mimiPhoneRows,
  mimiTurnKinds,
  mimiWork,
  type MimiPhoneRow,
} from "../src/mimi-conversation";

test("a confirmed Mimi upload remains visible until its log row arrives", () => {
  const attachments = [
    { name: "screenshot.png", mime: "image/png", size: 1234 },
    { name: "notes.txt", mime: "text/plain", size: 32 },
  ];
  const pending = [
    { clientMessageId: "photo", text: "", attachments, state: "delivered" as const },
  ];
  expect(mimiPhoneRows(EMPTY_MIMI_CHAT_VIEW, pending)[0]?.item).toEqual({
    kind: "user",
    id: "photo",
    text: "",
    attachments,
  });
  const entries = [
    row({
      id: "photo",
      who: "you",
      text: "",
      attachments: [{ kind: "image", name: "screenshot.png", path: "/fixture/image" }],
    }),
  ];
  const rows = mimiPhoneRows(view(entries), pending);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.item).toMatchObject({
    attachments: [{ name: "screenshot.png", path: "/fixture/image" }],
  });
});

const AT = Date.UTC(2026, 11, 11, 1, 0);
let seq = 0;
function row(entry: Partial<MimiChatEntry> & Pick<MimiChatEntry, "id" | "who">): MimiChatEntry {
  seq += 1;
  return { kind: "text", text: entry.id, at: AT + seq, seq, rev: seq, ...entry };
}
const view = (entries: MimiChatEntry[], hasMore = false) =>
  mergeMimiChatPage(EMPTY_MIMI_CHAT_VIEW, { entries, hasMore });
const brief = (rows: MimiPhoneRow[]) =>
  rows.map((item) => [item.who, item.item.kind, item.id, ...item.notes.map((note) => note.text)]);

test("only conversation bubbles and pending inputs appear, with no system or work rows", () => {
  const entries = [
    row({ id: "im:wechat:a", who: "you", from: "wechat", text: "帮我看看测试" }),
    row({ id: "p1", who: "mimi", kind: "progress", text: "我先看看。", answers: "im:wechat:a" }),
    row({
      id: "r1",
      who: "mimi",
      text: "测试都过了。",
      answers: "im:wechat:a",
      delivery: { channel: "wechat", state: "sent" },
    }),
    row({
      id: "w1",
      who: "mimi",
      kind: "work",
      text: "修登录",
      work: { sessionId: "s1", title: "登录修复" },
    }),
    row({ id: "brief:1", who: "mimi", kind: "notice", text: "【早报】\n昨天做了三件事" }),
    row({ id: "mobile-0001", who: "you", from: "phone", text: "再看一下", input: "queued" }),
    row({
      id: "e1",
      who: "system",
      text: "这一轮出错了：超时",
      error: "timeout",
      answers: "mobile-0001",
    }),
    row({ id: "d1", who: "system", kind: "divider", text: "上一段：测试与登录" }),
  ];
  const rows = mimiPhoneRows(view(entries), [
    { clientMessageId: "mobile-0001", text: "再看一下", state: "delivered" },
    { clientMessageId: "mobile-0002", text: "还在吗", state: "sending" },
    { clientMessageId: "mobile-0003", text: "第三条", state: "failed", note: "连接已失效" },
  ]);
  expect(brief(rows)).toEqual([
    ["you", "user", "im:wechat:a"],
    ["mimi", "assistant", "p1"],
    ["mimi", "assistant", "r1", "已发送到微信"],
    ["you", "user", "mobile-0001", "已排队，将在下一个执行步骤加入当前回复"],
    ["you", "user", "mobile-0002", "发送中…"],
    ["you", "user", "mobile-0003", "连接已失效"],
  ]);
  const first = rows[0]!;
  expect(first.kind === "message" && first.from).toBe("微信");
  expect(rows[1]!.kind === "message" && rows[1]!.progress).toBe(true);
  // The phone's own messages carry no source label.
  expect(rows[3]!.kind === "message" && rows[3]!.from).toBeUndefined();
  expect(mimiWork(view(entries))).toEqual([
    { sessionId: "s1", title: "登录修复", text: "修登录", at: entries[3]!.at },
  ]);
});

test("a divider stays in the log without creating a chat bubble", () => {
  const owner = row({ id: "o1", who: "you", text: "新话题" });
  const divider = row({ id: "d1", who: "system", kind: "divider", text: "", before: "o1" });
  const rows = mimiPhoneRows(view([owner, divider]));
  expect(rows.map((item) => item.id)).toEqual(["o1"]);
});

test("files travel with the row: inline for an owner message, beside Mimi's reply", () => {
  const image = {
    kind: "image" as const,
    name: "a.png",
    path: "/w/.code-shell/attachments/s/a.png",
    mime: "image/png",
  };
  const rows = mimiPhoneRows(
    view([
      row({ id: "o1", who: "you", attachments: [image] }),
      row({
        id: "m1",
        who: "mimi",
        text: "",
        attachments: [{ kind: "file", name: "qr.txt", path: "/q/qr.txt" }],
      }),
    ]),
  );
  const [owner, reply] = rows;
  expect(owner!.kind === "message" && owner!.item).toEqual({
    kind: "user",
    id: "o1",
    text: "o1",
    attachments: [{ name: "a.png", path: image.path, size: 0, mime: "image/png" }],
  });
  expect(reply!.kind === "message" && reply!.attachments).toEqual([
    { kind: "file", name: "qr.txt", path: "/q/qr.txt" },
  ]);
});

test("delivery notes say what became of a message in the desktop's words", () => {
  const sentAt = new Date(2026, 11, 11, 9, 5).getTime();
  expect(mimiDeliveryNote({ channel: "wechat", state: "sent" })).toEqual({
    tone: "ok",
    text: "已发送到微信",
  });
  expect(mimiDeliveryNote({ channel: "wechat", state: "sent", sentAt }).text).toBe(
    "已补发到微信 · 09:05",
  );
  expect(mimiDeliveryNote({ channel: "lark", state: "sending" })).toEqual({
    tone: "muted",
    text: "正在发到飞书…",
  });
  expect(
    mimiDeliveryNote({ channel: "wechat", state: "waiting", reason: "stale_context" }),
  ).toEqual({
    tone: "warn",
    text: "微信暂时发不出去（会话已过期），你下次在微信发消息时会原样补发",
  });
  expect(mimiDeliveryNote({ channel: "wechat", state: "failed", reason: "unconfirmed" })).toEqual({
    tone: "warn",
    text: "可能已发到微信，但没能确认送达",
  });
  expect(mimiDeliveryNote({ channel: "telegram", state: "failed", reason: "rejected" })).toEqual({
    tone: "err",
    text: "没能发到Telegram（对方拒收）",
  });
  expect(mimiDeliveryNote({ channel: "x-chat", state: "failed" }).text).toBe(
    "没能发到x-chat（原因不明）",
  );
});

test("a corrected reply says so, above how it went out", () => {
  const rows = mimiPhoneRows(
    view([
      row({
        id: "r1",
        who: "mimi",
        edited: true,
        delivery: { channel: "wechat", state: "failed", reason: "auth_expired" },
      }),
    ]),
  );
  expect(rows[0]!.kind === "message" && rows[0]!.notes).toEqual([
    { tone: "muted", text: "结果已更新" },
    { tone: "err", text: "没能发到微信（登录已过期）" },
  ]);
});

test("her briefs and notices are listed newest first, titled by their 【name】", () => {
  const entries = [
    row({ id: "n1", who: "mimi", kind: "notice", text: "Codex 那边的测试跑完了。" }),
    row({ id: "o1", who: "you", text: "好" }),
    row({
      id: "n2",
      who: "mimi",
      kind: "notice",
      text: "【早报】\n**昨天做了**\n- 手机会话列表改版",
      delivery: { channel: "wechat", state: "waiting", reason: "stale_context" },
    }),
  ];
  const notices = mimiNotices(view(entries));
  expect(notices.map(({ id, title, body }) => ({ id, title, body }))).toEqual([
    { id: "n2", title: "早报", body: "**昨天做了**\n- 手机会话列表改版" },
    { id: "n1", title: "提醒", body: "Codex 那边的测试跑完了。" },
  ]);
  expect(notices[0]!.at).toBe(entries[2]!.at);
  expect(notices[0]!.note?.tone).toBe("warn");
  expect(notices[1]!.note).toBeUndefined();
});

test("her avatar heads each of her turns, not every row inside one", () => {
  const rows = mimiPhoneRows(
    view([
      row({ id: "o1", who: "you" }),
      row({ id: "p1", who: "mimi", kind: "progress" }),
      row({ id: "w1", who: "mimi", kind: "work", work: { sessionId: "s", title: "t" } }),
      row({ id: "r1", who: "mimi" }),
      row({ id: "e1", who: "system" }),
      row({ id: "o2", who: "you" }),
      row({ id: "d1", who: "system", kind: "divider" }),
      row({ id: "r2", who: "mimi" }),
    ]),
  );
  expect([...mimiTurnStarts(mimiTurnKinds(rows))]).toEqual(["p1", "r2"]);
});

test("Mimi activity follows the latest explicit work link without inventing task state", () => {
  const work = { sessionId: "same", title: "第一版" };
  const entries = [
    row({ id: "a", who: "mimi", kind: "work", work }),
    row({ id: "b", who: "mimi", kind: "progress", text: "还在核对" }),
    row({ id: "c", who: "mimi", kind: "work", work: { ...work, sessionId: "other" } }),
    row({ id: "d", who: "mimi", kind: "work", work: { ...work, title: "第二版", resumed: true } }),
    row({ id: "e", who: "mimi", kind: "text", text: "已完成" }),
  ];
  const log = view(entries);
  expect(mimiWork(log).map((item) => [item.sessionId, item.title, item.resumed])).toEqual([
    ["same", "第二版", true],
    ["other", "第一版", undefined],
  ]);
  expect(mimiPhoneRows(log).map((row) => row.id)).toEqual(["b", "e"]);
});

test("only visible owner and Mimi messages survive mixed pages, pushes, edits and replay", () => {
  const entries = [
    row({ id: "question", who: "you" }),
    row({ id: "first", who: "mimi", kind: "progress", text: "中途", answers: "question" }),
    ...["reasoning", "tool", "log", "subagent", "approval"].map((kind) => ({
      ...row({ id: kind, who: "mimi" }),
      kind,
      attachments: [{ kind: "file", name: "internal", path: "/fixture/log" }],
    })),
    { ...row({ id: "other", who: "mimi" }), agentId: "child" },
    {
      ...row({ id: "private", who: "mimi" }),
      hidden: true,
      attachments: [{ kind: "file", name: "internal", path: "/fixture/private" }],
    },
    row({ id: "blank", who: "mimi", text: "  " }),
    row({ id: "bad-work", who: "mimi", kind: "work" }),
    row({ id: "second", who: "mimi", kind: "progress", text: "中途", answers: "question" }),
    row({ id: "final", who: "mimi", text: "最后", answers: "question" }),
  ];
  const page = readMimiChatPage({ petSessionId: "pet", entries, hasMore: false })!;
  const final = page.entries.at(-1)!;
  const pushed = applyMimiChatLines(EMPTY_MIMI_CHAT_VIEW, [
    { op: "add", seq: final.seq, entry: final },
    { op: "set", seq: final.seq + 1, id: "final", at: AT, patch: { text: "已更正" } },
  ]);
  const merged = mergeMimiChatPage(mergeMimiChatPage(pushed, page), page);
  const rows = mimiPhoneRows(merged);
  expect(rows.map((row) => row.id)).toEqual(["question", "first", "second", "final"]);
  expect(rows.map((row) => row.kind === "message" && "text" in row.item && row.item.text)).toEqual([
    "question",
    "中途",
    "中途",
    "已更正",
  ]);
});

test("Mimi's own follow-up about linked work is a reply and updates activity", () => {
  const work = { sessionId: "story", title: "整理文档" };
  const entries = [
    row({ id: "sent", who: "mimi", kind: "work", work }),
    row({ id: "closure", who: "mimi", text: "已经整理好。", work }),
  ];
  expect(mimiWork(view(entries))).toEqual([
    { ...work, at: entries[1]!.at, text: "已经整理好。", reply: true },
  ]);
  expect(mimiPhoneRows(view(entries)).map((item) => item.id)).toEqual(["closure"]);
});
