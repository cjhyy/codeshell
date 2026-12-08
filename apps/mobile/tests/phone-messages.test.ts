import { expect, test } from "bun:test";
import { readAskQuestions } from "../src/ask-question";
import { phoneAutoResolveText, phoneTranslate, type PhoneTranslate } from "../src/phone-messages";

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
