import { afterEach, describe, expect, test } from "bun:test";
import React from "react";
import type { FocusWeekReport, FocusWeekView } from "../../../shared/focus-log";
import type { FocusWeekRequest, FocusWeekStatus } from "../../../shared/focus-week";
import { ensureMiniDom } from "../../test-utils/renderHook";
ensureMiniDom();
const kit = await import("../../test-utils/focusFake");
const { FocusPane } = await import("./FocusPane");

/** Tuesday 2026-12-08, 15:00 local time: this week is 12-07 ~ 12-13, last week 11-30 ~ 12-06. */
const NOW = new Date(2026, 11, 8, 15, 0).getTime();

function report(week: string, text: string, at = NOW - 60_000): FocusWeekReport {
  return { week, text, at, by: "external" };
}

const THIS_WEEK = report(
  "2026-12-07",
  "这周主要在收尾 0.12 发版。\n\n### 0.12 发版\n\n合了内核，清单核对完。\n\n### 手机 App\n\n- 修导航\n- 修登录",
);

let restore = () => {};
afterEach(() => restore());

/** The Focus tab with the week call; `week` and `status` are what Main has now. */
function setup(state: { week?: FocusWeekView; status?: FocusWeekStatus } = {}, week = true) {
  const installed = kit.installFocusFake({}, { week });
  restore = installed.restore;
  const main = { view: state.week ?? {}, status: state.status ?? { state: "idle" } };
  installed.fake.read = async (query) =>
    query.view === "overview"
      ? kit.focusOverview({ status: { lastRunAt: NOW } })
      : query.view === "days"
        ? { days: [], more: false }
        : query.view === "week"
          ? main.view
          : { item: null, days: [], more: false };
  installed.fake.week = async (request: FocusWeekRequest) => {
    if (request !== "status")
      main.status = {
        state: "running",
        week: request.week === "this" ? "2026-12-07" : "2026-11-30",
        startedAt: NOW,
      };
    return main.status;
  };
  return { fake: installed.fake, main };
}

async function openDays() {
  const view = await kit.mountWithToasts(
    <FocusPane active items={[]} now={NOW} onOpen={() => {}} />,
  );
  await view.waitFor("the list", () => view.has("data-focus-list"));
  await view.click("data-focus-view", "days");
  return view;
}

/** Every element's tag under `node`, upper case. */
function tags(node: unknown): string[] {
  const current = node as { tagName?: string; childNodes?: unknown[] };
  return [
    ...(current.tagName ? [current.tagName] : []),
    ...(current.childNodes ?? []).flatMap(tags),
  ];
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

describe("Focus week report", () => {
  test("日报 starts with 生成周报 and the newest report; without the week call there is neither", async () => {
    const { fake } = setup({ week: { report: THIS_WEEK } });
    const view = await openDays();
    try {
      await view.waitFor("the report", () => view.has("data-focus-week-report", "2026-12-07"));
      expect(view.has("data-focus-week-generate")).toBe(true);
      expect(view.text()).toContain("生成周报");
      expect(view.text()).toContain("12-07 ~ 12-13 周报");
      expect(view.text()).toContain("生成于");
      expect(view.text()).toContain("这周主要在收尾 0.12 发版。");
      expect(view.text()).toContain("修导航");
      expect(fake.weeks).toEqual(["status"]);
      expect(fake.reads).toContainEqual({ view: "week" });
    } finally {
      await view.unmount();
    }

    const without = setup({ week: { report: THIS_WEEK } }, false);
    const plain = await openDays();
    try {
      await plain.waitForText("还没有日报");
      expect(plain.has("data-focus-week")).toBe(false);
      expect(without.fake.reads).not.toContainEqual({ view: "week" });
    } finally {
      await plain.unmount();
    }
  });

  test("a report shows headings, paragraphs and lists only; links, images and HTML stay text", async () => {
    setup({
      week: {
        report: report(
          "2026-12-07",
          [
            // As the layout escapes a model's answer (focus-week-prompt.test.ts).
            "总述 \\[点我\\](https://evil.example) !\\[x\\](https://evil.example/a.png) \\<img src=x>",
            "### 0.12 发版",
            "- 修导航",
            // A line in the log written by hand: still no link, image or tag.
            "[原样的链接](https://evil.example) ![图](https://evil.example/x.png) <b>粗</b> **加粗**",
          ].join("\n\n"),
        ),
      },
    });
    const view = await openDays();
    try {
      await view.waitFor("the report", () => view.has("data-focus-week-report", "2026-12-07"));
      const article = kit.findByProp(view.container, "data-focus-week-text");
      const used = new Set(tags(article));
      for (const tag of ["A", "IMG", "B", "STRONG", "SCRIPT"]) expect(used.has(tag)).toBe(false);
      expect(used.has("H4")).toBe(true);
      expect(used.has("UL")).toBe(true);
      // A long path or URL wraps inside the card.
      expect(kit.reactPropsOf(article).className).toContain("break-words");
      const text = kit.textOf(article);
      expect(text).toContain(
        "总述 [点我](https://evil.example) ![x](https://evil.example/a.png) <img src=x>",
      );
      expect(text).toContain("原样的链接");
      expect(text).toContain("加粗");
    } finally {
      await view.unmount();
    }
  });

  test("生成周报 offers this week and last week; a start shows it running and the end shows the report", async () => {
    const { fake, main } = setup();
    const view = await openDays();
    try {
      await view.waitFor("the button", () => view.has("data-focus-week-generate"));
      expect(view.has("data-focus-week-choice")).toBe(false);
      expect(view.props("data-focus-week-generate")["aria-controls"]).toBeUndefined();
      await view.click("data-focus-week-generate");
      // The button names the choice it opened.
      const generate = view.props("data-focus-week-generate");
      expect(generate["aria-expanded"]).toBe(true);
      const choices = kit.findByProp(view.container, "id", generate["aria-controls"]);
      expect(kit.reactPropsOf(choices).role).toBe("group");
      expect(kit.findAllByProp(choices, "data-focus-week-choice")).toHaveLength(2);
      expect(view.text()).toContain("本周（12-07 ~ 12-13）");
      expect(view.text()).toContain("上周（11-30 ~ 12-06）");
      await view.click("data-focus-week-choice", "last");
      expect(fake.weeks).toContainEqual({ action: "start", week: "last" });
      await view.waitForText("正在生成 11-30 ~ 12-06 的周报…");
      expect(view.has("data-focus-week-choice")).toBe(false);
      expect(view.props("data-focus-week-generate").disabled).toBe(true);

      // Main finished and told the windows.
      main.status = { state: "idle", last: { status: "done", at: NOW, week: "2026-11-30" } };
      main.view = { report: report("2026-11-30", "上周在修手机 App。", NOW) };
      await fake.changed();
      await view.waitFor("the report", () => view.has("data-focus-week-report", "2026-11-30"));
      expect(view.text()).toContain("上周在修手机 App。");
      expect(view.has("data-focus-week-status")).toBe(false);
      expect(view.props("data-focus-week-generate").disabled).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  test("a failed report says why and offers a retry while its week can still be asked for", async () => {
    const failed = (week: string): FocusWeekStatus => ({
      state: "idle",
      last: {
        status: "failed",
        at: NOW,
        week,
        code: "provider",
        by: "external",
        // The runtime ended the turn and said why: its own words are shown.
        external: "reported",
        detail: "Codex 未登录",
      },
    });
    const { fake, main } = setup({ status: failed("2026-12-07") });
    const view = await openDays();
    try {
      await view.waitForText("周报生成失败：Codex 未登录（没有改用 API 模型）");
      expect(view.has("data-focus-week-status", "failed")).toBe(true);
      await view.click("data-focus-week-retry");
      expect(fake.weeks).toContainEqual({ action: "start", week: "this" });
      await view.waitForText("正在生成 12-07 ~ 12-13 的周报…");

      // A week older than last week cannot be asked for again from here.
      main.status = failed("2026-11-23");
      await fake.changed();
      await view.waitFor("the failure", () => view.has("data-focus-week-status", "failed"));
      expect(view.has("data-focus-week-retry")).toBe(false);

      main.status = { state: "idle", last: { status: "empty", at: NOW, week: "2026-11-30" } };
      await fake.changed();
      await view.waitForText("11-30 ~ 12-06：这一周没有记录");
    } finally {
      await view.unmount();
    }
  });

  test("copy puts the report on the clipboard as Markdown; 重新生成 asks for the same week again", async () => {
    const { fake, main } = setup({ week: { report: THIS_WEEK } });
    const written: string[] = [];
    const puts = [
      replace(window, "isSecureContext", true),
      replace(globalThis, "navigator", {
        clipboard: { writeText: async (text: string) => void written.push(text) },
      }),
    ];
    const view = await openDays();
    try {
      await view.waitFor("the report", () => view.has("data-focus-week-report", "2026-12-07"));
      expect(view.props("data-focus-week-copy", "2026-12-07")["aria-label"]).toBe(
        "复制 12-07 ~ 12-13 的周报",
      );
      await view.click("data-focus-week-copy", "2026-12-07");
      await view.waitForText("已复制 12-07 ~ 12-13 的周报");
      expect(written).toEqual([`## 2026-12-07 ~ 2026-12-13 周报\n\n${THIS_WEEK.text}\n`]);

      await view.click("data-focus-week-again", "2026-12-07");
      expect(fake.weeks).toContainEqual({ action: "start", week: "this" });
      await view.waitForText("正在生成 12-07 ~ 12-13 的周报…");
      expect(view.props("data-focus-week-again", "2026-12-07").disabled).toBe(true);

      // An older week's report can be copied but not written again from here.
      main.status = { state: "idle" };
      main.view = { report: report("2026-11-23", "更早的一周。") };
      await fake.changed();
      await view.waitFor("the report", () => view.has("data-focus-week-report", "2026-11-23"));
      expect(view.has("data-focus-week-again")).toBe(false);
      expect(view.has("data-focus-week-copy", "2026-11-23")).toBe(true);
    } finally {
      await view.unmount();
      for (const put of puts.reverse()) put();
    }
  });

  test("a start that fails says so; a status that cannot be read offers a retry", async () => {
    const { fake } = setup({ week: { report: THIS_WEEK } });
    const week = fake.week;
    fake.week = async (request) => {
      if (request === "status") return { state: "idle" };
      throw new Error("Focus operation is unavailable");
    };
    const view = await openDays();
    try {
      await view.waitFor("the button", () => view.has("data-focus-week-generate"));
      await view.click("data-focus-week-generate");
      await view.click("data-focus-week-choice", "this");
      // The Host's own English stays out of the window.
      await view.waitForText("没能开始生成周报，请再试一次");
      expect(view.text()).not.toContain("Focus operation is unavailable");

      fake.week = async () => {
        throw new Error("Desktop Host is not ready");
      };
      await fake.changed();
      await view.waitFor("the retry", () => view.has("data-focus-reload", "week"));
      expect(view.text()).toContain("读不到周报");
      expect(view.text()).not.toContain("Desktop Host is not ready");

      fake.week = week;
      await view.click("data-focus-reload", "week");
      await view.waitFor("the read", () => !view.has("data-focus-reload"));
      expect(view.has("data-focus-week-report", "2026-12-07")).toBe(true);
    } finally {
      await view.unmount();
    }
  });
});
