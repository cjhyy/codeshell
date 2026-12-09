import { afterEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import type { FocusItem, FocusOrganizeStatus } from "../../../shared/focus-log";
import { ensureMiniDom, flushMicrotasks } from "../../test-utils/renderHook";
ensureMiniDom();
const kit = await import("../../test-utils/focusFake");
const { FocusPane } = await import("./FocusPane");

/** Tuesday 2026-12-08, 15:00 local time. */
const NOW = new Date(2026, 11, 8, 15, 0).getTime();
const AT = new Date(2026, 11, 8, 14, 30).getTime();
const YESTERDAY = new Date(2026, 11, 7, 20, 0).getTime();
const RELEASE = "11111111-1111-4111-8111-111111111111";
const PHONE = "22222222-2222-4222-8222-222222222222";
const OLD = "33333333-3333-4333-8333-333333333333";
const IPC = "Error invoking remote method 'taskInbox:intent': Error: ";

function running(batch: number, batches: number): FocusOrganizeStatus {
  return { state: "running", trigger: "manual", startedAt: AT, batch, batches };
}

let restore = () => {};
afterEach(() => restore());
function setup() {
  const installed = kit.installFocusFake();
  restore = installed.restore;
  return installed.fake;
}
function pane() {
  return <FocusPane active items={[]} now={NOW} onOpen={() => undefined} />;
}

describe("FocusPane", () => {
  test("first open, organize, batches, then the list with 其他 and the ended ones folded", async () => {
    const fake = setup();
    const view = await kit.mountWithToasts(pane());
    try {
      await view.waitForText("还没有整理过。点『整理』，会读最近 7 天的会话，归成几个 Focus。");
      expect(fake.reads).toEqual([{ view: "overview" }]);
      expect(view.text()).not.toContain("上次整理");

      // Once started, Main reports the run to every status read too.
      fake.organize = async () => running(0, 0);
      await view.click("data-focus-organize");
      expect(fake.organizes).toEqual(["status", "start", "status"]);
      expect(view.text()).toContain("整理中…正在读会话");
      expect(view.props("data-focus-organize").disabled).toBe(true);

      fake.organize = async () => running(2, 3);
      await fake.changed();
      await view.waitForText("整理中…（第 2 / 3 批）");

      fake.read = async () =>
        kit.focusOverview({
          items: [
            kit.focusItem(RELEASE, "0.12 发版", {
              lastAt: AT,
              sessions: 2,
              last: { text: "审批记录 / 后台工作问题排查", source: "claude", day: "2026-12-08" },
            }),
            kit.focusItem(PHONE, "手机 App", { lastAt: YESTERDAY }),
            kit.focusItem(OLD, "旧版迁移", { closed: true, lastAt: YESTERDAY, sessions: 4 }),
          ],
          other: { lastAt: AT, sessions: 3 },
          status: { lastRunAt: AT, trigger: "manual", by: "external" },
        });
      fake.organize = async () => ({
        state: "idle",
        last: {
          status: "done",
          at: AT,
          trigger: "manual",
          sessions: 5,
          records: 6,
          newItems: 1,
          items: 2,
          left: 0,
        },
      });
      await fake.changed();
      await view.waitForText("已整理 5 个会话，归入 2 个 Focus");
      const text = view.text();
      expect(text).toContain("上次整理 14:30");
      expect(text).toContain("0.12 发版今天 · 2 个会话CC审批记录 / 后台工作问题排查");
      expect(text).toContain("手机 App昨天 · 还没有会话");
      expect(text).toContain("其他（没归入 Focus 的）今天 · 3 个会话");
      expect(text).toContain("已结束（1）");
      expect(text).not.toContain("旧版迁移");
      expect(view.props("data-focus-organize").disabled).toBe(false);
      await view.click("data-focus-closed-toggle");
      expect(view.text()).toContain("旧版迁移昨天 · 4 个会话");
    } finally {
      await view.unmount();
    }
  });

  test("a failure says why and retries; parts left continue", async () => {
    const fake = setup();
    fake.organize = async () => ({
      state: "idle",
      last: {
        status: "failed",
        at: AT,
        trigger: "manual",
        code: "provider",
        by: "external",
        external: "reported",
        detail: "Codex 没有登录",
        records: 0,
        left: 0,
        unread: { failed: ["claude"] },
      },
    });
    const view = await kit.mountWithToasts(pane());
    try {
      await view.waitForText("整理失败：Codex 没有登录（没有改用 API 模型）");
      expect(view.text()).toContain("这次没读到 Claude Code 的会话");
      await view.click("data-focus-status-action", "retry");
      expect(fake.organizes).toEqual(["status", "start", "status"]);

      fake.read = async () => kit.focusOverview({ status: { lastRunAt: AT, left: 23 } });
      fake.organize = async () => ({ state: "idle" });
      await fake.changed();
      await view.waitForText("还有 23 段待整理");
      await view.click("data-focus-status-action", "continue");
      expect(fake.organizes.filter((action) => action === "start")).toHaveLength(2);
    } finally {
      await view.unmount();
    }
  });

  test("a new Focus is named in place; a refusal keeps the name and says why", async () => {
    const fake = setup();
    fake.read = async () => kit.focusOverview({ status: { lastRunAt: AT } });
    const view = await kit.mountWithToasts(pane());
    try {
      await view.waitForText("还没有 Focus。整理后会出现在这里，也可以自己新建。");
      await view.click("data-focus-create");
      expect(view.props("data-focus-create-save").disabled).toBe(true);
      await view.type("data-focus-create-input", "  手机 App  ");
      fake.edit = async () => ({ status: "refused", reason: "full" });
      await view.click("data-focus-create-save");
      await view.waitForText("进行中的 Focus 已有 100 个，请先结束或合并一些");
      expect(view.props("data-focus-create-input").value).toBe("  手机 App  ");

      const created: FocusItem = { ...kit.focusItem(PHONE, "手机 App") };
      fake.edit = async () => ({ status: "saved", item: created });
      await view.click("data-focus-create-save");
      await view.waitFor("the form to close", () => !view.has("data-focus-create-input"));
      expect(fake.edits).toEqual([
        { op: "create", title: "手机 App" },
        { op: "create", title: "手机 App" },
      ]);
    } finally {
      await view.unmount();
    }
  });

  test("Enter that ends an IME composition does not create the Focus", async () => {
    const fake = setup();
    fake.read = async () => kit.focusOverview({ status: { lastRunAt: AT } });
    const view = await kit.mountWithToasts(pane());
    try {
      await view.waitForText("还没有 Focus");
      await view.click("data-focus-create");
      await view.type("data-focus-create-input", "手机 shou");
      const key = (extra: Record<string, unknown>) =>
        act(async () => {
          view.props("data-focus-create-input").onKeyDown({
            key: "Enter",
            keyCode: 13,
            nativeEvent: { isComposing: false },
            ...extra,
          });
          await flushMicrotasks();
        });
      await key({ keyCode: 229, nativeEvent: { isComposing: true } });
      await key({ keyCode: 229 });
      expect(fake.edits).toEqual([]);
      await view.type("data-focus-create-input", "手机 App");
      await key({});
      expect(fake.edits).toEqual([{ op: "create", title: "手机 App" }]);
    } finally {
      await view.unmount();
    }
  });

  test("a failed read is shown in the window's language, with a retry", async () => {
    const fake = setup();
    fake.read = async () => {
      throw new Error(`${IPC}Focus log is busy`);
    };
    const view = await kit.mountWithToasts(pane());
    try {
      await view.waitFor("the retry", () => view.has("data-focus-reload", "overview"));
      expect(view.text()).toContain("读不到 Focus");
      expect(view.text()).not.toContain("Focus log is busy");
      fake.read = async () => kit.focusOverview();
      await view.click("data-focus-reload");
      await view.waitForText("还没有整理过");
      expect(view.text()).not.toContain("读不到 Focus");
    } finally {
      await view.unmount();
    }
  });
});
