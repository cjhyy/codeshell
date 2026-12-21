import { workbenchMessages } from "../src/phone-workbench-messages";
import { mimiDeliveryNote } from "../src/mimi-conversation";
import { activityLabel } from "../src/work-activity";
import { changedFileTitle } from "../src/work-turns";
import { contextSize } from "../src/model-options";
import { expect, test } from "bun:test";
import {
  knownByteSize,
  PHONE_IMAGE_ATTEMPTS,
  PHONE_IMAGE_LONG_EDGE,
  PHONE_IMAGE_TARGET_BYTES,
  phoneImageResize,
  phoneImageSizeProblem,
  phoneImageVerdict,
} from "../src/image-compression";
import { readAskQuestions } from "../src/ask-question";
import { phoneAutoResolveText, phoneTranslate, type PhoneTranslate } from "../src/phone-messages";
import { composerBottomPadding, keyboardOverlap, menuPosition } from "../src/keyboard-layout";
import { cliCreateProblem, cliKindNames } from "../src/cli-room-create";
import {
  MIMI_DEFAULT_AVATAR,
  mimiAvatarFor,
  mimiTurnStarts,
  readMimiAppearance,
} from "../src/mimi-avatar";

const translate =
  (language: "zh" | "en"): PhoneTranslate =>
  (key, args) =>
    phoneTranslate(language, key, args);

test("question countdowns follow the phone language", () => {
  expect(phoneAutoResolveText(translate("en"), 61_500, "Ship it")).toBe(
    "Chooses “Ship it” in 1:02 unless you answer",
  );
  expect(phoneAutoResolveText(translate("en"), 400, undefined)).toBe(
    "Skips in 0:01 unless you answer",
  );
  expect(phoneAutoResolveText(translate("zh"), 61_500, "发布")).toBe(
    "1:02 后未回答将自动选择「发布」",
  );
  expect(phoneAutoResolveText(translate("zh"), 400, undefined)).toBe("0:01 后未回答将自动跳过");
});

test("a recommended answer is inserted literally", () => {
  expect(phoneAutoResolveText(translate("en"), 1_000, "{time}")).toBe(
    "Chooses “{time}” in 0:01 unless you answer",
  );
});

// Keyboard layout math (kept here because the mobile test shards are full).
test("keyboard overlap is measured in window coordinates, including space above the view", () => {
  // A chat pane that starts 150pt down the window (safe area + header) and ends at 760.
  expect(keyboardOverlap({ windowY: 150, height: 610, keyboardScreenY: 500 })).toBe(260);
  // RN's parent-relative frame.y (say 40) would have under-counted by the 110pt above it.
  expect(keyboardOverlap({ windowY: 40, height: 610, keyboardScreenY: 500 })).toBe(150);
  // The keyboard top is below the view: nothing to avoid.
  expect(keyboardOverlap({ windowY: 150, height: 300, keyboardScreenY: 500 })).toBe(0);
  // No keyboard, or iOS cross-fade transitions reporting screenY 0.
  expect(keyboardOverlap({ windowY: 150, height: 610, keyboardScreenY: undefined })).toBe(0);
  expect(keyboardOverlap({ windowY: 150, height: 610, keyboardScreenY: 0 })).toBe(0);
  expect(keyboardOverlap({ windowY: Number.NaN, height: 610, keyboardScreenY: 500 })).toBe(0);
});

test("the composer drops the home-indicator inset while the keyboard covers it", () => {
  expect(composerBottomPadding(34, false)).toBe(34);
  expect(composerBottomPadding(34, true)).toBe(8);
  expect(composerBottomPadding(0, false)).toBe(8);
});

const MiB = 1024 * 1024;

test("photos shrink to the long edge from decoded dimensions, keeping the aspect ratio", () => {
  expect(PHONE_IMAGE_LONG_EDGE).toBeGreaterThanOrEqual(2048);
  expect(PHONE_IMAGE_LONG_EDGE).toBeLessThanOrEqual(3072);
  expect(phoneImageResize(8064, 6048, 2560)).toEqual({ width: 2560 });
  expect(phoneImageResize(3024, 4032, 2560)).toEqual({ height: 2560 });
  expect(phoneImageResize(2560, 2560, 2560)).toBeUndefined();
  expect(phoneImageResize(1290, 2796, 2560)).toEqual({ height: 2560 });
  expect(phoneImageResize(800, 600, 2560)).toBeUndefined();
  expect(phoneImageResize(0, 0, 2560)).toBeUndefined();
});

test("attempts get strictly cheaper and the target leaves headroom under the server limit", () => {
  expect(PHONE_IMAGE_ATTEMPTS[0]).toEqual({ longEdge: PHONE_IMAGE_LONG_EDGE, quality: 0.8 });
  for (let i = 1; i < PHONE_IMAGE_ATTEMPTS.length; i++) {
    const previous = PHONE_IMAGE_ATTEMPTS[i - 1]!;
    const current = PHONE_IMAGE_ATTEMPTS[i]!;
    expect(current.longEdge).toBeLessThanOrEqual(previous.longEdge);
    expect(current.quality).toBeLessThan(previous.quality);
  }
  expect(PHONE_IMAGE_TARGET_BYTES).toBeLessThan(10 * MiB);
});

test("a byte size of zero falls back to the next known size", () => {
  expect(knownByteSize(0, undefined, 4_000)).toBe(4_000);
  expect(knownByteSize(null, Number.NaN, -1, 12)).toBe(12);
  expect(knownByteSize(3, 9)).toBe(3);
  expect(knownByteSize(0, null, undefined)).toBe(0);
});

test("compression retries until the target, then keeps anything the server accepts", () => {
  const options = { attempts: 3, targetBytes: 5 * MiB, maxBytes: 10 * MiB };
  expect(phoneImageVerdict(2 * MiB, 0, options)).toBe("accept");
  expect(phoneImageVerdict(6 * MiB, 0, options)).toBe("retry");
  expect(phoneImageVerdict(6 * MiB, 1, options)).toBe("retry");
  expect(phoneImageVerdict(6 * MiB, 2, options)).toBe("accept");
  expect(phoneImageVerdict(11 * MiB, 2, options)).toBe("tooLarge");
  expect(phoneImageVerdict(0, 0, options)).toBe("empty");
});

test("empty and oversized images are separate problems with separate messages", () => {
  expect(phoneImageSizeProblem(0, 10 * MiB)).toBe("empty");
  expect(phoneImageSizeProblem(10 * MiB + 1, 10 * MiB)).toBe("tooLarge");
  expect(phoneImageSizeProblem(10 * MiB, 10 * MiB)).toBeUndefined();
  for (const language of ["zh", "en"] as const) {
    const t = translate(language);
    expect(t("imageEmpty")).not.toBe(t("imageTooLarge"));
    expect(t("imageEmpty")).not.toContain("10 MB");
    expect(t("imageTooLarge")).toContain("10 MB");
  }
});

test("observed AskUserQuestion cards read questions and options from the tool input", () => {
  expect(
    readAskQuestions({
      questions: [
        {
          question: " Which database? ",
          header: "DB",
          multiSelect: true,
          options: [
            { label: "Postgres", description: "default" },
            { label: "SQLite" },
            "MySQL",
            {},
          ],
        },
        { question: "" },
        null,
      ],
    }),
  ).toEqual([
    {
      question: "Which database?",
      header: "DB",
      multiSelect: true,
      options: [
        { label: "Postgres", description: "default" },
        { label: "SQLite" },
        { label: "MySQL" },
      ],
    },
  ]);
  // No readable question → the generic tool row is used instead.
  expect(readAskQuestions(undefined)).toEqual([]);
  expect(readAskQuestions({ questions: "nope" })).toEqual([]);
});

test("the observed-question hint is translated in both phone languages", () => {
  for (const language of ["zh", "en"] as const) {
    const t = translate(language);
    expect(t("answerInTerminal")).not.toBe(t("answerInTerminalThenTakeOver"));
    expect(t("answerInTerminalThenTakeOver")).toContain(t("takeover"));
  }
});

// New computer-hosted CLI session panel (kept here because the mobile test shards are full).
test("the new CLI session panel names the first reason it cannot start", () => {
  const ready = {
    online: true,
    supported: true,
    projectPath: "/repo",
    probe: { available: true },
  };
  expect(cliCreateProblem(translate("zh"), ready)).toBeUndefined();
  expect(cliCreateProblem(translate("zh"), { ...ready, probe: null })).toBeUndefined();
  expect(cliCreateProblem(translate("en"), { ...ready, online: false, supported: false })).toBe(
    "Reconnect to the computer to start a session.",
  );
  expect(cliCreateProblem(translate("zh"), { ...ready, supported: false })).toBe(
    "请更新电脑端 CodeShell 后再从手机新建会话。",
  );
  expect(cliCreateProblem(translate("en"), { ...ready, projectPath: undefined })).toBe(
    "Select a project to start a session.",
  );
  expect(
    cliCreateProblem(translate("zh"), {
      ...ready,
      probe: { available: false, reason: "codex 未安装" },
    }),
  ).toBe("codex 未安装");
  expect(cliCreateProblem(translate("en"), { ...ready, probe: { available: false } })).toBe(
    "The runtime on the computer is unavailable.",
  );
  expect(translate("en")("startingCli", { name: cliKindNames.codex })).toBe("Starting Codex…");
  expect(translate("zh")("startingCli", { name: cliKindNames["claude-code"] })).toBe(
    "正在启动 Claude Code…",
  );
});

test("Mimi's appearance is read from the workbench reply, absent on older desktops", () => {
  expect(readMimiAppearance({ sessionId: "pet-1", appearance: "shiro-sprite" })).toBe(
    "shiro-sprite",
  );
  expect(readMimiAppearance({ sessionId: "pet-1" })).toBeUndefined();
  expect(readMimiAppearance({ sessionId: "pet-1", appearance: "" })).toBeUndefined();
  expect(readMimiAppearance({ sessionId: "pet-1", appearance: 3 })).toBeUndefined();
  expect(readMimiAppearance(null)).toBeUndefined();
  expect(readMimiAppearance("mimi-sprite")).toBeUndefined();
});

test("each desktop character maps to its bundled avatar, anything else to the default", () => {
  expect(mimiAvatarFor("mimi-sprite")).toBe("mimi");
  expect(mimiAvatarFor("shiro-sprite")).toBe("shiro");
  expect(mimiAvatarFor("maki-sprite")).toBe("maki");
  expect(MIMI_DEFAULT_AVATAR).toBe("mimi");
  for (const unknown of [undefined, null, "", "future-sprite", "toString", "__proto__", 1])
    expect(mimiAvatarFor(unknown)).toBe(MIMI_DEFAULT_AVATAR);
});

test("Mimi's avatar heads each of her turns, not every row inside one", () => {
  const rows = [
    { id: "a", kind: "tool_group" },
    { id: "b", kind: "assistant" },
    { id: "u1", kind: "user" },
    { id: "s", kind: "system" },
    { id: "c", kind: "assistant" },
    { id: "d", kind: "tool" },
    { id: "u2", kind: "user" },
    { id: "u3", kind: "user" },
    { id: "e", kind: "tool_records" },
  ];
  expect([...mimiTurnStarts(rows)]).toEqual(["a", "c", "e"]);
  expect(mimiTurnStarts([]).size).toBe(0);
});

test("plus menu keeps a safe margin and scrolls above a raised composer", () => {
  const insets = { left: 16, right: 20, top: 48 };
  const menu = menuPosition(287, 202, 320, 400, insets);
  expect(menu.left + menu.width).toBe(290);
  expect(menu.bottom).toBe(206);
  expect(400 - menu.bottom - menu.maxHeight).toBe(58);
  expect(menuPosition(0, 644, 390, 844, insets).left).toBe(26);
});

test("workbench translations preserve interpolation slots and literal project names", () => {
  const slots = (value: string) => [...value.matchAll(/{(\w+)}/g)].map((m) => m[1]).sort();
  const invalid = Object.entries(workbenchMessages).filter(
    ([, [zh, en]]) =>
      !zh.trim() || !en.trim() || JSON.stringify(slots(zh)) !== JSON.stringify(slots(en)),
  );
  expect(invalid).toEqual([]);
  const name = "项目 {name} $&";
  expect(translate("en")("projectNewSession", { name })).toBe("New session in 项目 {name} $&");
  expect(translate("zh")("projectNewSession", { name })).toBe("在项目 {name} $&中新建会话");
});

test("local work and delivery diagnostics translate structured states only", () => {
  const en = translate("en");
  expect(activityLabel({ live: true, status: "active" }, en)).toBe("Running");
  expect(mimiDeliveryNote({ channel: "自定义 {channel}", state: "sent" }, en).text).toBe(
    "Sent to 自定义 {channel}",
  );
  expect(mimiDeliveryNote({ channel: "wechat", state: "sent" }, en).text).toBe("Sent to WeChat");
  expect(changedFileTitle({ status: "modified", path: "报告.ts", added: 1, removed: 0 }, en)).toBe(
    "Modified 报告.ts",
  );
  expect(contextSize(128000, en)).toBe("128K context");
  expect(contextSize(128000, translate("zh"))).toBe("128K 上下文");
});
