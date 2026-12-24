import { afterEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import type {
  FocusEditReply,
  FocusItemView,
  FocusOverview,
  FocusRecordView,
} from "@cjhyy/code-shell-pet/browser";
import type { PetWorkItem } from "../petWorkMap";
import type { FocusOpenTarget } from "./focusSessions";
import { ensureMiniDom, flushMicrotasks } from "../../test-utils/renderHook";
ensureMiniDom();
const kit = await import("../../test-utils/focusFake");
const { FocusPane } = await import("./FocusPane");

/** Tuesday 2026-12-08, 15:00 local time. */
const NOW = new Date(2026, 11, 8, 15, 0).getTime();
const RELEASE = "11111111-1111-4111-8111-111111111111";
const PHONE = "22222222-2222-4222-8222-222222222222";
const OLD = "33333333-3333-4333-8333-333333333333";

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

function overview(extra: Partial<FocusOverview> = {}): FocusOverview {
  return kit.focusOverview({
    items: [
      kit.focusItem(RELEASE, "0.12 发版", { lastAt: NOW, sessions: 3 }),
      kit.focusItem(PHONE, "手机 App", { lastAt: NOW - 1 }),
      kit.focusItem(OLD, "旧版迁移", { closed: true }),
    ],
    other: { lastAt: NOW, sessions: 1 },
    status: { lastRunAt: NOW },
    ...extra,
  });
}

let restore = () => {};
afterEach(() => restore());
function setup() {
  const installed = kit.installFocusFake();
  restore = installed.restore;
  const state = {
    overview: overview(),
    items: new Map<string | null, FocusItemView>(),
  };
  installed.fake.read = async (query) =>
    query.view === "overview"
      ? state.overview
      : query.view === "item"
        ? (state.items.get(query.item) ?? { item: null, days: [], more: false })
        : { days: [], more: false };
  return { fake: installed.fake, state };
}

async function open(
  item: string,
  options: { work?: PetWorkItem[]; opened?: FocusOpenTarget[] } = {},
) {
  const view = await kit.mountWithToasts(
    <FocusPane
      active
      items={options.work ?? []}
      now={NOW}
      onOpen={(target) => options.opened?.push(target)}
    />,
  );
  await view.waitFor("the list", () => view.has("data-focus-item", item));
  await view.click("data-focus-item", item);
  await view.waitFor("the detail", () => view.has("data-focus-detail", item));
  return view;
}

describe("FocusDetail", () => {
  test("shows the days of a Focus; rows open their sessions unless gone or without a folder", async () => {
    const { fake, state } = setup();
    state.items.set(RELEASE, {
      item: null,
      days: [
        {
          day: "2026-12-08",
          records: [
            record("claude:a", RELEASE, "审批记录 / 后台工作问题排查", { cwd: "/work/app" }),
            record("codeshell:b", RELEASE, "修提醒回执重复发送", { gone: true }),
          ],
        },
        {
          day: "2026-12-07",
          records: [record("codex:c", RELEASE, "限制手机端会话来源", { day: "2026-12-07" })],
        },
      ],
      more: false,
    });
    const opened: FocusOpenTarget[] = [];
    const work: PetWorkItem[] = [
      {
        id: "running:a",
        group: "running",
        state: "running",
        title: "a",
        lastActivityAt: NOW,
        external: { cli: "claude", cwd: "/work/app" },
        navigation: { agentSessionId: "a" },
      },
    ];
    const view = await open(RELEASE, { work, opened });
    try {
      await view.waitForText("审批记录 / 后台工作问题排查");
      expect(fake.reads).toEqual([
        { view: "overview" },
        { view: "item", item: RELEASE, limit: 14 },
      ]);
      const text = view.text();
      expect(text).toContain("0.12 发版");
      expect(text).toContain("12-08 周二");
      expect(text).toContain("CC审批记录 / 后台工作问题排查 · 进行中");
      expect(text).toContain("12-07 周一");
      await view.click("data-focus-record-open", "claude:a|2026-12-08");
      expect(opened).toEqual([
        { agentSessionId: "a", external: { cli: "claude", cwd: "/work/app", sessionId: "a" } },
      ]);
      // A row is read by what it shows; the session's own title is only its tooltip.
      const row = view.props("data-focus-record-open", "claude:a|2026-12-08");
      expect(row["aria-label"]).toBeUndefined();
      expect(row.title).toBe("审批记录 / 后台工作问题排查 的会话");
      expect(view.has("data-focus-record-open", "codeshell:b|2026-12-08")).toBe(false);
      // Why a row does not open is written under it, not hidden in a tooltip.
      const closed = (key: string) =>
        kit.textOf(kit.findByProp(view.container, "data-focus-record-closed", key));
      expect(closed("codeshell:b|2026-12-08")).toContain("会话已经不在了");
      expect(closed("codex:c|2026-12-07")).toContain("这条记录没有会话目录，打不开");
      await view.click("data-focus-back");
      expect(view.has("data-focus-list")).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  test("rename, note, end and reopen carry the revision they saw", async () => {
    const { fake, state } = setup();
    const view = await open(RELEASE);
    try {
      await view.waitForText("这里还没有记录");
      await view.click("data-focus-detail-action", "rename");
      expect(view.props("data-focus-rename-input").value).toBe("0.12 发版");
      await view.type("data-focus-rename-input", " 0.12 正式版 ");
      await view.click("data-focus-rename-save");
      await view.waitFor("the name box to close", () => !view.has("data-focus-rename-input"));
      await view.type("data-focus-note", "Windows 不签名");
      await view.click("data-focus-note-save");
      await view.click("data-focus-detail-action", "close");
      expect(fake.edits).toEqual([
        { op: "rename", item: RELEASE, expectedRevision: 1, title: "0.12 正式版" },
        { op: "note", item: RELEASE, expectedRevision: 1, note: "Windows 不签名" },
        { op: "close", item: RELEASE, expectedRevision: 1 },
      ]);

      state.overview = overview({
        items: [
          kit.focusItem(RELEASE, "0.12 正式版", {
            closed: true,
            revision: 4,
            note: "Windows 不签名",
          }),
        ],
      });
      await fake.changed();
      await view.waitForText("已结束 · 已结束的 Focus 不再接收新记录");
      expect(view.has("data-focus-note-save")).toBe(false);
      expect(fake.reads.filter((query) => query.view === "item")).toHaveLength(2);
      await view.click("data-focus-detail-action", "reopen");
      expect(fake.edits.at(-1)).toEqual({ op: "reopen", item: RELEASE, expectedRevision: 4 });
    } finally {
      await view.unmount();
    }
  });

  test("a rename and a note carry the version their editing started from", async () => {
    const { fake, state } = setup();
    const view = await open(RELEASE);
    try {
      await view.waitForText("这里还没有记录");
      await view.click("data-focus-detail-action", "rename");
      await view.type("data-focus-note", "Windows 不签名");
      // Another window changes this Focus while both edits are open here.
      state.overview = overview({
        items: [kit.focusItem(RELEASE, "0.12 发版", { revision: 2, note: "tag 等我点头" })],
      });
      await fake.changed();
      expect(view.props("data-focus-note").value).toBe("Windows 不签名");
      await view.type("data-focus-rename-input", "0.12 正式版");
      await view.click("data-focus-rename-save");
      await view.click("data-focus-note-save");
      expect(fake.edits).toEqual([
        { op: "rename", item: RELEASE, expectedRevision: 1, title: "0.12 正式版" },
        { op: "note", item: RELEASE, expectedRevision: 1, note: "Windows 不签名" },
      ]);
    } finally {
      await view.unmount();
    }
  });

  test("a saved note leaves no draft; a stale save says so and shows the newest version", async () => {
    const { fake } = setup();
    const view = await open(RELEASE);
    try {
      await view.waitForText("这里还没有记录");
      // Reads from here on never come back: what shows is what the edits brought back.
      fake.read = () => new Promise(() => undefined);
      await view.type("data-focus-note", "Windows 不签名 ");
      fake.edit = async () => ({
        status: "saved",
        item: kit.focusItem(RELEASE, "0.12 发版", { note: "Windows 不签名", revision: 2 }),
      });
      await view.click("data-focus-note-save");
      expect(view.props("data-focus-note").value).toBe("Windows 不签名");
      expect(view.has("data-focus-note-save")).toBe(false);

      await view.type("data-focus-note", "我写的");
      fake.edit = async () => ({
        status: "stale",
        item: kit.focusItem(RELEASE, "0.12 发版", { note: "别处写的", revision: 3 }),
      });
      await view.click("data-focus-note-save");
      await view.waitForText("这个 Focus 刚被改过，已显示最新内容，请再试一次");
      expect(view.props("data-focus-note").value).toBe("别处写的");
      expect(view.has("data-focus-note-save")).toBe(false);

      await view.click("data-focus-detail-action", "rename");
      await view.type("data-focus-rename-input", "新名字");
      fake.edit = async () => ({
        status: "stale",
        item: kit.focusItem(RELEASE, "别处改的名字", { note: "别处写的", revision: 4 }),
      });
      await view.click("data-focus-rename-save");
      expect(view.has("data-focus-rename-input")).toBe(false);
      expect(view.text()).toContain("别处改的名字");
      expect(fake.edits).toEqual([
        { op: "note", item: RELEASE, expectedRevision: 1, note: "Windows 不签名 " },
        { op: "note", item: RELEASE, expectedRevision: 2, note: "我写的" },
        { op: "rename", item: RELEASE, expectedRevision: 3, title: "新名字" },
      ]);
    } finally {
      await view.unmount();
    }
  });

  test("a change on its way takes no second click", async () => {
    const { fake } = setup();
    let finish: (reply: FocusEditReply) => void = () => undefined;
    fake.edit = () => new Promise((resolve) => (finish = resolve));
    const answer = (reply: FocusEditReply) =>
      act(async () => {
        finish(reply);
        await flushMicrotasks();
      });
    const view = await open(RELEASE);
    try {
      await view.waitForText("这里还没有记录");
      await view.click("data-focus-detail-action", "close");
      expect(view.props("data-focus-detail-action", "close").disabled).toBe(true);
      await view.click("data-focus-detail-action", "close");
      await answer({ status: "saved" });
      expect(view.props("data-focus-detail-action", "close").disabled).toBe(false);

      await view.type("data-focus-note", "Windows 不签名");
      await view.click("data-focus-note-save");
      expect(view.props("data-focus-note-save").disabled).toBe(true);
      // What is typed while the note is on its way would be lost when it lands.
      expect(view.props("data-focus-note").readOnly).toBe(true);
      await view.click("data-focus-note-save");
      await answer({ status: "saved" });

      await view.click("data-focus-detail-action", "more");
      await view.click("data-focus-detail-action", "delete");
      await view.click("data-focus-confirm-yes", "delete");
      expect(view.props("data-focus-confirm-yes", "delete").disabled).toBe(true);
      await view.click("data-focus-confirm-yes", "delete");
      expect(fake.edits.map((edit) => edit.op)).toEqual(["close", "note", "delete"]);
      await answer({ status: "saved" });
      await view.waitFor("the list", () => view.has("data-focus-list"));
    } finally {
      await view.unmount();
    }
  });

  test("merge offers only other open Focuses, confirms, then shows the target; delete goes back", async () => {
    const { fake, state } = setup();
    const view = await open(RELEASE);
    try {
      await view.click("data-focus-detail-action", "more");
      await view.click("data-focus-detail-action", "merge");
      expect(view.has("data-focus-pick", PHONE)).toBe(true);
      expect(view.has("data-focus-pick", RELEASE)).toBe(false);
      expect(view.has("data-focus-pick", OLD)).toBe(false);
      await view.click("data-focus-pick", PHONE);
      expect(view.text()).toContain(
        "把「0.12 发版」合并到「手机 App」？它的记录会移过去，「0.12 发版」会被删除。",
      );
      await view.click("data-focus-confirm-yes", "merge");
      await view.waitFor("the merged-into Focus", () => view.has("data-focus-detail", PHONE));
      expect(fake.edits).toEqual([
        { op: "merge", item: RELEASE, expectedRevision: 1, into: PHONE },
      ]);

      state.overview = overview({ items: [kit.focusItem(PHONE, "手机 App")] });
      await fake.changed();
      await view.click("data-focus-detail-action", "more");
      await view.click("data-focus-detail-action", "delete");
      expect(view.text()).toContain("删除「手机 App」？它的记录会回到「其他」。");
      await view.click("data-focus-confirm-yes", "delete");
      await view.waitFor("the list", () => view.has("data-focus-list"));
      expect(fake.edits.at(-1)).toEqual({ op: "delete", item: PHONE, expectedRevision: 1 });
    } finally {
      await view.unmount();
    }
  });

  test("a row's menu moves, leaves out and deletes; 其他 offers no move to 其他", async () => {
    const { fake, state } = setup();
    state.items.set(RELEASE, {
      item: null,
      days: [{ day: "2026-12-08", records: [record("claude:a", RELEASE, "审批记录")] }],
      more: false,
    });
    state.items.set(null, {
      item: null,
      days: [{ day: "2026-12-08", records: [record("codeshell:z", null, "看 a025 的实现")] }],
      more: false,
    });
    const view = await open(RELEASE);
    const key = "claude:a|2026-12-08";
    try {
      await view.waitForText("审批记录");
      await view.click("data-focus-record-menu", key);
      await view.click("data-focus-record-action", "move");
      expect(view.has("data-focus-pick", RELEASE)).toBe(false);
      await view.click("data-focus-pick", PHONE);
      await view.waitForText("已移到「手机 App」");
      await view.click("data-focus-record-menu", key);
      await view.click("data-focus-record-action", "other");
      await view.waitForText("已移到「其他」");
      await view.click("data-focus-record-menu", key);
      await view.click("data-focus-record-action", "ignore");
      await view.waitForText("这个会话以后不再整理，可以在「最近会话」里恢复计入");
      await view.click("data-focus-record-menu", key);
      await view.click("data-focus-record-action", "drop");
      expect(view.text()).toContain(
        "删除这条记录？这个会话这一天以后有新活动，整理时才会再写一条。",
      );
      await view.click("data-focus-confirm-yes", "drop");
      expect(fake.edits).toEqual([
        { op: "move", session: "claude:a", item: PHONE },
        { op: "move", session: "claude:a", item: null },
        { op: "ignore", session: "claude:a" },
        { op: "drop", session: "claude:a", day: "2026-12-08" },
      ]);

      await view.click("data-focus-back");
      await view.click("data-focus-item", "other");
      await view.waitForText("看 a025 的实现");
      expect(fake.reads.at(-1)).toEqual({ view: "item", item: null, limit: 14 });
      await view.click("data-focus-record-menu", "codeshell:z|2026-12-08");
      expect(view.has("data-focus-record-action", "move")).toBe(true);
      expect(view.has("data-focus-record-action", "other")).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  test("a refused move says why; earlier days load 14 at a time up to 90", async () => {
    const { fake, state } = setup();
    state.items.set(RELEASE, {
      item: null,
      days: [{ day: "2026-12-08", records: [record("claude:a", RELEASE, "审批记录")] }],
      more: true,
    });
    const view = await open(RELEASE);
    try {
      await view.waitForText("审批记录");
      fake.edit = async () => ({ status: "refused", reason: "closed" });
      await view.click("data-focus-record-menu", "claude:a|2026-12-08");
      await view.click("data-focus-record-action", "move");
      await view.click("data-focus-pick", PHONE);
      await view.waitForText("那个 Focus 已经结束，不再接收记录；先重新打开它");
      for (let page = 0; page < 6; page++) await view.click("data-focus-older");
      expect(fake.reads.flatMap((query) => (query.view === "item" ? [query.limit] : []))).toEqual([
        14, 28, 42, 56, 70, 84, 90,
      ]);
      await view.waitForText("更早的记录没有显示");
      expect(view.has("data-focus-older")).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  test("a long name can be read in full wherever it is cut short; a list row is read by what it shows", async () => {
    const LONG = "0.12 发版之后手机端附件上传、审批记录和后台工作显示问题的统一排查与修复";
    const LAST = "排查附件上传失败后重试按钮不出现，以及审批记录在后台工作列表里重复显示的问题";
    const { state } = setup();
    state.overview = overview({
      items: [
        kit.focusItem(RELEASE, LONG, {
          lastAt: NOW,
          sessions: 3,
          last: { text: LAST, source: "claude", day: "2026-12-08" },
        }),
        kit.focusItem(PHONE, "手机 App", { lastAt: NOW - 1 }),
      ],
    });
    const view = await open(PHONE, {});
    try {
      await view.click("data-focus-back");
      const row = kit.findByProp(view.container, "data-focus-item", RELEASE);
      expect(kit.reactPropsOf(row)["aria-label"]).toBeUndefined();
      expect(kit.findByProp(row, "title", LONG)).toBeDefined();
      expect(kit.findByProp(row, "title", LAST)).toBeDefined();

      await view.click("data-focus-item", PHONE);
      await view.click("data-focus-detail-action", "more");
      await view.click("data-focus-detail-action", "merge");
      expect(view.props("data-focus-pick", RELEASE).title).toBe(LONG);

      await view.click("data-focus-picker-cancel");
      await view.click("data-focus-back");
      await view.click("data-focus-item", RELEASE);
      // The open Focus's own name wraps instead of being cut.
      expect(view.props("data-focus-detail-title").className).not.toContain("truncate");
    } finally {
      await view.unmount();
    }
  });

  test("the rename box saves on Enter and closes on Escape, but not while an IME is composing", async () => {
    const { fake } = setup();
    const view = await open(RELEASE);
    const key = (extra: Record<string, unknown>) =>
      act(async () => {
        view.props("data-focus-rename-input").onKeyDown({
          key: "Enter",
          keyCode: 13,
          nativeEvent: { isComposing: false },
          ...extra,
        });
        await flushMicrotasks();
      });
    try {
      await view.click("data-focus-detail-action", "rename");
      await view.type("data-focus-rename-input", "发版 shou");
      await key({ keyCode: 229, nativeEvent: { isComposing: true } });
      await key({ key: "Escape", keyCode: 229 });
      expect(view.has("data-focus-rename-input")).toBe(true);
      expect(fake.edits).toEqual([]);

      await view.type("data-focus-rename-input", "发版收尾");
      await key({});
      expect(fake.edits).toEqual([
        { op: "rename", item: RELEASE, expectedRevision: 1, title: "发版收尾" },
      ]);
      expect(view.has("data-focus-rename-input")).toBe(false);

      await view.click("data-focus-detail-action", "rename");
      await key({ key: "Escape", keyCode: 27 });
      expect(view.has("data-focus-rename-input")).toBe(false);
      expect(fake.edits).toHaveLength(1);
    } finally {
      await view.unmount();
    }
  });

  test("records that could not be read are read again on retry", async () => {
    const { fake, state } = setup();
    state.items.set(RELEASE, {
      item: null,
      days: [{ day: "2026-12-08", records: [record("claude:a", RELEASE, "审批记录排查")] }],
      more: false,
    });
    const read = fake.read;
    let fail = true;
    fake.read = async (query) => {
      if (fail && query.view === "item") throw new Error("Focus log is busy");
      return read(query);
    };
    const view = await open(RELEASE);
    try {
      await view.waitFor("the retry", () => view.has("data-focus-reload", "item"));
      expect(view.text()).toContain("读不到记录");
      expect(view.text()).not.toContain("Focus log is busy");
      fail = false;
      await view.click("data-focus-reload", "item");
      await view.waitForText("审批记录排查");
      expect(view.has("data-focus-reload")).toBe(false);
      expect(fake.reads.filter((query) => query.view === "item")).toHaveLength(2);
    } finally {
      await view.unmount();
    }
  });

  test("a Focus merged or deleted elsewhere goes back to the list", async () => {
    const { fake, state } = setup();
    const view = await open(RELEASE);
    try {
      state.overview = overview({ items: [kit.focusItem(PHONE, "手机 App")] });
      await fake.changed();
      await view.waitFor("the list", () => view.has("data-focus-list"));
      expect(view.has("data-focus-detail")).toBe(false);
    } finally {
      await view.unmount();
    }
  });
});
