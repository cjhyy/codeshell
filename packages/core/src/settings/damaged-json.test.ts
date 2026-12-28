import { describe, expect, test } from "bun:test";
import { readDamagedJson } from "./damaged-json.js";

const lines = (...text: string[]) => text.join("\n");

describe("readDamagedJson", () => {
  test("keeps every other setting and says where the mistake is", () => {
    const text = lines(
      "{",
      '  "output": { "format": "json" },',
      '  "sandbox": { "mode": "auto" "network": "deny" },',
      '  "disabledSkills": ["one", two, "three"],',
      '  "env": { "A": "1", "B": },',
      '  "autoUpdates": false',
      "}",
    );
    expect(readDamagedJson(text)).toEqual({
      data: {
        output: { format: "json" },
        disabledSkills: ["one", "three"],
        autoUpdates: false,
      },
      at: { line: 3, column: 24 },
      cutOff: false,
    });
  });

  test("keeps the whole rules of a damaged permissions section", () => {
    const text = lines(
      "{",
      '  "permissions": {',
      '    "defaultMode": "plan",',
      '    "rules": [',
      '      { "tool": "Write", "decision": "deny" },',
      '      { "tool": "Edit", "decision": "deny", },',
      '      { "tool": "Read", "decision": "ask" }',
      "    ]",
      "  }",
      "}",
    );
    expect(readDamagedJson(text)).toEqual({
      data: {
        permissions: {
          defaultMode: "plan",
          rules: [
            { tool: "Write", decision: "deny" },
            { tool: "Read", decision: "ask" },
          ],
        },
      },
      at: { line: 6, column: 43 },
      cutOff: false,
    });
  });

  test.each([
    ["a comma too many at the end", '{"a": 1,}', { a: 1 }, 8],
    ["a comma too many at the start", '{,"a": 1}', { a: 1 }, 2],
    ["a missing comma", '{"a": 1 "b": 2, "c": 3}', { c: 3 }, 7],
    ["a missing colon", '{"a" 1, "b": 2}', { b: 2 }, 6],
    ["a missing value", '{"a": , "b": 2}', { b: 2 }, 7],
    ["a name without quotes", '{a: 1, "b": 2}', { b: 2 }, 2],
    ["a comment", '{"a": 1, // two\n"b": 2}', { a: 1 }, 10],
    ["the wrong closing bracket", '{"a": [1, 2}, "b": 2}', { a: [1, 2], b: 2 }, 12],
    ["text after the object", '{"a": 1} {"b": 2}', { a: 1 }, 10],
    ["a list instead of an object", "[1, 2", {}, 1],
  ])("%s", (_name, text, data, column) => {
    expect(readDamagedJson(text)).toEqual({ data, at: { line: 1, column }, cutOff: false });
  });

  test("a string without its closing quote ends with its line", () => {
    const text = lines("{", '  "a": "one,', '  "b": 2,', '  "c": 3', "}");
    expect(readDamagedJson(text)).toEqual({
      data: { c: 3 },
      at: { line: 2, column: 8 },
      cutOff: false,
    });
  });

  test.each([
    ["", 1],
    ["  ", 3],
    ['{"a": 1, "b": {"c": 2', 22],
    ['{"a": 1, "b": "x', 15],
    ['{"a": 1', 8],
  ])("text that ends too early: %j", (text, column) => {
    const read = readDamagedJson(text);
    expect(read).toMatchObject({ at: { line: 1, column }, cutOff: true });
    expect(read.data).toEqual(text.includes("a") ? { a: 1 } : {});
  });

  test("a deeply nested mistake is found without following it forever", () => {
    const text = `{"a": ${"[".repeat(200_000)}, "b": 2}`;
    expect(readDamagedJson(text)).toMatchObject({ data: {}, cutOff: true });
  });
});
