import { afterEach, beforeEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { sessionItem, sessionTurn } from "@cjhyy/code-shell-core/session-v2";
import type { SessionItem, SessionTurn } from "@cjhyy/code-shell-core/session-v2";
import { ensureMiniDom, flushMicrotasks } from "../src/test-utils/renderHook.js";
import { setApiProject, setApiWorkspace } from "./api-context.js";
import { hubSessionRows } from "./hub-session/rows.js";
import type { HubSessionFeed } from "./hub-session/types.js";
import { useTranscriptWindow } from "./useTranscriptWindow.js";
import { HubQuickChat } from "./HubQuickChat.js";
import type { HubSessionLink } from "./hub-session/link.js";
import { WorkbenchTranscript } from "./WorkbenchTranscript.js";
import type { WorkbenchController } from "./workbench-types.js";

function nodes(node: any): any[] {
  return [node, ...Array.from(node.childNodes ?? []).flatMap(nodes)];
}
function props(node: any): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? node[key] : {};
}
function text(node: any): string {
  if (node.nodeType === 3) return node.nodeValue ?? node.textContent ?? "";
  const children = Array.from(node.childNodes ?? []);
  return children.length ? children.map(text).join("") : (node.textContent ?? "");
}
const classes = (node: any) => String(props(node).className ?? "").split(/\s+/);
const byClass = (...names: string[]) =>
  nodes(container).filter((node) => names.every((name) => classes(node).includes(name)));
const buttons = (label: string) =>
  nodes(container).filter(
    (node) => (node.tagName === "BUTTON" || node.tagName === "A") && text(node).includes(label),
  );
async function click(node: any) {
  await act(async () => {
    props(node).onClick?.({ preventDefault() {}, stopPropagation() {} });
    await flushMicrotasks();
  });
}

const attachmentId = "att_0123456789abcdef_00000000-0000-4000-8000-000000000001";
const base = (turnId: string, itemId: string, ordinal: number, ordinalInFrame = 0) => ({
  turnId,
  itemId,
  ordinal,
  ordinalInFrame,
  updatedOrdinal: ordinal,
  status: "completed" as const,
  source: { channel: "native" as const },
});
const item = (value: Record<string, unknown>): SessionItem => sessionItem.parse(value);
const turn = (turnId: string, ordinal: number, extra: Record<string, unknown> = {}): SessionTurn =>
  sessionTurn.parse({
    turnId,
    ordinal,
    updatedOrdinal: ordinal,
    status: "completed",
    stats: { operations: 0, subAgents: 0, byType: {}, backgroundRunning: 0 },
    ...extra,
  });
const user = (turnId: string, ordinal: number, body: string, extra = {}) =>
  item({
    ...base(turnId, "user-input", ordinal),
    type: "userMessage",
    text: { text: body },
    attachments: [{ attachmentId, name: "资料.txt", mime: "text/plain", size: 24 }],
    clientMessageId: "user-input",
    ...extra,
  });
const answer = (turnId: string, ordinal: number, body: string, extra = {}) =>
  item({
    ...base(turnId, "answer", ordinal),
    type: "agentMessage",
    text: { text: body },
    ...extra,
  });

const feed = (patch: Partial<HubSessionFeed> = {}): HubSessionFeed => ({
  hostId: "host-a",
  sessionId: "hub-history",
  generation: "incarnation-1",
  phase: "ready",
  turns: [turn("first-turn", 1)],
  items: [user("first-turn", 1, "问题"), answer("first-turn", 3, "HUB-ATTACHMENT-ANSWER")],
  ...patch,
});

function Harness({ controller }: { controller: WorkbenchController }) {
  const listRef = React.useRef<HTMLDivElement | null>(null);
  const rows = React.useMemo(
    () => (controller.sessionFeed ? hubSessionRows(controller.sessionFeed) : controller.chat.items),
    [controller.sessionFeed, controller.chat.items],
  );
  const transcript = useTranscriptWindow({
    items: rows,
    scope: JSON.stringify([controller.workspaceKey, controller.activeId]),
    loading: false,
    listRef,
    pauseFollowing: () => {},
  });
  return (
    <WorkbenchTranscript
      controller={controller}
      transcript={transcript}
      web
      empty={false}
      startNewSession={() => {}}
      openMessageFile={() => {}}
      approvalAnchor={null}
    />
  );
}

const legacyItems = [{ kind: "user", id: "legacy", text: "内部输入" }];
const controller = (sessionFeed?: HubSessionFeed, patch: Partial<WorkbenchController> = {}) =>
  ({
    host: "hub",
    workspaceApi: true,
    connection: "open",
    activeId: sessionFeed?.sessionId ?? "hub-history",
    workspaceKey: "workspace-a",
    chat: { items: legacyItems, run: "idle" },
    running: false,
    approvals: [],
    approvalContent: null,
    sessionFeed,
    ...patch,
  }) as unknown as WorkbenchController;

let root: Root;
let container: any;
let fetches: { url: string; signal: AbortSignal; resolve: (r: Response) => void }[];
let saved: { href: string; download: string }[];
const realFetch = globalThis.fetch;
const realCreate = URL.createObjectURL;
const realRevoke = URL.revokeObjectURL;
let blobs: Blob[];

test("Hub Quick Chat opens on demand and releases its own view on close", async () => {
  const submitted: unknown[] = [];
  let opens = 0;
  let closes = 0;
  const chat = {
    view: { state: { optimistic: [], turns: [] } },
    handle: {
      async submit(input: { text: string }) {
        submitted.push(input);
        if (submitted.length === 1) throw Error("reply lost");
        return { receipt: { status: "rejected", message: "permission changed" } };
      },
      async close() {
        closes++;
      },
    },
    kind: "open",
  };
  const link = {
    async openQuickChat(id: string) {
      expect(id).toBe("parent");
      opens++;
      return chat;
    },
    quickFeed: () => feed(),
  } as unknown as HubSessionLink;
  await act(async () => {
    root.render(<HubQuickChat parent="parent" link={link} available />);
  });
  const action = () =>
    nodes(container)
      .filter((n) => n.tagName === "BUTTON")
      .at(-1);
  await click(action());
  expect(opens).toBe(0);
  expect(text(container)).toMatch(/临时保存|temporary chat/);
  await click(action());
  expect(opens).toBe(1);
  const field = () => nodes(container).find((n) => n.tagName === "TEXTAREA");
  await act(async () => props(field()).onChange({ target: { value: "side question" } }));
  await click(action());
  expect(submitted).toMatchObject([{ text: "side question" }]);
  await click(action());
  expect(submitted[1]).toEqual(submitted[0]);
  await click(action());
  expect(submitted[2]).not.toEqual(submitted[1]);
  expect(text(container)).toContain("permission changed");
  expect(props(field()).value).toBe("side question");
  await click(buttons("×")[0]);
  expect(closes).toBe(1);
  expect(field()).toBeUndefined();
});

async function render(value: WorkbenchController) {
  await act(async () => {
    root.render(<Harness controller={value} />);
    await flushMicrotasks();
  });
}

beforeEach(() => {
  ensureMiniDom();
  container = document.createElement("div");
  root = createRoot(container);
  fetches = [];
  saved = [];
  blobs = [];
  setApiWorkspace("/private/cwd");
  setApiProject(null);
  globalThis.fetch = ((url: string, init: RequestInit) =>
    new Promise<Response>((resolve) =>
      fetches.push({ url, signal: init.signal!, resolve }),
    )) as typeof fetch;
  URL.createObjectURL = (blob: Blob) => {
    blobs.push(blob);
    return "blob:fixture";
  };
  URL.revokeObjectURL = () => {};
  const create = document.createElement.bind(document);
  (document as any).createElement = (tag: string) => {
    const element: any = create(tag);
    if (tag === "a")
      element.click = () => saved.push({ href: element.href, download: element.download });
    return element;
  };
});

afterEach(async () => {
  await act(async () => root.unmount());
  globalThis.fetch = realFetch;
  URL.createObjectURL = realCreate;
  URL.revokeObjectURL = realRevoke;
  setApiWorkspace(undefined);
  setApiProject(null);
});

test("v3 feed wins over legacy chat: user text and the attachment come from the item", async () => {
  await render(controller(feed()));
  const users = byClass("msg", "user");
  expect(users).toHaveLength(1);
  expect(text(users[0])).toContain("问题");
  expect(text(container)).not.toContain("内部输入");
  expect(byClass("msg", "assistant").map(text).join("")).toContain("HUB-ATTACHMENT-ANSWER");
  const [open] = buttons("资料.txt");
  expect(open?.tagName).toBe("BUTTON");
  await click(open);
  expect(fetches.map((f) => f.url)).toEqual([
    "/api/v1/session-attachments/content?hostId=host-a&sessionId=hub-history&turnId=first-turn&itemId=user-input&attachmentId=" +
      attachmentId,
  ]);
  const bytes = new TextEncoder().encode("仅用于测试的附件");
  await act(async () => {
    fetches[0]!.resolve(new Response(bytes, { status: 200 }));
    await flushMicrotasks();
  });
  expect(saved).toEqual([{ href: "blob:fixture", download: "资料.txt" }]);
  expect(new Uint8Array(await blobs[0]!.arrayBuffer())).toEqual(bytes);
});

test("an empty user text stays empty beside its attachment; the project route is kept", async () => {
  const project = "00000000-0000-4000-8000-0000000000aa";
  setApiProject(project);
  await render(controller(feed({ items: [user("first-turn", 1, "")] })));
  const [row] = byClass("msg", "user");
  expect(text(row).replace("📎", "").trim()).toBe("资料.txt");
  await click(buttons("资料.txt")[0]);
  expect(fetches[0]!.url.startsWith(`/p/${project}/api/v1/session-attachments/content?`)).toBe(
    true,
  );
  expect(fetches[0]!.url).not.toContain("workspace");
  expect(fetches[0]!.url).not.toContain("cwd");
});

test("no attachment link without a complete item address", async () => {
  await render(controller(feed({ hostId: "" })));
  expect(buttons("资料.txt")).toHaveLength(0);
  expect(text(byClass("msg", "user")[0])).toContain("资料.txt");
});

test("same item ids in two turns stay separate and update in place", async () => {
  const value = feed({
    turns: [turn("first-turn", 1), turn("second-turn", 5)],
    items: [
      user("first-turn", 1, "第一问"),
      answer("first-turn", 3, "第一答"),
      user("second-turn", 5, "第二问"),
      answer("second-turn", 7, "第二", { status: "inProgress" }),
    ],
  });
  await render(controller(value));
  expect(byClass("msg", "user").map(text)).toEqual([
    expect.stringContaining("第一问"),
    expect.stringContaining("第二问"),
  ]);
  const before = byClass("msg", "assistant");
  expect(before).toHaveLength(2);
  const next = {
    ...value,
    items: [...value.items.slice(0, 3), answer("second-turn", 7, "第二答完成")],
  };
  await render(controller(next));
  const after = byClass("msg", "assistant");
  expect(after[0]).toBe(before[0]);
  expect(after[1]).toBe(before[1]);
  expect(text(after[0])).toContain("第一答");
  expect(text(after[1])).toContain("第二答完成");
});

test("a late attachment reply after switching session or project is discarded", async () => {
  await render(controller(feed()));
  await click(buttons("资料.txt")[0]);
  const pending = fetches[0]!;
  await render(
    controller(feed({ sessionId: "other", items: [answer("other-turn", 1, "OTHER")] }), {
      workspaceKey: "workspace-b",
    }),
  );
  expect(pending.signal.aborted).toBe(true);
  await act(async () => {
    pending.resolve(new Response("old", { status: 200 }));
    await flushMicrotasks();
  });
  expect(saved).toEqual([]);
  expect(text(container)).toContain("OTHER");
  expect(text(container)).not.toContain("资料.txt");
});

test("revoked access shows an error in that message only", async () => {
  await render(controller(feed()));
  await click(buttons("资料.txt")[0]);
  await act(async () => {
    fetches[0]!.resolve(new Response("", { status: 401 }));
    await flushMicrotasks();
  });
  expect(saved).toEqual([]);
  const alert = nodes(byClass("msg", "user")[0]).find((n) => props(n).role === "alert");
  expect(text(alert)).toContain("已无权读取此附件");
  await render(controller(feed({ generation: "incarnation-2" })));
  expect(nodes(container).some((n) => props(n).role === "alert")).toBe(false);
});

test("a truncated answer reads its full UTF-8 text by address, discarding stale replies", async () => {
  const calls: unknown[] = [];
  const replies: ((value: any) => void)[] = [];
  const readRange: HubSessionFeed["readRange"] = (turnId, itemId, range) => {
    calls.push([turnId, itemId, range]);
    return new Promise((resolve) => replies.push(resolve));
  };
  const long = answer("first-turn", 3, "你好", {
    text: { text: "你好", truncated: true, totalLength: 12 },
  });
  const value = feed({ items: [long], readRange });
  await render(controller(value));
  expect(buttons("复制回复")).toHaveLength(0);
  await click(buttons("显示完整内容")[0]);
  await act(async () => {
    replies[0]!({
      part: { status: "ok", field: "text", offset: 0, text: "你好", totalLength: 12, end: false },
    });
    await flushMicrotasks();
  });
  await act(async () => {
    replies[1]!({
      part: { status: "ok", field: "text", offset: 6, text: "世界", totalLength: 12, end: true },
    });
    await flushMicrotasks();
  });
  expect(calls).toEqual([
    ["first-turn", "answer", { field: "text", offset: 0, length: 262144 }],
    ["first-turn", "answer", { field: "text", offset: 6, length: 262144 }],
  ]);
  expect(text(byClass("msg", "assistant")[0])).toContain("你好世界");
  expect(buttons("复制回复")).toHaveLength(1);
  await render(controller({ ...value, items: [{ ...long, updatedOrdinal: 4 }] }));
  expect(text(container)).not.toContain("你好世界");
  expect(buttons("复制回复")).toHaveLength(0);

  await render(controller({ ...value, generation: "incarnation-2" }));
  await click(buttons("显示完整内容")[0]);
  await render(controller({ ...value, generation: "incarnation-3" }));
  await act(async () => {
    replies[2]!({
      part: { status: "ok", field: "text", offset: 0, text: "旧回包", totalLength: 9, end: true },
    });
    await flushMicrotasks();
  });
  expect(text(container)).not.toContain("旧回包");
});

test("a range reply for another offset is refused instead of shown", async () => {
  const readRange: HubSessionFeed["readRange"] = async () => ({
    part: { status: "ok", field: "text", offset: 5, text: "错位", totalLength: 12, end: true },
  });
  const long = answer("first-turn", 3, "你好", {
    text: { text: "你好", truncated: true, totalLength: 12 },
  });
  await render(controller(feed({ items: [long], readRange })));
  await click(buttons("显示完整内容")[0]);
  expect(text(container)).not.toContain("错位");
  expect(text(container)).toContain("读取失败");
});

test("tools, reasoning, notices and subagents render from their protocol fields", async () => {
  const opened: string[] = [];
  const t = "first-turn";
  const items = [
    item({ ...base(t, "think", 2), type: "reasoning", text: { text: "推理内容" } }),
    item({
      ...base(t, "cmd", 3),
      type: "commandExecution",
      toolCallId: "call-1",
      toolName: "Bash",
      command: { text: "ls -la" },
      result: { text: "total 0" },
      exitCode: 2,
      status: "failed",
    }),
    item({
      ...base(t, "edit", 4),
      type: "fileChange",
      scope: "tool",
      files: [{ path: "src/a.ts", status: "modified", added: 3, removed: 1 }],
    }),
    item({
      ...base(t, "tool", 5),
      type: "toolCall",
      toolName: "Fetch",
      isError: true,
      error: { text: "工具失败" },
      status: "failed",
    }),
    item({
      ...base(t, "agent", 6),
      type: "subAgent",
      agentKind: "native",
      agentId: "agent-1",
      description: "子任务描述",
      childCount: 2,
    }),
    item({
      ...base(t, "todo", 7),
      type: "todoList",
      tasks: [{ id: "1", subject: "写测试", status: "completed" }],
    }),
    item({
      ...base(t, "warn", 8),
      type: "notice",
      level: "error",
      notice: "error",
      text: { text: "出错了" },
    }),
  ];
  await render(
    controller(
      feed({
        items,
        turns: [turn(t, 1, { status: "failed", error: { text: "轮失败原因" } })],
        openSubAgent: (value) => opened.push(value.itemId),
      }),
    ),
  );
  // The steps fold behind one line; what failed among them shows without opening it.
  expect(text(container)).toContain("执行 1 条命令 · 改动文件 1 次 · 调用工具 1 次 · 2 步失败");
  expect(text(container)).not.toContain("total 0");
  await click(byClass("hub-steps-line")[0]);
  const all = text(container);
  for (const expected of [
    "推理内容",
    "ls -la",
    "total 0",
    "退出码 2",
    "src/a.ts",
    "+3",
    "-1",
    "工具失败",
    "子任务描述",
    "写测试",
    "出错了",
    "轮失败原因",
  ])
    expect(all).toContain(expected);
  expect(byClass("msg", "tool", "tool-error").length).toBeGreaterThanOrEqual(2);
  expect(byClass("msg", "error").map(text).join("")).toContain("出错了");
  await click(buttons("子任务描述")[0]);
  expect(opened).toEqual(["agent"]);
});

test("deleting earlier messages does not read as an ordinary compaction", async () => {
  const t = "first-turn";
  const boundary = (itemId: string, ordinal: number, strategy: string) =>
    item({ ...base(t, itemId, ordinal), type: "contextCompaction", boundary: "compact", strategy });
  await render(
    controller(feed({ items: [boundary("summary", 2, "summary"), boundary("snip", 3, "snip")] })),
  );
  expect(byClass("msg", "info").map(text)).toEqual(["上下文已压缩", "已从上下文删掉较早的内容"]);
});

test("a tool detail is read by its address and must match it", async () => {
  const reads: unknown[] = [];
  const t = "first-turn";
  const preview = item({
    ...base(t, "cmd", 3),
    type: "commandExecution",
    command: { text: "make" },
  });
  const full = item({
    ...base(t, "cmd", 3),
    type: "commandExecution",
    command: { text: "make" },
    result: { text: "完整输出" },
  });
  await render(
    controller(
      feed({
        items: [preview],
        readItems: async (request) => {
          reads.push(request);
          return { data: [full], missing: [] };
        },
      }),
    ),
  );
  // A folded group asks for nothing.
  expect(reads).toEqual([]);
  await click(byClass("hub-steps-line")[0]);
  await click(buttons("详情")[0]);
  expect(reads).toEqual([{ turnId: t, itemIds: ["cmd"] }]);
  expect(text(container)).toContain("完整输出");
});

test("loading, failure, unpublished and empty are distinct, never the legacy chat", async () => {
  let retried = 0;
  await render(controller(feed({ phase: "loading", items: [], turns: [] })));
  expect(text(container)).toContain("正在打开会话");
  await render(
    controller(
      feed({ phase: "failed", error: "网络中断", items: [], turns: [], retry: () => retried++ }),
    ),
  );
  expect(text(container)).toContain("会话读取失败：网络中断");
  await click(buttons("重试")[0]);
  expect(retried).toBe(1);
  await render(controller(feed({ phase: "unpublished", items: [], turns: [] })));
  expect(text(container)).toContain("尚无已发布的内容");
  await render(controller(feed({ phase: "empty", items: [], turns: [] })));
  expect(text(container)).not.toContain("内部输入");
  expect(byClass("msg")).toHaveLength(0);
});

test("an optimistic input shows once and disappears when its item is confirmed", async () => {
  const optimistic = [
    { clientMessageId: "user-input", text: "问题", status: "accepted" as const },
    { clientMessageId: "pending-2", text: "第二条", status: "sending" as const },
  ];
  await render(controller(feed({ optimistic })));
  const users = byClass("msg", "user").map(text);
  expect(users.filter((value) => value.includes("问题"))).toHaveLength(1);
  expect(users.filter((value) => value.includes("第二条"))).toHaveLength(1);
});

test("unsent and unconfirmed inputs have distinct labels", async () => {
  await render(
    controller(
      feed({
        optimistic: [
          { clientMessageId: "local", text: "草稿", status: "unsent" },
          { clientMessageId: "posted", text: "在途", status: "unknown" },
        ],
      }),
    ),
  );
  const pending = byClass("msg", "pending").map(text);
  expect(pending).toEqual(["草稿未发送", "在途未确认送达"]);
});

test("earlier turns load through the feed", async () => {
  let loads = 0;
  await render(
    controller(
      feed({
        hasOlder: true,
        loadOlder: async () => {
          loads++;
        },
      }),
      { loadEarlierHistory: async () => {}, historyHasEarlier: false },
    ),
  );
  await click(buttons("读取更早记录")[0]);
  expect(loads).toBe(1);
});

test("each turn names the model that answered it; an older turn shows nothing", async () => {
  const model = { id: "opus", name: "Opus 5.6", effort: "high" };
  const ask = item({
    ...base("asking", "approval", 9),
    type: "approval",
    requestId: "r",
    status: "waiting",
    toolName: "Bash",
    action: { text: "ls" },
  });
  const turns = [
    turn("old", 1),
    turn("done", 2, { model, durationMs: 18_000 }),
    turn("stopped", 3, { model: { id: "claude-external" }, status: "interrupted" }),
    turn("asking", 4, { model, status: "inProgress" }),
  ];
  const items = [...turns.map((t) => answer(t.turnId, t.ordinal, "回答")), ask];
  await act(async () => {
    root.render(<Harness controller={controller(feed({ turns, items }))} />);
  });
  expect(byClass("turn-line").map(text)).toEqual([
    "Opus 5.6 · high · 已完成 · 18s",
    "claude-external · 已停止",
    "Opus 5.6 · high · 等待处理",
  ]);
});

test("each group opens by itself, and one that was never read is read then", async () => {
  const t = "first-turn";
  const group = (itemId: string, ordinal: number, count: number) => ({
    itemId,
    ordinal,
    ordinalInFrame: 0,
    count,
    byType: { commandExecution: count },
    startedAt: 1_000,
    completedAt: 13_000,
  });
  const steps = { through: 9, groups: [group("c1", 2, 1), group("c2", 5, 600)] };
  const command = (itemId: string, ordinal: number) =>
    item({ ...base(t, itemId, ordinal), type: "commandExecution", command: { text: itemId } });
  const texts = [answer(t, 1, "正文甲"), answer(t, 4, "正文乙"), answer(t, 9, "正文丙")];
  const reads: string[] = [];
  const show = (items: SessionItem[], itemsView: string) =>
    render(
      controller(
        feed({
          items,
          turns: [turn(t, 0, { itemsView, ...(itemsView === "summary" && { steps }) })],
          expandTurn: async (turnId) => void reads.push(turnId),
        }),
      ),
    );
  await show([texts[0]!, command("c1", 2), ...texts.slice(1)], "summary");
  expect(text(container)).toMatch(/正文甲.*执行 1 条命令.*正文乙.*执行 600 条命令 · 12s.*正文丙/s);
  expect(reads).toEqual([]);
  const lines = () => byClass("hub-steps-line").map((line) => props(line)["aria-expanded"]);
  await click(byClass("hub-steps-line")[0]);
  // The first group's only step was here already, and the second is left alone.
  expect([lines(), reads]).toEqual([[true, false], []]);
  await click(byClass("hub-steps-line")[1]);
  expect([lines(), reads]).toEqual([[true, true], [t]]);
  await show([texts[0]!, command("c1", 2), texts[1]!, command("c2", 5), texts[2]!], "full");
  expect(lines()).toEqual([true, true]);
  expect(text(container)).toContain("c2");
});

test("a turn's pages sit behind one icon below its answer and open as a list", async () => {
  const t = "first-turn";
  const sources = [
    { url: "https://www.example.com/a", title: "甲" },
    { url: "https://docs.example.org:8443/b?v=1" },
  ];
  const show = (list?: typeof sources) =>
    render(
      controller(
        feed({ items: [answer(t, 1, "回答")], turns: [turn(t, 0, list ? { sources: list } : {})] }),
      ),
    );
  await show();
  expect(byClass("hub-sources-button")).toEqual([]);
  await show(sources.slice(0, 1));
  expect(text(byClass("hub-sources-button")[0])).toBe("E");
  await show(sources);
  const [button] = byClass("hub-sources-button");
  expect(text(button)).toBe("E+1");
  expect(props(button)["aria-label"]).toBe("来源，共 2 个网页");
  const dialog = byClass("hub-sources")[0];
  let opened = 0;
  dialog.showModal = () => opened++;
  await click(button);
  expect(opened).toBe(1);
  const links = nodes(dialog).filter((node) => node.tagName === "A");
  expect(links.map((link) => [props(link).href, props(link).rel, text(link)])).toEqual([
    [sources[0]!.url, "noopener noreferrer", "E甲example.com"],
    [sources[1]!.url, "noopener noreferrer", "Ddocs.example.orgdocs.example.org"],
  ]);
});

test("a browser handed over stays in sight, read-only, with how it ended", async () => {
  const handoff = (state: string, failed = false) =>
    item({
      ...base("first-turn", "browser", 2),
      type: "toolCall",
      toolCallId: "browser",
      toolName: "browser_act",
      uiVisibility: "milestones",
      browser: {
        operation: "request_takeover",
        milestone: true,
        ...(failed && { failed: true }),
        takeover: { id: "hand", reason: "login", state },
      },
    });
  for (const [state, failed, label] of [
    ["waiting", false, "需要登录 · 请在电脑上处理"],
    ["returned", false, "需要登录 · 已交还"],
    ["cancelled", false, "需要登录 · 已取消"],
    ["cancelled", true, "需要登录 · 已失效"],
  ] as const) {
    const items = [user("first-turn", 1, "问题"), handoff(state, failed)];
    await render(controller(feed({ items })));
    const card = nodes(container).find((node) => props(node)["data-browser-handoff"]);
    expect(text(card)).toBe(label);
    expect(nodes(card).some((node) => node.tagName === "BUTTON")).toBe(false);
  }
});
