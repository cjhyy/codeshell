import { afterEach, describe, expect, test } from "bun:test";
import React from "react";
import type { FocusDaysView, FocusOrganizeStatus } from "../../../shared/focus-log";
import type { MimiRecentSessionsSnapshot } from "../../../shared/mimi-recent-sessions";
import type { PetWorkItem } from "../petWorkMap";
import { ensureMiniDom } from "../../test-utils/renderHook";
ensureMiniDom();
const kit = await import("../../test-utils/focusFake");
const { PetRecentSessions } = await import("../PetRecentSessions");

/** Tuesday 2026-12-08, 15:00 local time. */
const NOW = new Date(2026, 11, 8, 15, 0).getTime();
const HOUR = 60 * 60_000;
const RELEASE = "11111111-1111-4111-8111-111111111111";

const work: PetWorkItem[] = [
  {
    id: "running:a",
    group: "running",
    state: "running",
    title: "修提醒回执",
    workspace: "codeshell",
    lastActivityAt: NOW - 2 * HOUR,
    navigation: { agentSessionId: "a" },
  },
];
const snapshot: MimiRecentSessionsSnapshot = {
  refreshedAt: NOW,
  sinceDays: 1,
  sources: { claude: { enabled: true }, codex: { enabled: false } },
  sessions: [
    {
      source: "claude",
      sessionId: "cc-1",
      cwd: "/work/app",
      title: "审批记录排查",
      lastActiveAt: NOW - HOUR,
    },
  ],
};

let restore = () => {};
afterEach(() => restore());
function setup(
  days: FocusDaysView = { days: [], more: false },
  sessions: MimiRecentSessionsSnapshot = snapshot,
) {
  const installed = kit.installFocusFake({
    getSettings: async () => ({ pet: { externalSessions: { visible: { "claude-code": true } } } }),
    updateSettings: async () => undefined,
    pet: { getRecentSessions: async () => sessions },
  });
  restore = installed.restore;
  installed.fake.read = async (query) =>
    query.view === "days"
      ? days
      : kit.focusOverview({
          items: [kit.focusItem(RELEASE, "0.12 发版")],
          ignored: ["claude:cc-1"],
          status: { lastRunAt: NOW - HOUR },
        });
  return installed.fake;
}

async function mount(shown: string[] = []) {
  const view = await kit.mountWithToasts(
    <PetRecentSessions
      items={work}
      active
      now={NOW}
      onOpenItem={() => undefined}
      onOpenExternal={() => undefined}
      onShowFocus={() => shown.push("focus")}
    />,
  );
  await view.waitFor("the Focus menus", () => view.has("data-pet-recent-focus-menu"));
  return view;
}

describe("Focus in recent sessions", () => {
  test("整理 starts the same run as the Focus tab and shows its line, 去看 and today's summary", async () => {
    const fake = setup({
      days: [
        {
          day: "2026-12-08",
          text: "主要在收尾 0.12 发版。",
          records: [],
        },
      ],
      more: false,
    });
    const shown: string[] = [];
    const view = await mount(shown);
    try {
      await view.waitForText("今天：主要在收尾 0.12 发版。");
      expect(fake.reads).toContainEqual({ view: "days", limit: 1 });
      expect(view.has("data-pet-recent-show-focus")).toBe(false);

      fake.organize = async (): Promise<FocusOrganizeStatus> => ({
        state: "running",
        trigger: "manual",
        startedAt: NOW,
        batch: 1,
        batches: 2,
      });
      await view.click("data-pet-recent-organize");
      expect(fake.organizes).toEqual(["status", "start", "status"]);
      await fake.changed();
      await view.waitForText("整理中…（第 1 / 2 批）");
      expect(view.props("data-pet-recent-organize").disabled).toBe(true);
      expect(view.has("data-pet-recent-show-focus")).toBe(false);

      fake.organize = async (): Promise<FocusOrganizeStatus> => ({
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
      });
      await fake.changed();
      await view.waitForText("已整理 12 个会话，归入 3 个 Focus");
      expect(view.props("data-pet-recent-organize").disabled).toBe(false);
      await view.click("data-pet-recent-show-focus");
      expect(shown).toEqual(["focus"]);
    } finally {
      await view.unmount();
    }
  });

  test("yesterday's summary is not today's", async () => {
    setup({
      days: [{ day: "2026-12-07", text: "昨天在排查手机端。", records: [] }],
      more: false,
    });
    const view = await mount();
    try {
      expect(view.text()).not.toContain("昨天在排查手机端");
      expect(view.has("data-pet-recent-focus")).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  test("a session whose id Focus cannot store has no Focus menu", async () => {
    const odd = "cc 2/../x";
    setup(undefined, {
      ...snapshot,
      sessions: [
        ...snapshot.sessions,
        { ...snapshot.sessions[0]!, sessionId: odd, title: "名字奇怪的会话" },
      ],
    });
    const view = await mount();
    try {
      expect(view.has("data-pet-recent-row", `claude:${odd}`)).toBe(true);
      expect(view.has("data-pet-recent-focus-menu", "claude:cc-1")).toBe(true);
      expect(view.has("data-pet-recent-focus-menu", `claude:${odd}`)).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  test("when Focus cannot be read a line says so, and retry brings the menus back", async () => {
    const fake = setup();
    const read = fake.read;
    let fail = true;
    fake.read = async (query) => {
      if (fail && query.view === "overview") throw new Error("Focus log is busy");
      return read(query);
    };
    const view = await kit.mountWithToasts(
      <PetRecentSessions
        items={work}
        active
        now={NOW}
        onOpenItem={() => undefined}
        onOpenExternal={() => undefined}
      />,
    );
    try {
      await view.waitForText("读不到 Focus，这里暂时不显示 Focus 操作");
      expect(view.has("data-pet-recent-row", "codeshell:a")).toBe(true);
      expect(view.has("data-pet-recent-focus-menu")).toBe(false);
      fail = false;
      await view.click("data-focus-reload", "recent");
      await view.waitFor("the Focus menus", () => view.has("data-pet-recent-focus-menu"));
      expect(view.text()).not.toContain("读不到 Focus");
    } finally {
      await view.unmount();
    }
  });

  test("a row's menu adds the session to a Focus; a left-out session shows it and can count again", async () => {
    const fake = setup();
    const view = await mount();
    try {
      expect(view.has("data-pet-recent-ignored", "claude:cc-1")).toBe(true);
      expect(view.has("data-pet-recent-ignored", "codeshell:a")).toBe(false);

      await view.click("data-pet-recent-focus-menu", "codeshell:a");
      expect(view.has("data-pet-recent-focus-action", "unignore")).toBe(false);
      await view.click("data-pet-recent-focus-action", "add");
      await view.click("data-focus-pick", RELEASE);
      await view.waitForText("已加入「0.12 发版」。还没整理过的会话，下次整理时归入。");

      await view.click("data-pet-recent-focus-menu", "claude:cc-1");
      // Pinning a left-out session would file nothing; it has to count again first.
      expect(view.has("data-pet-recent-focus-action", "add")).toBe(false);
      await view.click("data-pet-recent-focus-action", "unignore");
      await view.waitForText("已恢复计入，下次整理会读这个会话");
      expect(fake.edits).toEqual([
        { op: "move", session: "codeshell:a", item: RELEASE },
        { op: "unignore", session: "claude:cc-1" },
      ]);
    } finally {
      await view.unmount();
    }
  });
});
