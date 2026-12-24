import { describe, expect, test } from "bun:test";
import { translate, type TFunction } from "../../i18n";
import { focus as focusStrings } from "../../i18n/ns/focus";
import type {
  FocusOrganizeStatus,
  FocusOverview,
  FocusRecordView,
} from "@cjhyy/code-shell-pet/browser";
import {
  focusDayGroups,
  focusDayMarkdown,
  focusDayTitle,
  focusErrorText,
  focusFailureText,
  focusRefusalText,
  focusRelativeDay,
  focusStatusView,
  focusTime,
  focusWeekFailureText,
  focusWeekMarkdown,
  focusWeekRange,
  type FocusFailedRun,
  type FocusFailedWeek,
} from "./focusText";

const zh: TFunction = (key, params) => translate("zh", key, params);
const en: TFunction = (key, params) => translate("en", key, params);
/** Tuesday 2026-12-08, 15:00 local time. */
const NOW = new Date(2026, 11, 8, 15, 0).getTime();

function failed(extra: Partial<FocusFailedRun>): FocusFailedRun {
  return {
    status: "failed",
    at: NOW,
    trigger: "manual",
    code: "busy",
    records: 0,
    left: 0,
    ...extra,
  };
}

function overview(left: number): FocusOverview {
  return {
    items: [],
    other: { lastAt: 0, sessions: 0 },
    ignored: [],
    status: { left, skipped: 0, bytes: 0, full: false },
  };
}

function record(session: string, item: string | null, text: string): FocusRecordView {
  return {
    session,
    day: "2026-12-08",
    item,
    text,
    title: text,
    source: session.startsWith("claude:") ? "claude" : "codeshell",
    at: NOW,
  };
}

describe("focus texts", () => {
  test("an IPC error keeps only its own words", () => {
    expect(
      focusErrorText(
        new Error("Error invoking remote method 'taskInbox:intent': Error: Invalid Focus edit"),
      ),
    ).toBe("Invalid Focus edit");
    expect(focusErrorText(new Error("disk full"))).toBe("disk full");
    expect(focusErrorText("plain")).toBe("plain");
  });

  test("days read as 今天, 昨天, a date, or a whole date in another year", () => {
    expect(focusRelativeDay(zh, "2026-12-08", NOW)).toBe("今天");
    expect(focusRelativeDay(zh, "2026-12-07", NOW)).toBe("昨天");
    expect(focusRelativeDay(zh, "2026-12-06", NOW)).toBe("12-06");
    expect(focusRelativeDay(zh, "2025-12-30", NOW)).toBe("2025-12-30");
    expect(focusDayTitle(zh, "2026-12-08", NOW)).toBe("12-08 周二");
    expect(focusDayTitle(zh, "2025-12-30", NOW)).toBe("2025-12-30 周二");
    expect(focusDayTitle(en, "2026-12-08", NOW)).toBe("Tue 12-08");
    expect(focusTime(zh, new Date(2026, 11, 8, 9, 5).getTime(), NOW)).toBe("09:05");
    expect(focusTime(zh, new Date(2026, 11, 7, 21, 40).getTime(), NOW)).toBe("昨天 21:40");
  });

  test("each failure reads as one sentence; an external model's says no API model stood in", () => {
    expect(focusFailureText(zh, failed({ code: "busy" }))).toBe("另一个窗口正在整理");
    expect(focusFailureText(zh, failed({ code: "settings-unreadable" }))).toContain("无法读取设置");
    expect(focusFailureText(en, failed({ code: "settings-unreadable" }))).toContain(
      "read settings",
    );
    expect(focusFailureText(zh, failed({ code: "no-model" }))).toBe("请先在设置里选择后台任务模型");
    expect(focusFailureText(zh, failed({ code: "model-unavailable" }))).toBe(
      "整理失败：选定的整理模型已不可用，没有换用其他模型。请到 Mimi 设置 › 记忆 里重新选择",
    );
    expect(focusFailureText(en, failed({ code: "model-unavailable" }))).toContain(
      "no other model was used",
    );
    // What the reader, a provider or the store reported stays in the log, never in the window.
    expect(focusFailureText(zh, failed({ code: "read", detail: "project list not loaded" }))).toBe(
      "整理失败：读不到会话",
    );
    expect(focusFailureText(zh, failed({ code: "invalid-answer", by: "external" }))).toBe(
      "整理失败：模型的回答格式不对",
    );
    expect(focusFailureText(zh, failed({ code: "timeout", by: "external" }))).toBe(
      "整理失败：模型没有按时回答（没有改用 API 模型）",
    );
    expect(focusFailureText(zh, failed({ code: "timeout", by: "api" }))).toBe(
      "整理失败：模型没有按时回答",
    );
    expect(
      focusFailureText(zh, failed({ code: "provider", by: "api", detail: "401 invalid api key" })),
    ).toBe("整理失败：模型调用出错");
    expect(focusFailureText(zh, failed({ code: "storage", detail: "disk full" }))).toBe(
      "整理失败：保存记录出错",
    );
    // An external question's own reasons, each in the window's language.
    const external = (extra: Partial<FocusFailedRun>) =>
      failed({ code: "provider", by: "external", ...extra });
    expect(
      focusFailureText(
        zh,
        external({ external: "not-ready", detail: "the external runtime is not ready" }),
      ),
    ).toBe("整理失败：外部模型还没准备好（没有改用 API 模型）");
    expect(focusFailureText(zh, external({ external: "invalid-model" }))).toBe(
      "整理失败：Mimi 的外部模型设置无效（没有改用 API 模型）",
    );
    expect(focusFailureText(zh, external({ external: "changed" }))).toBe(
      "整理失败：外部模型的运行环境变了，请重试（没有改用 API 模型）",
    );
    expect(focusFailureText(zh, external({ external: "no-answer" }))).toBe(
      "整理失败：外部模型没有给出回答（没有改用 API 模型）",
    );
    expect(focusFailureText(en, external({ external: "not-ready" }))).toBe(
      "Organizing failed: the external model is not ready yet (no API model was used instead)",
    );
    // Only the runtime's own words are shown as they are.
    expect(focusFailureText(zh, external({ external: "reported", detail: "Codex 没有登录" }))).toBe(
      "整理失败：Codex 没有登录（没有改用 API 模型）",
    );
    expect(focusFailureText(zh, external({ detail: "spawn codex ENOENT" }))).toBe(
      "整理失败：模型调用出错（没有改用 API 模型）",
    );
    expect(focusFailureText(en, failed({ code: "timeout", by: "external" }))).toBe(
      "Organizing failed: the model did not answer in time (no API model was used instead)",
    );
  });

  test("Focus is never called 跟进, 事项 or 主线, in either language", () => {
    const strings = (value: unknown): string[] =>
      typeof value === "string"
        ? [value]
        : Object.values(value as Record<string, unknown>).flatMap(strings);
    const all = strings(focusStrings);
    expect(all.length).toBeGreaterThan(100);
    for (const word of ["跟进", "事项", "主线"])
      expect(all.filter((text) => text.includes(word))).toEqual([]);
  });

  test("a refused change says why, with the limit it ran into", () => {
    expect(focusRefusalText(zh, "full")).toBe("进行中的 Focus 已有 100 个，请先结束或合并一些");
    expect(focusRefusalText(zh, "ignored-full")).toBe("不计入的会话已有 5000 个，请先恢复一些");
    expect(focusRefusalText(zh, "closed")).toBe("那个 Focus 已经结束，不再接收记录；先重新打开它");
    expect(focusRefusalText(zh, "unavailable")).toBe("这个 Focus 已经不在了，可能刚被合并或删除");
    expect(focusRefusalText(zh, "record-unavailable")).toBe("这条记录已经不在了");
  });

  test("the status line: running, failed, parts left, nothing new, done, or nothing", () => {
    const running = (batch: number, batches: number): FocusOrganizeStatus => ({
      state: "running",
      trigger: "manual",
      startedAt: NOW,
      batch,
      batches,
    });
    expect(focusStatusView(zh, running(0, 0), null)).toEqual({
      text: "整理中…正在读会话",
      tone: "muted",
      running: true,
      notes: [],
    });
    expect(focusStatusView(zh, running(2, 3), overview(40))?.text).toBe("整理中…（第 2 / 3 批）");
    expect(
      focusStatusView(
        zh,
        {
          state: "idle",
          last: failed({
            code: "timeout",
            by: "external",
            records: 4,
            unread: { failed: ["claude", "codex"], truncated: ["codeshell"] },
          }),
        },
        overview(23),
      ),
    ).toEqual({
      text: "整理失败：模型没有按时回答（没有改用 API 模型）",
      tone: "error",
      action: "retry",
      notes: [
        "前面的批次已保存 4 条记录",
        "这次没读到 Claude Code、Codex 的会话",
        "会话太多，最旧的一些这次没读到，下次整理接着读",
      ],
    });
    expect(focusStatusView(zh, { state: "idle" }, overview(23))).toEqual({
      text: "还有 23 段待整理",
      tone: "muted",
      action: "continue",
      notes: [],
    });
    expect(
      focusStatusView(
        zh,
        { state: "idle", last: { status: "empty", at: NOW, trigger: "manual" } },
        overview(0),
      )?.text,
    ).toBe("没有新内容");
    expect(
      focusStatusView(
        zh,
        {
          state: "idle",
          last: {
            status: "done",
            at: NOW,
            trigger: "manual",
            sessions: 12,
            records: 14,
            newItems: 1,
            items: 3,
            left: 0,
          },
        },
        overview(0),
      )?.text,
    ).toBe("已整理 12 个会话，归入 3 个 Focus");
    expect(focusStatusView(zh, { state: "idle" }, overview(0))).toBeNull();
    expect(focusStatusView(zh, null, null)).toBeNull();
  });

  test("a day groups its records by Focus, 其他 last, and copies as Markdown", () => {
    const records = [
      record("claude:a", "f1", "审批记录 / 后台工作问题排查"),
      record("codeshell:b", null, "看 a025 的 Focus 实现"),
      record("codeshell:c", "f1", "修提醒回执重复发送"),
      record("codeshell:d", "f2", "新 Focus 里的一条"),
    ];
    const titles = new Map([["f1", "0.12 发版"]]);
    expect(
      focusDayGroups(zh, records, titles).map((group) => [
        group.item,
        group.title,
        group.records.length,
      ]),
    ).toEqual([
      ["f1", "0.12 发版", 2],
      ["f2", "（正在读取）", 1],
      [null, "其他", 1],
    ]);
    expect(
      focusDayMarkdown(
        zh,
        { day: "2026-12-08", text: "主要在收尾 0.12 发版。", records: records.slice(0, 3) },
        titles,
      ),
    ).toBe(
      [
        "## 2026-12-08 周二",
        "",
        "主要在收尾 0.12 发版。",
        "",
        "### 0.12 发版",
        "",
        "- CC 审批记录 / 后台工作问题排查",
        "- CS 修提醒回执重复发送",
        "",
        "### 其他",
        "",
        "- CS 看 a025 的 Focus 实现",
        "",
      ].join("\n"),
    );
  });

  test("Markdown keeps titles and texts as text", () => {
    const markdown = focusDayMarkdown(
      zh,
      {
        day: "2026-12-08",
        text: "1. 先修了 <Dialog> 的焦点",
        records: [
          record("codeshell:a", "f1", "修 __init__ 和 *.ts 的导入"),
          record("codeshell:b", "f1", "- [x](y)"),
          record("codeshell:c", "f1", "改 focus_summary，PR #792 | a > b"),
        ],
      },
      new Map([["f1", "<Button> 重构 #"]]),
    );
    expect(markdown).toBe(
      [
        "## 2026-12-08 周二",
        "",
        "1\\. 先修了 \\<Dialog> 的焦点",
        "",
        "### \\<Button> 重构 \\#",
        "",
        "- CS 修 \\_\\_init\\_\\_ 和 \\*.ts 的导入",
        "- CS - \\[x\\](y)",
        "- CS 改 focus_summary，PR #792 | a > b",
        "",
      ].join("\n"),
    );
  });
});

describe("week report text", () => {
  test("a week without records is told the same way for this week and an earlier one", () => {
    expect(zh("focus.week.empty", { range: "11-30 ~ 12-06" })).toBe(
      "11-30 ~ 12-06：这一周没有记录",
    );
    expect(en("focus.week.empty", { range: "11-30 ~ 12-06" })).toBe(
      "11-30 ~ 12-06: no records that week",
    );
  });

  test("a week's range is short within this year and whole when it reaches another", () => {
    expect(focusWeekRange("2026-12-07", NOW)).toBe("12-07 ~ 12-13");
    expect(focusWeekRange("2026-12-28", NOW)).toBe("2026-12-28 ~ 2027-01-03");
    expect(focusWeekRange("2025-12-29", NOW)).toBe("2025-12-29 ~ 2026-01-04");
    expect(focusWeekRange("2025-12-01", NOW)).toBe("2025-12-01 ~ 2025-12-07");
  });

  test("a copied report has the whole dates in its heading, in the window's language", () => {
    const report = {
      week: "2026-12-07",
      text: "总述\n\n### 0.12 发版\n\n收尾\n",
      at: NOW,
      by: "api" as const,
    };
    expect(focusWeekMarkdown(zh, report)).toBe(
      "## 2026-12-07 ~ 2026-12-13 周报\n\n总述\n\n### 0.12 发版\n\n收尾\n",
    );
    expect(focusWeekMarkdown(en, report).split("\n")[0]).toBe(
      "## Weekly report 2026-12-07 – 2026-12-13",
    );
  });

  test("each failure says why in the window's language; an external model's says no API model stood in", () => {
    const failed = (
      code: FocusFailedWeek["code"],
      extra: Pick<FocusFailedWeek, "detail" | "by" | "external"> = {},
    ): FocusFailedWeek => ({ status: "failed", at: NOW, week: "2026-12-07", code, ...extra });
    expect(focusWeekFailureText(zh, failed("settings-unreadable"))).toContain("无法读取设置");
    expect(focusWeekFailureText(en, failed("settings-unreadable"))).toContain("read settings");
    expect(focusWeekFailureText(zh, failed("no-model"))).toBe(
      "周报生成失败：请先在设置里选择后台任务模型",
    );
    expect(focusWeekFailureText(zh, failed("model-unavailable"))).toBe(
      "周报生成失败：选定的整理模型已不可用，没有换用其他模型。请到 Mimi 设置 › 记忆 里重新选择",
    );
    expect(focusWeekFailureText(en, failed("model-unavailable"))).toBe(
      "The weekly report failed: the chosen organize model is no longer available, and no other model was used. Choose another in Mimi settings › Memory",
    );
    expect(focusWeekFailureText(zh, failed("invalid-answer", { by: "external" }))).toBe(
      "周报生成失败：模型的回答格式不对",
    );
    expect(focusWeekFailureText(zh, failed("timeout", { by: "external" }))).toBe(
      "周报生成失败：模型没有按时回答（没有改用 API 模型）",
    );
    expect(focusWeekFailureText(zh, failed("timeout", { by: "api" }))).toBe(
      "周报生成失败：模型没有按时回答",
    );
    // What a provider or the store reported stays in the log, never in the window.
    expect(
      focusWeekFailureText(zh, failed("provider", { by: "api", detail: "401 invalid api key" })),
    ).toBe("周报生成失败：模型调用出错");
    expect(focusWeekFailureText(zh, failed("storage", { detail: "EACCES" }))).toBe(
      "周报生成失败：读写 Focus 记录出错",
    );
    // An external question's own reasons, each in the window's language.
    const external = (extra: Pick<FocusFailedWeek, "detail" | "external">) =>
      failed("provider", { by: "external", ...extra });
    expect(
      focusWeekFailureText(
        zh,
        external({ external: "not-ready", detail: "the external runtime is not ready" }),
      ),
    ).toBe("周报生成失败：外部模型还没准备好（没有改用 API 模型）");
    expect(focusWeekFailureText(zh, external({ external: "invalid-model" }))).toBe(
      "周报生成失败：Mimi 的外部模型设置无效（没有改用 API 模型）",
    );
    expect(focusWeekFailureText(zh, external({ external: "changed" }))).toBe(
      "周报生成失败：外部模型的运行环境变了，请重试（没有改用 API 模型）",
    );
    expect(focusWeekFailureText(zh, external({ external: "cancelled" }))).toBe(
      "周报生成已取消（没有改用 API 模型）",
    );
    expect(focusWeekFailureText(zh, external({ external: "no-answer" }))).toBe(
      "周报生成失败：外部模型没有给出回答（没有改用 API 模型）",
    );
    expect(focusWeekFailureText(en, external({ external: "not-ready" }))).toBe(
      "The weekly report failed: the external model is not ready yet (no API model was used instead)",
    );
    // Only the runtime's own words are shown as they are.
    expect(
      focusWeekFailureText(zh, external({ external: "reported", detail: "Codex 未登录" })),
    ).toBe("周报生成失败：Codex 未登录（没有改用 API 模型）");
    expect(focusWeekFailureText(zh, external({ detail: "spawn codex ENOENT" }))).toBe(
      "周报生成失败：模型调用出错（没有改用 API 模型）",
    );
    expect(
      focusWeekFailureText(en, external({ external: "reported", detail: "not signed in" })),
    ).toBe("The weekly report failed: not signed in (no API model was used instead)");
  });
});
