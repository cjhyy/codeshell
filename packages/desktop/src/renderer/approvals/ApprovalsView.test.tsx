import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ApprovalRequestEnvelope } from "../../preload/types";
import type {
  ApprovalLogPage,
  ApprovalLogQuery,
  ApprovalLogRecord,
} from "../../shared/approval-log";
import type { SessionIndex } from "../../shared/workbench-session";
import type { TrackedProject } from "../projects";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { UI_LANGUAGE_STORAGE_KEY } from "../uiLanguage";
import { OPEN_NOTIFICATION_SESSION_EVENT } from "../app/notificationSessionNavigation";
import type { PendingQuestion } from "../app/questionCards";
import type {
  PendingBrowserTakeover,
  PendingPanelConfirmation,
} from "../../shared/pending-notices";

ensureMiniDom();
const { ApprovalsView } = await import("./ApprovalsView");

function nodes(node: any): any[] {
  return [node, ...Array.from(node.childNodes ?? []).flatMap(nodes)];
}

function props(node: any): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? node[key] : {};
}

function textOf(node: any): string {
  // React updates a text node in place through nodeValue.
  if (node.nodeType === 3) return node.nodeValue ?? node.data ?? "";
  const children = Array.from(node.childNodes ?? []);
  return children.length ? children.map(textOf).join("") : (node.textContent ?? "");
}

function envelope(id: string, command = `command-${id}`): ApprovalRequestEnvelope {
  return {
    sessionId: "session-1",
    requestId: id,
    request: { toolName: "Bash", args: { command }, riskLevel: "medium" },
  } as ApprovalRequestEnvelope;
}

function record(id: string, patch: Partial<ApprovalLogRecord> = {}): ApprovalLogRecord {
  return {
    id,
    at: 1_800_000_000_000,
    result: "approved",
    via: { kind: "desktop" },
    sessionId: "engine-1",
    requestId: `request-${id}`,
    toolName: "Bash",
    summary: `summary-${id}`,
    ...patch,
  } as ApprovalLogRecord;
}

const project: TrackedProject = {
  id: "project-1",
  name: "repo",
  displayName: "Release work",
  path: "/work/repo",
  roots: [{ id: "root-1", path: "/work/repo", name: "repo", addedAt: 1 }],
  primaryRootId: "root-1",
  addedAt: 1,
};
const indices: Record<string, SessionIndex> = {
  "project-1": {
    activeSessionId: null,
    sessions: [
      {
        id: "ui-1",
        engineSessionId: "engine-1",
        title: "Fix the build",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "ui-archived",
        engineSessionId: "engine-archived",
        title: "Old work",
        createdAt: 1,
        updatedAt: 1,
        archived: true,
      },
    ],
  },
};

let root: Root;
let container: HTMLElement;
let storageBefore: PropertyDescriptor | undefined;
let bridgeBefore: PropertyDescriptor | undefined;
let language: "zh" | "en";
let decisions: unknown[][];
let stored: ApprovalLogRecord[];
let calls: ApprovalLogQuery[];
let unreadable: number;
let failure: Error | undefined;

beforeEach(() => {
  ensureMiniDom();
  language = "zh";
  decisions = [];
  stored = [];
  calls = [];
  unreadable = 0;
  failure = undefined;
  storageBefore = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  bridgeBefore = Object.getOwnPropertyDescriptor(window, "codeshell");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => (key === UI_LANGUAGE_STORAGE_KEY ? language : null),
      setItem: () => {},
      removeItem: () => {},
    },
  });
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: {
      approvalLog: {
        list: async (query: ApprovalLogQuery = {}): Promise<ApprovalLogPage> => {
          calls.push(query);
          if (failure) throw failure;
          const matching = stored
            .filter((row) => !query.via || row.via.kind === query.via)
            .filter((row) => !query.result || row.result === query.result)
            .filter((row) => !query.before || row.at < query.before.at);
          const page = matching.slice(0, query.limit ?? 100);
          const last = page.at(-1);
          return {
            records: page,
            ...(last && matching.length > page.length
              ? { next: { at: last.at, id: last.id } }
              : {}),
            unreadable,
          };
        },
      },
    },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    await flushMicrotasks();
  });
  document.body.removeChild(container);
  if (storageBefore) Object.defineProperty(globalThis, "localStorage", storageBefore);
  else Reflect.deleteProperty(globalThis, "localStorage");
  if (bridgeBefore) Object.defineProperty(window, "codeshell", bridgeBefore);
  else Reflect.deleteProperty(window, "codeshell");
});

async function wait(ms = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    await flushMicrotasks();
  });
}

async function render(
  queue: ApprovalRequestEnvelope[] = [],
  onDecide: (...args: unknown[]) => void | Promise<void> = (...args) => {
    decisions.push(args);
  },
  importLegacyHistory: () => Promise<unknown> = async () => {},
  questions?: PendingQuestion[],
  takeovers?: PendingBrowserTakeover[],
  panels?: { rows: PendingPanelConfirmation[]; reveal?: (id: string) => void },
) {
  await act(async () => {
    root.render(
      <ApprovalsView
        queue={queue}
        sessionIndices={indices}
        projects={[project]}
        onDecide={onDecide as never}
        importLegacyHistory={importLegacyHistory}
        questions={questions}
        takeovers={takeovers}
        panelConfirmations={panels?.rows}
        onRevealPanelConfirmation={panels?.reveal}
      />,
    );
    await flushMicrotasks();
  });
  await wait();
}

async function click(node: any) {
  await act(async () => {
    props(node).onClick();
    await flushMicrotasks();
  });
  await wait();
}

function section(index: number) {
  return nodes(container).filter((node) => node.tagName === "SECTION")[index];
}
function pendingItems() {
  return nodes(section(0)).filter(
    (node) => node.tagName === "LI" && props(node)["data-pending-request"],
  );
}
function historyItems() {
  return nodes(section(1)).filter(
    (node) => node.tagName === "LI" && props(node)["data-approval-record"],
  );
}
function button(scope: any, label: string) {
  return nodes(scope).find((node) => node.tagName === "BUTTON" && textOf(node) === label);
}
async function choose(label: string, value: string) {
  const select = nodes(container).find(
    (node) => node.tagName === "SELECT" && props(node)["aria-label"] === label,
  );
  await act(async () => {
    props(select).onChange({ target: { value } });
    await flushMicrotasks();
  });
  await wait();
}

describe("ApprovalsView", () => {
  test("labels pending and history separately and shows both empty states without decisions", async () => {
    await render();
    expect(textOf(nodes(container).find((node) => node.tagName === "H1"))).toBe("审批记录");
    expect(textOf(section(0))).toContain("没有等你处理的请求");
    expect(textOf(section(1))).toContain("暂无记录");
    for (const region of [section(0), section(1)]) {
      const heading = nodes(region).find((node) => node.tagName === "H2");
      expect(props(region)["aria-labelledby"]).toBe(props(heading).id);
    }
    expect(calls).toEqual([{ limit: 50 }]);
    expect(decisions).toEqual([]);
  });

  test("opening the page first brings the window's former history into the log, once", async () => {
    const order: string[] = [];
    const bridge = window.codeshell.approvalLog;
    const list = bridge.list;
    bridge.list = (query) => {
      order.push("list");
      return list(query);
    };
    let imports = 0;
    const importLegacyHistory = async () => {
      imports++;
      order.push("import");
      stored = [record("old", { legacy: true, result: "denied" })];
    };
    await render([], undefined, importLegacyHistory);
    expect(order).toEqual(["import", "list"]);
    expect(textOf(historyItems()[0])).toContain("旧记录");
    await choose("筛选审批结果", "denied");
    await render([], undefined, importLegacyHistory);
    expect(imports).toBe(1);
  });

  test.each(["zh", "en"] as const)(
    "says in %s which decisions are recorded and for how long",
    async (locale) => {
      language = locale;
      await render();
      const text = textOf(section(1));
      if (locale === "zh") {
        expect(text).toContain("只记录人手做出的决定");
        expect(text).toContain("保留 90 天");
        expect(text).toContain("自动放行和超时不记");
        expect(text).toContain("云端项目、CLI 房间、面板任务");
        expect(text).toContain("插件安装、钩子、MCP 授权、项目信任、待批的记忆");
      } else {
        expect(text).toContain("Only decisions a person made are recorded");
        expect(text).toContain("90 days");
        expect(text).toContain("cloud projects, CLI rooms and panel tasks");
      }
    },
  );

  test("each record shows its result, where it was decided, the tool and what was asked", async () => {
    stored = [
      record("a", {
        via: { kind: "phone", device: "Kitchen iPad" },
        scope: "session",
        pathScope: "file",
        toolName: "Write",
        summary: "/work/repo/notes.md",
      }),
      record("b", {
        at: 1_799_999_999_000,
        result: "denied",
        reason: "Wrong target",
        via: { kind: "im", channel: "wechat" },
      }),
      record("c", {
        at: 1_799_999_998_000,
        result: "answered",
        answer: "Ship it",
        toolName: "__ask_user__",
        summary: "Ready to release?",
        runtime: "claude",
        sessionId: "external-0123456789",
        cwd: "/work/other-app",
      }),
      record("d", {
        at: 1_799_999_997_000,
        result: "skipped",
        toolName: "",
        summary: "",
        sessionId: "0123456789abcdef",
        legacy: true,
      }),
    ];
    await render();
    const [approved, denied, answered, skipped] = historyItems().map(textOf);
    expect(approved).toContain("已批准");
    expect(approved).toContain("远程设备「Kitchen iPad」");
    expect(approved).toContain("Write");
    expect(approved).toContain("/work/repo/notes.md");
    expect(approved).toContain("本会话 · 文件");
    expect(approved).toContain("Fix the build");
    expect(approved).toContain("Release work");
    expect(denied).toContain("已拒绝");
    expect(denied).toContain("IM「个人微信」");
    expect(denied).toContain("Wrong target");
    expect(answered).toContain("已回答");
    expect(answered).toContain("Claude Code");
    expect(answered).toContain("模型提问");
    expect(answered).toContain("Ready to release?");
    expect(answered).toContain("Ship it");
    expect(answered).toContain("other-app");
    expect(answered).not.toContain("__ask_user__");
    expect(skipped).toContain("已跳过");
    expect(skipped).toContain("本机");
    expect(skipped).toContain("旧记录");
    expect(skipped).toContain("详情未知");
    expect(skipped).toContain("会话已删除或不在本机");
    expect(skipped).toContain("01234567");
    expect(skipped).not.toContain("Fix the build");
    const time = nodes(historyItems()[0]).find((node) => node.tagName === "TIME");
    expect(props(time).dateTime).toBe(new Date(1_800_000_000_000).toISOString());
  });

  test("a reason or an answer that scrolls can be reached from the keyboard", async () => {
    stored = [
      record("a", { result: "denied", reason: "Wrong target" }),
      record("b", { at: 1_799_999_999_000, result: "answered", answer: "Ship it" }),
    ];
    await render();
    const [denied, answered] = historyItems().map((row) =>
      nodes(row).find((node) => node.tagName === "P" && props(node).tabIndex === 0),
    );
    expect(textOf(denied)).toBe("Wrong target");
    expect(props(denied)["aria-label"]).toBe("决定理由");
    expect(textOf(answered)).toBe("Ship it");
    expect(props(answered)["aria-label"]).toBe("回答内容");
  });

  test("a record's session opens through the window's session navigation", async () => {
    stored = [record("a")];
    const opened: unknown[] = [];
    const listener = (event: Event) => opened.push((event as CustomEvent).detail);
    window.addEventListener(OPEN_NOTIFICATION_SESSION_EVENT, listener);
    try {
      await render();
      await click(button(historyItems()[0], "打开会话"));
    } finally {
      window.removeEventListener(OPEN_NOTIFICATION_SESSION_EVENT, listener);
    }
    expect(opened).toEqual([{ sessionId: "engine-1" }]);
  });

  test("a long summary opens on request and is shown exactly as kept", async () => {
    const summary = "segment/".repeat(60) + "SUMMARY-TAIL";
    stored = [record("long", { summary })];
    await render();
    const item = historyItems()[0];
    const toggle = button(item, "展开");
    expect(props(toggle)["aria-expanded"]).toBe(false);
    expect(textOf(item)).toContain(summary);
    await click(toggle);
    expect(props(button(historyItems()[0], "收起"))["aria-expanded"]).toBe(true);
  });

  test("records this version cannot read are counted", async () => {
    unreadable = 4;
    await render();
    expect(textOf(section(1))).toContain("有 4 条记录这个版本读不出来，已跳过");
  });

  test("pages through the Host and filters by source and result there", async () => {
    stored = Array.from({ length: 53 }, (_, index) =>
      record(`r${index}`, {
        at: 1_800_000_000_000 - index,
        result: index % 2 ? "denied" : "approved",
        via: index % 3 ? { kind: "desktop" } : { kind: "phone" },
      }),
    );
    await render();
    expect(historyItems()).toHaveLength(50);
    await click(button(section(1), "加载更多"));
    expect(historyItems()).toHaveLength(53);
    expect(calls[1]).toEqual({
      limit: 50,
      before: { at: stored[49].at, id: stored[49].id },
    });
    expect(button(section(1), "加载更多")).toBeUndefined();
    await choose("筛选审批结果", "denied");
    expect(calls.at(-1)).toEqual({ limit: 50, result: "denied" });
    expect(historyItems().every((item) => textOf(item).includes("已拒绝"))).toBe(true);
    await choose("筛选来源", "phone");
    expect(calls.at(-1)).toEqual({ limit: 50, result: "denied", via: "phone" });
    expect(historyItems().every((item) => textOf(item).includes("远程设备"))).toBe(true);
    await choose("筛选来源", "all");
    await choose("筛选审批结果", "all");
    expect(calls.at(-1)).toEqual({ limit: 50 });
  });

  test("search narrows the pending queue and the loaded history on this page only", async () => {
    const pending = envelope("pending");
    pending.request.args = { command: "git status", target: "needle-hidden" };
    stored = [
      record("one", { summary: "NEEDLE" }),
      record("two", { result: "denied", reason: "Needle reason" }),
      record("three", { summary: "unrelated" }),
    ];
    await render([pending]);
    const before = calls.length;
    const search = nodes(container).find((node) => node.tagName === "INPUT");
    await act(async () => {
      props(search).onChange({ target: { value: " needle " } });
    });
    await wait();
    expect(nodes(section(0)).filter((node) => node.tagName === "LI")).toHaveLength(1);
    expect(historyItems()).toHaveLength(2);
    expect(textOf(section(1))).toContain("匹配 2 / 3 条");
    await act(async () => {
      props(search).onChange({ target: { value: "fix the build" } });
    });
    await wait();
    expect(historyItems()).toHaveLength(3);
    await act(async () => {
      props(search).onChange({ target: { value: "missing" } });
    });
    await wait();
    expect(textOf(section(0))).toContain("没有匹配的审批记录");
    expect(textOf(section(1))).toContain("没有匹配的审批记录");
    expect(calls.length).toBe(before);
  });

  test("a failed read shows a retry, and retrying reads again", async () => {
    failure = Object.assign(new Error("Desktop Host reconnecting (-32011)"), { code: -32011 });
    await render();
    const alert = nodes(section(1)).find((node) => props(node).role === "alert");
    expect(textOf(alert)).toContain("读取审批记录失败");
    expect(textOf(alert)).toContain("Desktop Host reconnecting");
    failure = undefined;
    stored = [record("a")];
    await click(button(section(1), "重试"));
    expect(historyItems()).toHaveLength(1);
    expect(nodes(section(1)).some((node) => props(node).role === "alert")).toBe(false);
  });

  test("a decision made here reads the log at once and again a moment later", async () => {
    const env = envelope("first");
    await render([env]);
    expect(calls).toHaveLength(1);
    await click(button(section(0), "仅本次批准"));
    expect(decisions).toHaveLength(1);
    expect(calls).toHaveLength(2);
    await wait(1_100);
    expect(calls).toHaveLength(3);
  });

  test("a request leaving the queue, decided anywhere, reads the log again", async () => {
    const first = envelope("first");
    const second = envelope("second");
    await render([first, second]);
    expect(calls).toHaveLength(1);
    await render([first, second, envelope("third")]);
    expect(calls).toHaveLength(1);
    await render([second]);
    expect(calls).toHaveLength(2);
  });

  test("a request that leaves as another arrives still reads the log again", async () => {
    await render([envelope("first"), envelope("second")]);
    expect(calls).toHaveLength(1);
    await render([envelope("second"), envelope("third")]);
    expect(calls).toHaveLength(2);
  });

  test("an archived session is named, and not opened from here", async () => {
    stored = [record("a", { sessionId: "engine-archived" })];
    await render();
    const row = historyItems()[0];
    expect(textOf(row)).toContain("Old work");
    expect(textOf(row)).toContain("已归档");
    expect(button(row, "打开会话")).toBeUndefined();
  });

  test("a failed decision does not read the log again", async () => {
    const env = envelope("first");
    await render([env], async () => {
      throw new Error("offline");
    });
    await click(button(section(0), "仅本次批准"));
    expect(calls).toHaveLength(1);
  });

  test("uses request session identity to keep another session's reused request ID actionable", async () => {
    const first = envelope("reused");
    const second = { ...envelope("reused"), sessionId: "session-2" };
    await render([first]);
    await click(button(section(0), "仅本次批准"));
    await render([second]);
    await click(button(section(0), "仅本次批准"));
    expect(decisions.map((decision) => (decision[0] as ApprovalRequestEnvelope).sessionId)).toEqual(
      ["session-1", "session-2"],
    );
  });

  test("keeps queue order and forwards existing session / file approval scopes with their envelope", async () => {
    const first = envelope("first");
    const second = {
      ...envelope("second"),
      request: {
        toolName: "Write",
        args: { file_path: "/repo/src/index.ts" },
        riskLevel: "medium",
      },
    } as ApprovalRequestEnvelope;
    const queue = [first, second];
    await render(queue);
    const items = nodes(section(0)).filter((node) => node.tagName === "LI");
    expect(items).toHaveLength(2);
    expect(textOf(items[0])).toContain("command-first");
    expect(textOf(items[1])).toContain("/repo/src/index.ts");
    expect(decisions).toEqual([]);
    await click(button(items[0], "本会话一直允许"));
    await click(button(items[1], "本会话允许写 index.ts"));
    expect(decisions).toEqual([
      [first, "approve", undefined, "session", undefined],
      [second, "approve", undefined, "session", "file"],
    ]);
    expect(queue).toEqual([first, second]);
  });

  test("approval once and denial still use their original unremembered decisions", async () => {
    const first = envelope("first");
    const second = envelope("second");
    await render([first, second]);
    const items = nodes(section(0)).filter((node) => node.tagName === "LI");
    await click(button(items[0], "仅本次批准"));
    await click(button(items[1], "拒绝"));
    expect(decisions).toEqual([
      [first, "approve", undefined, "once", undefined],
      [second, "deny", undefined, undefined, undefined],
    ]);
  });

  test.each(["zh", "en"] as const)(
    "in %s each pending request says what kind it is and which session and project it belongs to",
    async (locale) => {
      language = locale;
      const listed = { ...envelope("listed"), sessionId: "engine-1" };
      const unlisted = {
        ...envelope("unlisted"),
        source: "external-runtime",
        sessionId: "external-session-abcdef",
        request: {
          toolName: "Computer use: click",
          args: { pid: 412 },
          description: "click",
          riskLevel: "high",
          computerUse: { runtime: "codex", action: "click", pid: 412 },
        },
      } as unknown as ApprovalRequestEnvelope;
      await render([listed, unlisted]);
      const items = pendingItems();
      expect(items).toHaveLength(2);
      const [first, second] = items.map(textOf);
      if (locale === "zh") {
        expect(first).toContain("工具审批");
        expect(first).toContain("Fix the build");
        expect(first).toContain("Release work");
        expect(second).toContain("电脑操控");
        expect(second).toContain("会话未在本窗口列出");
      } else {
        expect(first).toContain("Tool approval");
        expect(first).toContain("Fix the build");
        expect(second).toContain("Computer control");
        expect(second).toContain("Session not listed in this window");
      }
      expect(second).toContain("external");
      expect(decisions).toEqual([]);
    },
  );

  test("a pending request's session opens through the window's session navigation", async () => {
    const opened: unknown[] = [];
    const listener = (event: Event) => opened.push((event as CustomEvent).detail);
    window.addEventListener(OPEN_NOTIFICATION_SESSION_EVENT, listener);
    try {
      await render([{ ...envelope("a"), sessionId: "engine-1" }]);
      await click(button(pendingItems()[0], "打开会话"));
    } finally {
      window.removeEventListener(OPEN_NOTIFICATION_SESSION_EVENT, listener);
    }
    expect(opened).toEqual([{ sessionId: "engine-1" }]);
    expect(decisions).toEqual([]);
  });

  test.each(["zh", "en"] as const)(
    "in %s an expired request offers no decision and is never submitted",
    async (locale) => {
      language = locale;
      const expired = { ...envelope("old"), expiresAt: Date.now() - 1 };
      const live = { ...envelope("live"), expiresAt: Date.now() + 60_000 };
      await render([expired, live]);
      const [first, second] = pendingItems();
      expect(textOf(first)).toContain(locale === "zh" ? "已过期" : "Expired");
      expect(button(first, locale === "zh" ? "仅本次批准" : "Approve once")).toBeUndefined();
      expect(button(first, locale === "zh" ? "拒绝" : "Deny")).toBeUndefined();
      await click(button(second, locale === "zh" ? "仅本次批准" : "Approve once"));
      expect(decisions).toEqual([[live, "approve", undefined, "once", undefined]]);
    },
  );

  test("a request that expires while shown loses its decisions", async () => {
    const soon = { ...envelope("soon"), expiresAt: Date.now() + 40 };
    await render([soon]);
    expect(button(pendingItems()[0], "仅本次批准")).toBeDefined();
    await wait(80);
    expect(button(pendingItems()[0], "仅本次批准")).toBeUndefined();
    expect(textOf(pendingItems()[0])).toContain("已过期");
    expect(decisions).toEqual([]);
  });

  test("an expired request stays readable but is not counted, and the count follows a deadline", async () => {
    const expired = { ...envelope("old"), expiresAt: Date.now() - 1 };
    const soon = { ...envelope("soon"), expiresAt: Date.now() + 40 };
    const live = envelope("live");
    await render([expired, soon, live]);
    const heading = () => nodes(section(0)).find((node) => node.tagName === "H2");
    expect(pendingItems()).toHaveLength(3);
    expect(textOf(heading())).toContain("2");
    await wait(80);
    expect(pendingItems()).toHaveLength(3);
    expect(textOf(pendingItems()[0])).toContain("已过期");
    expect(textOf(heading())).toContain("1");
    expect(textOf(heading())).not.toContain("2");
    expect(decisions).toEqual([]);
  });

  test("the same request delivered twice is shown once; the same id in another session stays separate", async () => {
    const first = envelope("same");
    const again = { ...envelope("same") };
    const other = { ...envelope("same"), sessionId: "session-2" };
    await render([first, again, other]);
    expect(pendingItems()).toHaveLength(2);
    expect(textOf(section(0))).toContain("2");
    await click(button(pendingItems()[1], "拒绝"));
    expect(decisions).toEqual([[other, "deny", undefined, undefined, undefined]]);
  });

  test("a question that reaches the queue is never offered as an approval", async () => {
    const question = {
      sessionId: "engine-1",
      requestId: "question",
      request: { toolName: "__ask_user__", args: { question: "Which branch?" }, riskLevel: "low" },
    } as unknown as ApprovalRequestEnvelope;
    await render([question, envelope("tool")]);
    const items = pendingItems();
    expect(items).toHaveLength(1);
    expect(textOf(items[0])).toContain("command-tool");
    expect(textOf(section(0))).not.toContain("Which branch?");
    expect(decisions).toEqual([]);
  });

  describe("questions waiting for an answer", () => {
    function question(
      requestId: string,
      sessionId: string | undefined,
      patch: Partial<PendingQuestion> = {},
    ): PendingQuestion {
      return {
        key: JSON.stringify([sessionId ?? null, requestId]),
        requestId,
        sessionId,
        bucket: `project-1::${sessionId ?? "unknown"}`,
        question: `Which branch for ${requestId}?`,
        ...patch,
      };
    }
    function questionItems() {
      return pendingItems().filter((node) => props(node)["data-pending-request"] === "question");
    }
    const show = (queue: ApprovalRequestEnvelope[], questions: PendingQuestion[]) =>
      render(queue, undefined, undefined, questions);

    test.each(["zh", "en"] as const)(
      "in %s a question names its kind, session, summary and expiry, and only points to its card",
      async (locale) => {
        language = locale;
        await show(
          [envelope("tool")],
          [question("q", "engine-1", { header: "Release", expiresAt: Date.now() + 90_000 })],
        );
        expect(pendingItems()).toHaveLength(2);
        const [item] = questionItems();
        const text = textOf(item);
        expect(text).toContain(locale === "zh" ? "等你回答" : "Question");
        expect(text).toContain("Fix the build");
        expect(text).toContain("Release");
        expect(text).toContain("Which branch for q?");
        expect(text).toContain(locale === "zh" ? "后过期" : "Expires in");
        expect(text).toContain(locale === "zh" ? "原提问卡上回答" : "on its card");
        expect(textOf(section(0))).toContain(locale === "zh" ? "等你处理" : "Waiting for you");
        const heading = nodes(section(0)).find((node) => node.tagName === "H2");
        expect(textOf(heading)).toContain("2");
        for (const label of locale === "zh"
          ? ["仅本次批准", "拒绝", "始终批准"]
          : ["Approve once", "Deny", "Always approve"])
          expect(button(item, label)).toBeUndefined();
        expect(decisions).toEqual([]);
      },
    );

    test("a question's session opens through the window's session navigation", async () => {
      const opened: unknown[] = [];
      const listener = (event: Event) => opened.push((event as CustomEvent).detail);
      window.addEventListener(OPEN_NOTIFICATION_SESSION_EVENT, listener);
      try {
        await show([], [question("q", "engine-1")]);
        await click(button(questionItems()[0], "打开会话"));
      } finally {
        window.removeEventListener(OPEN_NOTIFICATION_SESSION_EVENT, listener);
      }
      expect(opened).toEqual([{ sessionId: "engine-1" }]);
      expect(decisions).toEqual([]);
    });

    test("only questions alone are still not the empty state, and none is a decision", async () => {
      await show([], [question("q", "engine-1")]);
      expect(textOf(section(0))).not.toContain("没有等你处理的请求");
      expect(questionItems()).toHaveLength(1);
      expect(
        nodes(section(0)).some((node) => node.tagName === "BUTTON" && textOf(node) === "拒绝"),
      ).toBe(false);
    });

    test("the same id in two sessions is two questions, each under its own session", async () => {
      await show([], [question("same", "engine-1"), question("same", "engine-archived")]);
      const items = questionItems();
      expect(items).toHaveLength(2);
      expect(textOf(items[0])).toContain("Fix the build");
      expect(textOf(items[1])).toContain("Old work");
    });

    test("a question that expires while shown leaves the page, and the count with it", async () => {
      await show(
        [envelope("tool")],
        [question("soon", "engine-1", { expiresAt: Date.now() + 40 })],
      );
      expect(questionItems()).toHaveLength(1);
      await wait(80);
      expect(questionItems()).toHaveLength(0);
      const heading = nodes(section(0)).find((node) => node.tagName === "H2");
      expect(textOf(heading)).toContain("1");
      expect(textOf(heading)).not.toContain("2");
    });

    test("search narrows questions by what is asked and by session", async () => {
      await show([envelope("tool")], [question("a", "engine-1"), question("b", "engine-archived")]);
      const search = nodes(container).find((node) => node.tagName === "INPUT");
      await act(async () => {
        props(search).onChange({ target: { value: "Old work" } });
        await flushMicrotasks();
      });
      await wait();
      expect(questionItems().map((node) => textOf(node))).toEqual([
        expect.stringContaining("Which branch for b?"),
      ]);
      expect(pendingItems()).toHaveLength(1);
    });
  });

  describe("browser handoffs waiting for the person", () => {
    const handoff = (
      sessionId: string,
      reason: PendingBrowserTakeover["reason"] = "login",
    ): PendingBrowserTakeover => ({
      sessionId,
      id: "11111111-1111-4111-8111-111111111111",
      reason,
    });
    const handoffItems = () =>
      pendingItems().filter((node) => props(node)["data-pending-request"] === "browser-takeover");

    test.each(["zh", "en"] as const)(
      "in %s a handoff names its kind, session and reason, points to its card, and decides nothing",
      async (locale) => {
        language = locale;
        await render([envelope("tool")], undefined, undefined, [], [handoff("engine-1")]);
        const [item] = handoffItems();
        const text = textOf(item);
        expect(text).toContain(locale === "zh" ? "浏览器接管" : "Browser handoff");
        expect(text).toContain("Fix the build");
        expect(text).toContain(locale === "zh" ? "需要你在浏览器里登录" : "Sign-in needed");
        expect(text).toContain(
          locale === "zh" ? "在这里查看不会交还或取消" : "Viewing it here does neither",
        );
        const heading = nodes(section(0)).find((node) => node.tagName === "H2");
        expect(textOf(heading)).toContain("2");
        const labels = nodes(item)
          .filter((node) => node.tagName === "BUTTON")
          .map((node) => textOf(node));
        expect(labels).toEqual([locale === "zh" ? "打开会话" : "Open session"]);
        expect(decisions).toEqual([]);
      },
    );

    test("opening its session goes back to the card; it does not return or cancel", async () => {
      const opened: unknown[] = [];
      const listener = (event: Event) => opened.push((event as CustomEvent).detail);
      window.addEventListener(OPEN_NOTIFICATION_SESSION_EVENT, listener);
      const calls: unknown[] = [];
      (window as any).codeshell.browserTakeover = (...args: unknown[]) => calls.push(args);
      try {
        await render([], undefined, undefined, [], [handoff("engine-1", "verification")]);
        await click(button(handoffItems()[0], "打开会话"));
      } finally {
        window.removeEventListener(OPEN_NOTIFICATION_SESSION_EVENT, listener);
      }
      expect(opened).toEqual([{ sessionId: "engine-1" }]);
      expect(calls).toEqual([]);
      expect(decisions).toEqual([]);
    });

    test("the same handoff id in two sessions is two rows; only handoffs is not the empty state", async () => {
      await render([], undefined, undefined, [], [handoff("engine-1"), handoff("engine-archived")]);
      expect(handoffItems()).toHaveLength(2);
      expect(textOf(section(0))).not.toContain("没有等你处理的请求");
      await render([], undefined, undefined, [], []);
      expect(handoffItems()).toHaveLength(0);
      expect(textOf(section(0))).toContain("没有等你处理的请求");
    });

    test("search finds a handoff by its reason and its session", async () => {
      await render(
        [envelope("tool")],
        undefined,
        undefined,
        [],
        [handoff("engine-1", "verification"), handoff("engine-archived", "login")],
      );
      const search = nodes(container).find((node) => node.tagName === "INPUT");
      await act(async () => {
        props(search).onChange({ target: { value: "验证" } });
        await flushMicrotasks();
      });
      await wait();
      expect(handoffItems().map((node) => textOf(node))).toEqual([
        expect.stringContaining("Fix the build"),
      ]);
    });
  });

  describe("Panel confirmations waiting in this window", () => {
    const confirmation = (
      patch: Partial<PendingPanelConfirmation> = {},
    ): PendingPanelConfirmation => ({
      id: "33333333-3333-4333-8333-333333333333",
      kind: "saved-login",
      appTitle: "Mimi Download",
      sessionId: "engine-1",
      presented: false,
      ...patch,
    });
    const panelItems = () =>
      pendingItems().filter((node) => props(node)["data-pending-request"] === "panel-confirmation");

    test.each(["zh", "en"] as const)(
      "in %s a waiting confirmation names the Panel and its request and only opens its own dialog",
      async (locale) => {
        language = locale;
        const revealed: string[] = [];
        await render([envelope("tool")], undefined, undefined, [], [], {
          rows: [confirmation()],
          reveal: (id) => revealed.push(id),
        });
        const [item] = panelItems();
        const text = textOf(item);
        expect(text).toContain(locale === "zh" ? "面板授权" : "Panel authorization");
        expect(text).toContain(
          locale === "zh"
            ? "面板「Mimi Download」请求使用已保存的登录"
            : "“Mimi Download” asks to use a saved login",
        );
        expect(text).toContain(locale === "zh" ? "这里不能批准" : "can't be approved here");
        expect(text).toContain("Fix the build");
        const heading = nodes(section(0)).find((node) => node.tagName === "H2");
        expect(textOf(heading)).toContain("2");
        const labels = nodes(item)
          .filter((node) => node.tagName === "BUTTON")
          .map((node) => textOf(node));
        const open = locale === "zh" ? "打开确认框" : "Open the confirmation";
        expect(labels).toEqual([locale === "zh" ? "打开会话" : "Open session", open]);
        await click(button(item, open));
        expect(revealed).toEqual(["33333333-3333-4333-8333-333333333333"]);
        expect(decisions).toEqual([]);
      },
    );

    test.each([
      ["open-link", "请求在系统浏览器中打开链接"],
      ["open-file", "请求用默认应用打开项目里的文件"],
    ] as const)(
      "an open %s dialog is said to be open, with nothing to press here",
      async (kind, request) => {
        await render([], undefined, undefined, [], [], {
          rows: [confirmation({ presented: true, kind, sessionId: undefined })],
          reveal: () => {},
        });
        const [item] = panelItems();
        expect(textOf(item)).toContain("确认框已在此窗口打开");
        expect(textOf(item)).toContain(request);
        expect(nodes(item).filter((node) => node.tagName === "BUTTON")).toEqual([]);
      },
    );

    test("a settled confirmation leaves the page and the count", async () => {
      await render([], undefined, undefined, [], [], { rows: [confirmation()] });
      expect(panelItems()).toHaveLength(1);
      await render([], undefined, undefined, [], [], { rows: [] });
      expect(panelItems()).toHaveLength(0);
      expect(textOf(section(0))).toContain("没有等你处理的请求");
    });
  });

  test("decision buttons are reached from the keyboard in queue order", async () => {
    await render([envelope("a"), envelope("b")]);
    const buttons = nodes(section(0)).filter(
      (node) => node.tagName === "BUTTON" && textOf(node) === "仅本次批准",
    );
    expect(buttons).toHaveLength(2);
    for (const node of buttons) expect(props(node).disabled).toBeFalsy();
    expect(pendingItems().map((item) => textOf(item).includes("command-a"))).toEqual([true, false]);
  });
});
