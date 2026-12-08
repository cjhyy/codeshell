import { expect, test } from "bun:test";
import { phoneAutoResolveText, phoneTranslate, type PhoneTranslate } from "../src/phone-messages";
import { composerBottomPadding, keyboardOverlap } from "../src/keyboard-layout";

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
