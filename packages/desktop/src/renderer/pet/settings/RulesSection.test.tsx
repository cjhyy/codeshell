import { afterEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import type { Root } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks } from "../../test-utils/renderHook";
import type {
  PetNoticeRuleSummary,
  PetNoticeRuleUpdate,
  PetNoticeRuleUpdateResult,
  PetNoticesState,
} from "@cjhyy/code-shell-pet/browser";
import type { ConfirmDialogOptions } from "../../ui/dialogState";

ensureMiniDom();
const { createRoot } = await import("react-dom/client");
const { RulesSection } = await import("./RulesSection");
const { ruleTime } = await import("./noticeRuleText");

function reactPropsOf(node: unknown): Record<string, any> {
  const current = node as Record<string, any>;
  const key = Object.keys(current).find((name) => name.startsWith("__reactProps$"));
  return key ? current[key] : {};
}

function find(node: any, attribute: string, value?: string): any[] {
  const own = node.getAttribute?.(attribute);
  return [
    ...(own !== null && own !== undefined && (value === undefined || own === value) ? [node] : []),
    ...(node.childNodes ?? []).flatMap((child: any) => find(child, attribute, value)),
  ];
}

/** React writes a lone string child as `textContent`, without a text node. */
function text(node: any): string {
  if (node.nodeType === 3) return node.nodeValue ?? "";
  const children = node.childNodes ?? [];
  return children.length > 0 ? children.map(text).join("") : (node.textContent ?? "");
}

const NEXT = Date.UTC(2026, 10, 12, 1, 0);
const LAST = Date.UTC(2026, 10, 11, 1, 0);

const SYSTEM: PetNoticeRuleSummary[] = [
  {
    id: "all-sessions",
    version: 0,
    kind: "all-sessions",
    state: "paused",
    source: "system",
    events: ["done", "failed", "blocked"],
    target: { kind: "auto", label: "微信", ready: "ready" },
    actions: ["resume"],
    updatedAt: 0,
  },
  {
    id: "system-brief-morning",
    version: 3,
    kind: "system-brief",
    state: "active",
    source: "system",
    brief: "morning",
    dailyAt: "09:00",
    schedule: { cron: "0 9 * * *", timezone: "Asia/Shanghai", nextAt: NEXT },
    lastFiredAt: LAST,
    lastOutcome: "notified",
    target: { kind: "auto", label: "微信", ready: "ready" },
    actions: ["pause"],
    updatedAt: 5,
  },
  {
    id: "system-heartbeat",
    version: 0,
    kind: "system-heartbeat",
    state: "paused",
    source: "system",
    activeHours: { start: "09:00", end: "22:00" },
    target: { kind: "auto" },
    actions: ["resume"],
    updatedAt: 0,
  },
];

const FOCUS: PetNoticeRuleSummary = {
  id: "system-focus-organize",
  version: 2,
  kind: "system-focus",
  state: "active",
  source: "system",
  dailyAt: "22:30",
  schedule: { cron: "30 22 * * *", timezone: "Asia/Shanghai", nextAt: NEXT },
  lastFiredAt: LAST,
  lastOutcome: "failed",
  target: { kind: "focus" },
  actions: ["pause"],
  updatedAt: 6,
};

const SESSION: PetNoticeRuleSummary = {
  id: "rule-session",
  version: 2,
  kind: "session",
  state: "active",
  source: "watch",
  sessionId: "s-work",
  sessionTitle: "修登录",
  events: ["done", "blocked"],
  scope: "goal",
  target: { kind: "chat", label: "飞书", direct: false },
  actions: ["pause", "cancel"],
  updatedAt: 9,
};

const FOLLOW_UP: PetNoticeRuleSummary = {
  id: "rule-follow-up",
  version: 1,
  kind: "schedule",
  state: "paused",
  source: "follow-up",
  title: "看看 PR 有没有人回",
  followUp: "continue",
  sessionId: "s-pr",
  schedule: { cron: "0 9 * * 1-5", label: "工作日 09:00", timezone: "Asia/Shanghai" },
  target: { kind: "channel", label: "Telegram", ready: "unknown" },
  actions: ["resume", "cancel"],
  updatedAt: 8,
};

const ENDED: PetNoticeRuleSummary = {
  id: "rule-ended",
  version: 4,
  kind: "session",
  state: "spent",
  source: "owner",
  sessionId: "s-old",
  sessionTitle: "旧会话",
  events: ["done"],
  scope: "turn",
  lastFiredAt: LAST,
  target: { kind: "desktop" },
  actions: [],
  updatedAt: 3,
};

function noticesState(rules: PetNoticeRuleSummary[]): PetNoticesState {
  return {
    channels: [{ id: "wechat", label: "微信", ready: "ready" }],
    systemRule: { state: "paused", channel: "auto", events: ["done", "failed", "blocked"] },
    settings: {
      quietHours: { enabled: true, start: "23:00", end: "08:30" },
      maxPerHour: 6,
      maxP0PerHour: 12,
      mergeWindowSec: 600,
      presenceIdleSec: 120,
      delegatedFromDesktop: "auto",
    },
    proactive: {
      briefs: { morning: {}, evening: {} },
      heartbeat: {
        judgedToday: 3,
        saidToday: 1,
        judgeCap: 8,
        sayCap: 4,
        atJudgeCap: false,
        atSayCap: false,
      },
    },
    rules,
  };
}

describe("Mimi settings › 规则与跟进", () => {
  let root: Root | null = null;
  afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
  });

  async function mount(options: {
    rules: PetNoticeRuleSummary[];
    update?: (request: PetNoticeRuleUpdate) => Promise<PetNoticeRuleUpdateResult>;
    /** Holds each read after the first until it resolves. */
    gate?: () => Promise<void>;
    confirm?: (options: ConfirmDialogOptions) => Promise<boolean>;
  }) {
    const state = { current: noticesState(options.rules) };
    const calls: PetNoticeRuleUpdate[] = [];
    const opened: string[] = [];
    const navigations: string[] = [];
    let reads = 0;
    const api = {
      getNoticesState: async () => {
        reads += 1;
        if (reads > 1 && options.gate) await options.gate();
        return structuredClone(state.current);
      },
      onNoticesChanged: () => () => undefined,
      updateNoticeRule: async (request: PetNoticeRuleUpdate) => {
        calls.push(request);
        return options.update ? options.update(request) : ({ ok: true } as const);
      },
    };
    const container = document.createElement("div");
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <RulesSection
          api={api}
          confirm={options.confirm ?? (async () => true)}
          onOpenNotifications={() => navigations.push("notifications")}
          onOpenMemory={() => navigations.push("memory")}
          onOpenSession={(id) => opened.push(id)}
        />,
      );
      for (let index = 0; index < 4; index += 1) await flushMicrotasks();
    });
    return { container, calls, opened, navigations, state, reads: () => reads };
  }

  async function click(node: any) {
    await act(async () => {
      reactPropsOf(node).onClick();
      for (let index = 0; index < 4; index += 1) await flushMicrotasks();
    });
  }

  test("groups every trigger and shows its structured when, target, source and last fire", async () => {
    const { container } = await mount({ rules: [...SYSTEM, SESSION, FOLLOW_UP, ENDED] });
    const groups = find(container, "data-rules-group").map((node) =>
      node.getAttribute("data-rules-group"),
    );
    expect(groups).toEqual(["sessions", "followUps", "proactive", "ended"]);

    const [session] = find(container, "data-pet-rule", "rule-session");
    expect(text(session)).toContain("修登录");
    expect(text(session)).toContain("IM 里在看");
    expect(text(session)).toContain("完成、卡住时提醒、目标整体完成后");
    expect(text(session)).toContain("回到飞书群聊");

    const [followUp] = find(container, "data-pet-rule", "rule-follow-up");
    expect(text(followUp)).toContain("看看 PR 有没有人回");
    expect(text(followUp)).toContain("你让 Mimi 记的");
    expect(text(followUp)).toContain("已暂停");
    expect(text(followUp)).toContain("工作日 09:00、到点先续办会话，再告诉你结果");
    expect(text(followUp)).toContain("发到Telegram（未就绪）");
    // The raw cron is only a tooltip.
    const [when] = find(followUp, "data-rule-when");
    expect(when.getAttribute("title")).toBe("cron：0 9 * * 1-5（Asia/Shanghai）");
    expect(text(when)).not.toContain("0 9 * * 1-5");

    const [morning] = find(container, "data-pet-rule", "system-brief-morning");
    expect(text(morning)).toContain("晨报");
    expect(text(morning)).toContain("Mimi 自带");
    expect(text(morning)).toContain("每天 09:00");
    expect(text(find(morning, "data-rule-next")[0])).toContain(`下次 ${ruleTime(NEXT, "zh")}`);
    expect(text(find(morning, "data-rule-last")[0])).toBe(`上次 ${ruleTime(LAST, "zh")}：已提醒`);
    const [heartbeat] = find(container, "data-pet-rule", "system-heartbeat");
    expect(text(heartbeat)).toContain("09:00–22:00 每 30 分钟看一眼");
    expect(text(heartbeat)).toContain("今天判断 3/8 次，发了 1/4 条");
    expect(text(heartbeat)).toContain("在电脑前发桌面（没有可用的消息渠道）");

    // Ended rules stay folded until asked for.
    expect(find(container, "data-pet-rule", "rule-ended")).toHaveLength(0);
    const [toggle] = find(container, "data-rules-ended-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(text(toggle)).toContain("最近结束（1）");
    await click(toggle);
    const [ended] = find(container, "data-pet-rule", "rule-ended");
    expect(text(ended)).toContain("已提醒");
    expect(find(ended, "data-rule-action")).toHaveLength(0);
  });

  test("the daily Focus organize is one of Mimi's own: where its result goes, and its switch", async () => {
    const view = await mount({ rules: [...SYSTEM, FOCUS] });
    const [row] = find(view.container, "data-pet-rule", "system-focus-organize");
    expect(text(row)).toContain("每天整理 Focus");
    expect(text(row)).toContain("Mimi 自带");
    expect(text(row)).toContain("每天 22:30");
    expect(text(row)).toContain("整理结果在 Focus 标签里，不发消息");
    expect(text(find(row, "data-rule-next")[0])).toContain(`下次 ${ruleTime(NEXT, "zh")}`);
    // It tells no one: the last run organized, or it did not.
    expect(text(find(row, "data-rule-last")[0])).toBe(`上次 ${ruleTime(LAST, "zh")}：没整理成`);
    const [pause] = find(row, "data-rule-action", "pause");
    expect(pause.getAttribute("aria-label")).toBe("暂停“每天整理 Focus”");
    await click(pause);
    expect(view.calls).toEqual([
      { ruleId: "system-focus-organize", expectedVersion: 2, action: "pause" },
    ]);
  });

  test("the daily Focus organize links to 记忆, where its time and model are set", async () => {
    const view = await mount({ rules: [...SYSTEM, FOCUS] });
    const [row] = find(view.container, "data-pet-rule", "system-focus-organize");
    const [open] = find(row, "data-rule-open-memory");
    expect(text(open)).toBe("改时间和模型");
    expect(open.getAttribute("aria-label")).toBe("到“记忆”里改“每天整理 Focus”的时间和模型");
    await click(open);
    expect(view.navigations).toEqual(["memory"]);
    // The group's own button still goes to 通知与主动; no other row links to 记忆.
    await click(find(view.container, "data-pet-rules-open-notifications")[0]);
    expect(view.navigations).toEqual(["memory", "notifications"]);
    expect(find(view.container, "data-rule-open-memory")).toHaveLength(1);
  });

  test("lists are labelled and each action button names its rule", async () => {
    const { container } = await mount({ rules: [...SYSTEM, SESSION] });
    const lists = find(container, "aria-labelledby");
    for (const list of lists) {
      const id = list.getAttribute("aria-labelledby");
      expect(find(container, "id", id)).toHaveLength(1);
    }
    expect(lists.length).toBeGreaterThanOrEqual(2);
    const [pause] = find(
      find(container, "data-pet-rule", "rule-session")[0],
      "data-rule-action",
      "pause",
    );
    expect(pause.getAttribute("aria-label")).toBe("暂停“修登录”");
    const [open] = find(container, "data-rule-open-session");
    expect(open.getAttribute("aria-label")).toBe("打开会话“修登录”");
  });

  test("pause and resume send the version the owner saw, then refresh", async () => {
    const view = await mount({ rules: [...SYSTEM, SESSION, FOLLOW_UP] });
    const before = view.reads();
    const [pause] = find(
      find(view.container, "data-pet-rule", "rule-session")[0],
      "data-rule-action",
      "pause",
    );
    await click(pause);
    const [resume] = find(
      find(view.container, "data-pet-rule", "system-brief-morning")[0],
      "data-rule-action",
    );
    expect(resume.getAttribute("data-rule-action")).toBe("pause");
    await click(resume);
    expect(view.calls).toEqual([
      { ruleId: "rule-session", expectedVersion: 2, action: "pause" },
      { ruleId: "system-brief-morning", expectedVersion: 3, action: "pause" },
    ]);
    expect(view.reads()).toBeGreaterThan(before);
  });

  test("delete asks first, and nothing changes when the owner backs out", async () => {
    const answers = [false, true];
    const asked: ConfirmDialogOptions[] = [];
    const view = await mount({
      rules: [...SYSTEM, FOLLOW_UP],
      confirm: async (options) => {
        asked.push(options);
        return answers.shift() ?? false;
      },
    });
    const [cancel] = find(view.container, "data-rule-action", "cancel");
    await click(cancel);
    expect(view.calls).toEqual([]);
    expect(asked[0]).toMatchObject({ destructive: true, confirmLabel: "删除" });
    expect(asked[0]?.message).toContain("看看 PR 有没有人回");
    await click(cancel);
    expect(view.calls).toEqual([
      { ruleId: "rule-follow-up", expectedVersion: 1, action: "cancel" },
    ]);
  });

  test("a version conflict or a failure is explained, not swallowed", async () => {
    const results: Array<() => Promise<PetNoticeRuleUpdateResult>> = [
      async () => ({ ok: false, reason: "version_conflict" }),
      async () => {
        throw new Error("rules.json is read-only");
      },
    ];
    const view = await mount({
      rules: [...SYSTEM, SESSION],
      update: () => results.shift()!(),
    });
    const action = () =>
      find(
        find(view.container, "data-pet-rule", "rule-session")[0],
        "data-rule-action",
        "pause",
      )[0];
    await click(action());
    expect(text(find(view.container, "data-rules-message", "info")[0])).toContain(
      "这条规则刚被改过，已刷新",
    );
    await click(action());
    const [failed] = find(view.container, "data-rules-message", "error");
    expect(failed.getAttribute("role")).toBe("alert");
    expect(text(failed)).toContain("没改成：rules.json is read-only");
  });

  test("buttons stay disabled until the refresh after an action has landed", async () => {
    let release: () => void = () => undefined;
    const view = await mount({
      rules: [...SYSTEM, SESSION],
      gate: () => new Promise<void>((resolve) => (release = resolve)),
    });
    const pause = () =>
      find(
        find(view.container, "data-pet-rule", "rule-session")[0],
        "data-rule-action",
        "pause",
      )[0];
    await click(pause());
    expect(view.calls).toHaveLength(1);
    expect(reactPropsOf(pause()).disabled).toBe(true);
    // Every row waits: a second change must start from the refreshed versions.
    const [other] = find(view.container, "data-rule-action", "resume");
    expect(reactPropsOf(other).disabled).toBe(true);
    await act(async () => {
      release();
      for (let index = 0; index < 4; index += 1) await flushMicrotasks();
    });
    expect(reactPropsOf(pause()).disabled).toBe(false);
  });

  test("an overdue one-shot says what resuming does; an expired one offers only delete", async () => {
    const catchUp: PetNoticeRuleSummary = {
      ...FOLLOW_UP,
      id: "rule-late",
      schedule: { at: LAST, timezone: "Asia/Shanghai" },
      overdue: "catch-up",
    };
    const expired: PetNoticeRuleSummary = {
      ...FOLLOW_UP,
      id: "rule-expired",
      schedule: { at: LAST, timezone: "Asia/Shanghai" },
      overdue: "expired",
      actions: ["cancel"],
    };
    const answers = [false, true];
    const asked: ConfirmDialogOptions[] = [];
    const view = await mount({
      rules: [...SYSTEM, catchUp, expired],
      confirm: async (options) => {
        asked.push(options);
        return answers.shift() ?? false;
      },
    });
    const [late] = find(view.container, "data-pet-rule", "rule-late");
    expect(text(find(late, "data-rule-overdue", "catch-up")[0])).toContain("恢复后会立即补发一次");
    const [gone] = find(view.container, "data-pet-rule", "rule-expired");
    expect(text(find(gone, "data-rule-overdue", "expired")[0])).toContain("已过期");
    expect(
      find(gone, "data-rule-action").map((node: any) => node.getAttribute("data-rule-action")),
    ).toEqual(["cancel"]);
    const [resume] = find(late, "data-rule-action", "resume");
    await click(resume);
    expect(view.calls).toEqual([]);
    expect(asked[0]?.message).toContain("恢复后会立即补发一次");
    await click(resume);
    expect(view.calls).toEqual([{ ruleId: "rule-late", expectedVersion: 1, action: "resume" }]);
  });

  test("jumps to the rule's Session and to 通知与主动", async () => {
    const view = await mount({ rules: [...SYSTEM, SESSION, FOLLOW_UP] });
    for (const node of find(view.container, "data-rule-open-session")) await click(node);
    expect(view.opened).toEqual(["s-work", "s-pr"]);
    await click(find(view.container, "data-pet-rules-open-notifications")[0]);
    expect(view.navigations).toEqual(["notifications"]);
  });

  test("with no Session rules or follow-ups it says how to make one, including asking Mimi", async () => {
    const { container } = await mount({ rules: SYSTEM });
    expect(text(find(container, "data-rules-empty")[0])).toContain("在会话顶栏点铃铛");
    expect(text(find(container, "data-rules-talk-hint")[0])).toBe(
      "也可以直接跟 Mimi 说：“把每天早上那个提醒停了”。",
    );
    // Mimi's own rules are still there to switch.
    expect(find(container, "data-rules-group", "proactive")).toHaveLength(1);
  });
});
