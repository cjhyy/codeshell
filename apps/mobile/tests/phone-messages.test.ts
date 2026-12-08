import { expect, test } from "bun:test";
import { phoneAutoResolveText, phoneTranslate, type PhoneTranslate } from "../src/phone-messages";
import { unsettledMimiInputs, type MimiPendingInput } from "../src/mimi-activity";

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

test("Mimi's page keeps the phone's own echo until her Session shows that input", () => {
  const pending: MimiPendingInput[] = [
    { clientMessageId: "mobile-a", text: "first", state: "delivered" },
    { clientMessageId: "mobile-b", text: "second", state: "sending" },
  ];
  expect(unsettledMimiInputs(pending, [])).toEqual(pending);
  expect(
    unsettledMimiInputs(pending, [
      { kind: "user", clientMessageId: "mobile-a" },
      { kind: "assistant", clientMessageId: "mobile-b" },
    ]),
  ).toEqual([pending[1]!]);
});
