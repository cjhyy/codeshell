import { expect, test } from "bun:test";
import * as phone from "../apps/mobile/src/mimi-chat";
import * as desktop from "../packages/desktop/src/shared/mimi-chat";

// The phone app keeps its own copy of the chat log's reader (it cannot import
// the desktop's). Every Mimi window and the phone must turn the same lines
// into the same rows, so both copies run the same scenarios here.

const add = (seq: number, entry: Omit<desktop.MimiChatAddedEntry, "at">): desktop.MimiChatLine => ({
  seq,
  op: "add",
  entry: { at: 1_765_400_000_000 + seq, ...entry },
});
const set = (seq: number, id: string, patch: desktop.MimiChatPatch): desktop.MimiChatLine => ({
  seq,
  op: "set",
  id,
  at: 1_765_400_000_000 + seq,
  patch,
});

const LINES: desktop.MimiChatLine[] = [
  add(1, {
    id: "im:wechat:acct:owner:m1",
    who: "you",
    kind: "text",
    text: "帮我看看测试",
    from: "wechat",
    attachments: [{ kind: "image", name: "a.png", path: "/w/a.png", mime: "image/png" }],
  }),
  add(2, {
    id: "p1",
    who: "mimi",
    kind: "progress",
    text: "我先看看。",
    answers: "im:wechat:acct:owner:m1",
  }),
  add(3, {
    id: "r1",
    who: "mimi",
    kind: "text",
    text: "测试都过了。",
    answers: "im:wechat:acct:owner:m1",
    delivery: { channel: "wechat", state: "sending", key: "k1" },
  }),
  set(4, "r1", {
    delivery: {
      channel: "wechat",
      state: "waiting",
      key: "k1",
      reason: "stale_context",
      detail: "ret=-2",
    },
  }),
  add(5, {
    id: "w1",
    who: "mimi",
    kind: "work",
    text: "修登录",
    answers: "im:wechat:acct:owner:m1",
    work: { sessionId: "s1", title: "登录修复", taskId: "t1", workspace: "/w", resumed: true },
  }),
  add(6, { id: "d1", who: "system", kind: "divider", text: "上一段：测试", before: "mobile-0001" }),
  add(7, {
    id: "mobile-0001",
    who: "you",
    kind: "text",
    text: "再看一下",
    from: "phone",
    input: "queued",
  }),
  set(8, "mobile-0001", { input: null }),
  add(9, {
    id: "n1",
    who: "mimi",
    kind: "notice",
    text: "【早报】\n昨天",
    delivery: { channel: "wechat", state: "sent" },
  }),
  set(10, "r1", {
    text: "测试都过了，已重跑。",
    edited: true,
    delivery: { channel: "wechat", state: "sent", key: "k1", sentAt: 1_765_400_100_000 },
  }),
  add(11, {
    id: "e1",
    who: "system",
    kind: "text",
    text: "这一轮出错了",
    error: "timeout",
    answers: "mobile-0001",
  }),
  add(12, { id: "later", who: "mimi", kind: "text", text: "原话", answers: "mobile-0001" }),
  set(13, "later", { text: "更正后的话", edited: true }),
  set(14, "r1", {
    delivery: { channel: "wechat", state: "failed", key: "k1", reason: "unconfirmed" },
  }),
];

type AnyView = desktop.MimiChatView | phone.MimiChatView;
function shape(view: AnyView, rows: readonly object[]) {
  return {
    rows,
    held: [...view.held.keys()].sort(),
    oldestSeq: view.oldestSeq,
    hasMore: view.hasMore,
  };
}
const desktopShape = (view: desktop.MimiChatView) => shape(view, desktop.mimiChatRows(view));
const phoneShape = (view: phone.MimiChatView) => shape(view, phone.mimiChatRows(view));

/** The rows a read returns: what the file holds after `upTo`, oldest first. */
function page(upTo: number, from: number, hasMore: boolean) {
  const view = desktop.applyMimiChatLines(
    desktop.EMPTY_MIMI_CHAT_VIEW,
    LINES.filter((line) => line.seq <= upTo),
  );
  const entries = desktop
    .mimiChatRows(view)
    .filter((entry) => entry.seq >= from)
    .sort((a, b) => a.seq - b.seq);
  return { entries, hasMore };
}

test("the phone knows every value the desktop writes, and listens for its pushes", () => {
  expect([...phone.MIMI_CHAT_WHO]).toEqual([...desktop.MIMI_CHAT_WHO]);
  expect([...phone.MIMI_CHAT_KINDS]).toEqual([...desktop.MIMI_CHAT_KINDS]);
  expect([...phone.MIMI_CHAT_INPUT_STATES]).toEqual([...desktop.MIMI_CHAT_INPUT_STATES]);
  expect([...phone.MIMI_CHAT_DELIVERY_STATES]).toEqual([...desktop.MIMI_CHAT_DELIVERY_STATES]);
  expect([...phone.MIMI_CHAT_DELIVERY_REASONS]).toEqual([...desktop.MIMI_CHAT_DELIVERY_REASONS]);
  expect(phone.MIMI_CHAT_CHANGED_METHOD).toBe(desktop.MIMI_CHAT_CHANGED_METHOD);
});

test("a pushed line reads the same on the phone as from the desktop's file", () => {
  for (const line of LINES) {
    const wire = JSON.parse(JSON.stringify(line));
    expect(phone.readMimiChatLine(wire)).toEqual(desktop.parseMimiChatLine(JSON.stringify(line)));
  }
  for (const torn of [
    { seq: 0, op: "add", entry: {} },
    { seq: 3, op: "set", id: "x", at: 1 },
    null,
  ])
    expect(phone.readMimiChatLine(torn)).toBe(desktop.parseMimiChatLine(JSON.stringify(torn)));
});

test("a page read on the phone keeps every field of every row", () => {
  const { entries } = page(LINES.length, 1, false);
  const read = phone.readMimiChatPage(
    JSON.parse(JSON.stringify({ petSessionId: "pet-1", entries, hasMore: false })),
  );
  expect(read?.entries).toEqual(entries as unknown as phone.MimiChatEntry[]);
});

test("pushes in any order and batch make the same rows on the phone as on the desktop", () => {
  const orders = [
    LINES,
    [...LINES].reverse(),
    [...LINES.filter((line) => line.op === "set"), ...LINES.filter((line) => line.op === "add")],
  ];
  for (const order of orders) {
    let mine = desktop.EMPTY_MIMI_CHAT_VIEW;
    let theirs = phone.EMPTY_MIMI_CHAT_VIEW;
    for (let start = 0; start < order.length; start += 3) {
      const batch = order.slice(start, start + 3);
      mine = desktop.applyMimiChatLines(mine, batch);
      theirs = phone.applyMimiChatLines(theirs, batch as phone.MimiChatLine[]);
      expect(phoneShape(theirs)).toEqual(desktopShape(mine));
    }
  }
});

test("reads, pushes, older pages and a missed stretch merge the same on both", () => {
  const steps: Array<
    | { push: desktop.MimiChatLine[] }
    | { read: { entries: desktop.MimiChatEntry[]; hasMore: boolean } }
  > = [
    // Lines pushed while the first read is on its way.
    { push: LINES.filter((line) => line.seq >= 5 && line.seq <= 8) },
    { read: page(8, 4, true) },
    { push: LINES.filter((line) => line.seq >= 9 && line.seq <= 11) },
    // Older rows, on demand.
    { read: page(11, 1, false) },
    // An empty page settles nothing new.
    { read: { entries: [], hasMore: false } },
    // Offline through seq 13, then a latest page that starts after all it held.
    { read: page(14, 12, true) },
    { push: LINES.filter((line) => line.seq === 14) },
  ];
  let mine = desktop.EMPTY_MIMI_CHAT_VIEW;
  let theirs = phone.EMPTY_MIMI_CHAT_VIEW;
  for (const step of steps) {
    if ("push" in step) {
      mine = desktop.applyMimiChatLines(mine, step.push);
      theirs = phone.applyMimiChatLines(theirs, step.push as phone.MimiChatLine[]);
    } else {
      mine = desktop.mergeMimiChatPage(mine, step.read);
      theirs = phone.mergeMimiChatPage(theirs, step.read as unknown as phone.MimiChatPage);
    }
    expect(phoneShape(theirs)).toEqual(desktopShape(mine));
  }
  // The missed stretch restarted the view from the latest page.
  expect(desktop.mimiChatRows(mine).map((entry) => entry.id)).toEqual(["later"]);
});
