import { describe, test, expect } from "bun:test";
import {
  extractAskUserOptions,
  recommendedAskAnswer,
} from "./messageMappers";
test("extractAskUserOptions:字符串选项 / 对象 label / optionsOnly", () => {
  expect(extractAskUserOptions({ options: ["A", "B"] })).toEqual({
    options: ["A", "B"],
    optionsOnly: false,
  });
  expect(
    extractAskUserOptions({ options: [{ label: "甲" }, { label: "乙" }], optionsOnly: true }),
  ).toEqual({
    options: ["甲", "乙"],
    optionsOnly: true,
  });
  expect(extractAskUserOptions({ command: "ls" })).toBeUndefined();
  expect(extractAskUserOptions(undefined)).toBeUndefined();
  expect(extractAskUserOptions({ options: [] })).toBeUndefined();
});

describe("recommendedAskAnswer", () => {
  test("returns the recommended label, every recommendation for multi-select, else nothing", () => {
    const options = [
      { label: "A", recommended: true },
      { label: "B" },
      { label: "C", recommended: true },
    ];
    expect(recommendedAskAnswer({ options })).toBe("A");
    expect(recommendedAskAnswer({ options, multiSelect: true })).toBe("A, C");
    expect(recommendedAskAnswer({ options: [{ label: "B" }] })).toBeUndefined();
    expect(recommendedAskAnswer({ options: [{ label: "A", recommended: "yes" }] })).toBeUndefined();
    expect(recommendedAskAnswer(undefined)).toBeUndefined();
  });
});
