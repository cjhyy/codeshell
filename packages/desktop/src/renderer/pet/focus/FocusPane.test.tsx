import { afterEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import type { FocusItem, FocusOrganizeStatus } from "@cjhyy/code-shell-pet/browser";
import type { ModelOption } from "../../chat/ModelPill";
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

/** `pet.focus.organize` as the user settings hold it, and the notice that it changed. */
/** Mimi's own model choice (`pet.chatModelKey`) and the default session model. */
interface MimiModels {
  chatModelKey?: string;
  sessionModel?: string;
}

function organizeSettings(initial: Record<string, unknown> = {}, models: MimiModels = {}) {
  let organize = initial;
  let mimi = models;
  let failure: Error | undefined;
  let listener: (() => void) | undefined;
  return {
    api: {
      read: async () => {
        if (failure) throw failure;
        return {
          pet: {
            focus: { organize: { ...organize } },
            ...(mimi.chatModelKey ? { chatModelKey: mimi.chatModelKey } : {}),
          },
          ...(mimi.sessionModel ? { sessionDefaults: { model: mimi.sessionModel } } : {}),
        };
      },
      write: async () => undefined,
      onChanged: (next: () => void) => {
        listener = next;
        return () => {
          listener = undefined;
        };
      },
    },
    /** Changed elsewhere: Mimi settings, the rule list, the phone. */
    change: (next: Record<string, unknown>, error?: Error) =>
      act(async () => {
        organize = next;
        failure = error;
        listener?.();
        await flushMicrotasks();
      }),
    /** Mimi's model changed (her picker, the default session model). */
    changeMimi: (next: MimiModels) =>
      act(async () => {
        mimi = next;
        listener?.();
        await flushMicrotasks();
      }),
  };
}

const MODELS: ModelOption[] = [
  { key: "main", label: "GPT-4o", provider: "OpenAI" },
  { key: "claude-code/sonnet", label: "Claude Code · Sonnet", provider: "Claude Code" },
  { key: "codex", label: "Codex", provider: "Codex" },
  // How the app lists a key it cannot resolve.
  { key: "gone", label: "gone（当前不可用）", provider: "" },
];

describe("FocusPane › organizing every day", () => {
  function autoPane(settings: ReturnType<typeof organizeSettings>, opened: string[]) {
    return (
      <FocusPane
        active
        items={[]}
        now={NOW}
        onOpen={() => undefined}
        modelOptions={MODELS}
        organizeSettings={settings.api}
        onOpenOrganizeSettings={() => opened.push("memory")}
      />
    );
  }

  test("the header says when and with which model; 改 opens 记忆; changes elsewhere show", async () => {
    setup();
    const settings = organizeSettings({ enabled: true });
    const opened: string[] = [];
    const view = await kit.mountWithToasts(autoPane(settings, opened));
    try {
      await view.waitForText("自动整理：每天 22:30 · 用 Mimi 的模型");
      expect(view.props("data-focus-auto-change")["aria-label"]).toBe(
        "到 Mimi 设置 › 记忆 里改自动整理",
      );
      await view.click("data-focus-auto-change");
      expect(opened).toEqual(["memory"]);

      await settings.change({ enabled: true, time: "07:30", modelKey: "claude-code/sonnet" });
      await view.waitForText("自动整理：每天 07:30 · 用 Claude Code · Sonnet");
      await settings.change({ enabled: true, time: "07:30", modelKey: "removed" });
      await view.waitForText("自动整理：每天 07:30 · 选定的模型用不了");
      await settings.change({ enabled: false, time: "07:30" });
      await view.waitForText("自动整理：关");
      // Unreadable settings say nothing rather than something untrue.
      await settings.change({ enabled: true }, new Error("settings.json is not valid JSON"));
      await view.waitFor("the line to go", () => !view.has("data-focus-auto"));
    } finally {
      await view.unmount();
    }
  });

  test("following Mimi names the model she uses, as her own picker lists it", async () => {
    setup();
    const settings = organizeSettings({ enabled: true }, { chatModelKey: "codex" });
    const view = await kit.mountWithToasts(autoPane(settings, []));
    const unnamed = () =>
      view.text().includes("自动整理：每天 22:30 · 用 Mimi 的模型") &&
      !view.text().includes("用 Mimi 的模型（");
    try {
      await view.waitForText("自动整理：每天 22:30 · 用 Mimi 的模型（Codex）");
      // Without a choice of her own, Mimi uses the default session model.
      await settings.changeMimi({ sessionModel: "main" });
      await view.waitForText("自动整理：每天 22:30 · 用 Mimi 的模型（GPT-4o）");
      await settings.changeMimi({ chatModelKey: "claude-code/sonnet", sessionModel: "main" });
      await view.waitForText("自动整理：每天 22:30 · 用 Mimi 的模型（Claude Code · Sonnet）");
      // Not in her list, listed as unavailable, or no model at all: no name.
      await settings.changeMimi({ chatModelKey: "removed" });
      await view.waitFor("no name for a model not listed", unnamed);
      await settings.changeMimi({ chatModelKey: "gone" });
      await view.waitFor("no name for an unavailable model", unnamed);
      await settings.changeMimi({});
      await view.waitFor("no name without a model", unnamed);
      // A model chosen for Focus is named on its own, without Mimi's.
      await settings.changeMimi({ chatModelKey: "codex" });
      await view.waitForText("用 Mimi 的模型（Codex）");
      await settings.change({ enabled: true, modelKey: "main" });
      await view.waitForText("自动整理：每天 22:30 · 用 GPT-4o");
      expect(view.text()).not.toContain("Mimi 的模型");
    } finally {
      await view.unmount();
    }
  });

  test("never organized and not set to run by itself: the empty list offers it", async () => {
    setup();
    const settings = organizeSettings();
    const opened: string[] = [];
    const view = await kit.mountWithToasts(autoPane(settings, opened));
    try {
      await view.waitForText("还没有整理过");
      await view.waitFor("the set-up button", () => view.has("data-focus-set-up-auto"));
      expect(view.text()).toContain("每天自动整理…");
      await view.click("data-focus-set-up-auto");
      expect(opened).toEqual(["memory"]);
      // Switched on (here, from the rule list): the header says so, the offer goes.
      await settings.change({ enabled: true });
      await view.waitForText("自动整理：每天 22:30 · 用 Mimi 的模型");
      expect(view.has("data-focus-set-up-auto")).toBe(false);
    } finally {
      await view.unmount();
    }
  });
});
