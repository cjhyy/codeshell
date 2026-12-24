import { afterEach, describe, expect, test } from "bun:test";
import React from "react";
import type { FocusDaysView, FocusRecordView } from "@cjhyy/code-shell-pet/browser";
import type { FocusOpenTarget } from "./focusSessions";
import { ensureMiniDom } from "../../test-utils/renderHook";
ensureMiniDom();
const kit = await import("../../test-utils/focusFake");
const { FocusPane } = await import("./FocusPane");

/** Tuesday 2026-12-08, 15:00 local time. */
const NOW = new Date(2026, 11, 8, 15, 0).getTime();
const RELEASE = "11111111-1111-4111-8111-111111111111";
const PHONE = "22222222-2222-4222-8222-222222222222";

function record(
  session: string,
  item: string | null,
  text: string,
  extra: Partial<FocusRecordView> = {},
): FocusRecordView {
  return {
    session,
    day: "2026-12-08",
    item,
    text,
    title: `${text} 的会话`,
    source: session.slice(0, session.indexOf(":")) as FocusRecordView["source"],
    at: NOW - 60_000,
    ...extra,
  };
}

const REPORT: FocusDaysView = {
  days: [
    {
      day: "2026-12-08",
      text: "主要在收尾 0.12 发版，排查了审批记录和后台工作两处显示问题。",
      records: [
        record("claude:z", null, "看 a025 的 Focus 实现", { at: NOW - 30_000 }),
        record("claude:a", RELEASE, "审批记录 / 后台工作问题排查", { cwd: "/work/app" }),
        record("codeshell:b", RELEASE, "修提醒回执重复发送"),
      ],
    },
    {
      day: "2026-12-07",
      records: [record("codex:c", PHONE, "附件上传失败后的重试", { day: "2026-12-07" })],
    },
  ],
  more: false,
};

let restore = () => {};
afterEach(() => restore());
function setup(days: () => Promise<FocusDaysView> = async () => REPORT) {
  const installed = kit.installFocusFake();
  restore = installed.restore;
  installed.fake.read = async (query) =>
    query.view === "overview"
      ? kit.focusOverview({
          items: [
            kit.focusItem(RELEASE, "0.12 发版", { lastAt: NOW }),
            kit.focusItem(PHONE, "手机 App", { lastAt: NOW - 1 }),
          ],
          other: { lastAt: NOW, sessions: 1 },
          status: { lastRunAt: NOW },
        })
      : query.view === "days"
        ? days()
        : { item: null, days: [], more: false };
  return installed.fake;
}

async function openDays(opened: FocusOpenTarget[] = []) {
  const view = await kit.mountWithToasts(
    <FocusPane active items={[]} now={NOW} onOpen={(target) => opened.push(target)} />,
  );
  await view.waitFor("the list", () => view.has("data-focus-list"));
  await view.click("data-focus-view", "days");
  return view;
}

/** Replace a browser global for one test; the returned function puts it back. */
function replace(object: object, key: string, value: unknown) {
  const before = Object.getOwnPropertyDescriptor(object, key);
  Object.defineProperty(object, key, { configurable: true, writable: true, value });
  return () => {
    if (before) Object.defineProperty(object, key, before);
    else Reflect.deleteProperty(object, key);
  };
}

describe("FocusDays", () => {
  test("days come newest first with their summary and each Focus's records, 其他 last; names open the Focus", async () => {
    const fake = setup();
    const opened: FocusOpenTarget[] = [];
    const view = await openDays(opened);
    try {
      await view.waitForText("主要在收尾 0.12 发版");
      expect(fake.reads).toEqual([{ view: "overview" }, { view: "days", limit: 14 }]);
      expect(view.props("data-focus-view", "days")["aria-pressed"]).toBe(true);
      const text = view.text();
      const order = [
        "12-08 周二",
        "主要在收尾 0.12 发版",
        "0.12 发版CC审批记录 / 后台工作问题排查CS修提醒回执重复发送",
        "其他CC看 a025 的 Focus 实现",
        "12-07 周一",
        "手机 AppCodex附件上传失败后的重试",
      ].map((part) => text.indexOf(part));
      expect(order.every((at) => at >= 0)).toBe(true);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(view.has("data-focus-record-menu")).toBe(false);

      await view.click("data-focus-record-open", "claude:a|2026-12-08");
      expect(opened).toEqual([
        { agentSessionId: "a", external: { cli: "claude", cwd: "/work/app", sessionId: "a" } },
      ]);

      await view.click("data-focus-day-item", RELEASE);
      await view.waitFor("the Focus", () => view.has("data-focus-detail", RELEASE));
      expect(view.props("data-focus-view", "items")["aria-pressed"]).toBe(true);
      await view.click("data-focus-view", "days");
      await view.waitForText("看 a025 的 Focus 实现");
      await view.click("data-focus-day-item", "other");
      await view.waitFor("其他", () => view.has("data-focus-detail", "other"));
    } finally {
      await view.unmount();
    }
  });

  test("copy puts the day on the clipboard as Markdown and says so; a failed copy says that", async () => {
    setup();
    const written: string[] = [];
    const puts = [
      replace(window, "isSecureContext", true),
      replace(globalThis, "navigator", {
        clipboard: { writeText: async (text: string) => void written.push(text) },
      }),
    ];
    const view = await openDays();
    try {
      await view.waitForText("主要在收尾 0.12 发版");
      expect(view.props("data-focus-day-copy", "2026-12-08")["aria-label"]).toBe(
        "复制 12-08 周二 的日报",
      );
      await view.click("data-focus-day-copy", "2026-12-08");
      await view.waitForText("已复制 12-08 周二 的日报");
      expect(written).toEqual([
        [
          "## 2026-12-08 周二",
          "",
          "主要在收尾 0.12 发版，排查了审批记录和后台工作两处显示问题。",
          "",
          "### 0.12 发版",
          "",
          "- CC 审批记录 / 后台工作问题排查",
          "- CS 修提醒回执重复发送",
          "",
          "### 其他",
          "",
          "- CC 看 a025 的 Focus 实现",
          "",
        ].join("\n"),
      ]);

      puts.push(
        replace(globalThis, "navigator", {
          clipboard: {
            writeText: async () => {
              throw new Error("Write permission denied");
            },
          },
        }),
        replace(document, "execCommand", () => false),
      );
      await view.click("data-focus-day-copy", "2026-12-07");
      await view.waitForText("复制失败");
    } finally {
      await view.unmount();
      for (const put of puts.reverse()) put();
    }
  });

  test("an empty report says how to get one; edits re-read; a failed read retries; older days load", async () => {
    let answer: () => Promise<FocusDaysView> = async () => ({ days: [], more: false });
    const fake = setup(() => answer());
    const view = await openDays();
    try {
      await view.waitForText("还没有日报。整理之后，每天一份。");

      answer = async () => {
        throw new Error(
          "Error invoking remote method 'taskInbox:intent': Error: Focus log is unreadable",
        );
      };
      await fake.changed();
      await view.waitFor("the retry", () => view.has("data-focus-reload", "days"));
      expect(view.text()).toContain("读不到日报");
      expect(view.text()).not.toContain("Focus log is unreadable");

      answer = async () => ({ ...REPORT, more: true });
      await view.click("data-focus-reload", "days");
      await view.waitForText("主要在收尾 0.12 发版");
      expect(view.has("data-focus-reload")).toBe(false);
      await view.click("data-focus-older");
      expect(fake.reads.flatMap((query) => (query.view === "days" ? [query.limit] : []))).toEqual([
        14, 14, 14, 28,
      ]);
    } finally {
      await view.unmount();
    }
  });
});
