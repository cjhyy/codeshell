import { describe, test, expect } from "bun:test";
import { lexer } from "marked";
import { renderSessionMarkdown } from "./export-md.js";

test("standalone tool results use the same inline and sidecar rendering as message blocks", () => {
  const long = "output".repeat(500);
  const rendered = renderSessionMarkdown(
    "fixture",
    [
      {
        type: "tool_result",
        data: { toolCallId: "call-1", toolName: "Read", result: "visible output" },
      },
      { type: "tool_result", data: { toolCallId: "call-2", toolName: "Edit", error: "not found" } },
      { type: "tool_result", data: { toolCallId: "call-3", toolName: "Read", result: long } },
    ],
    "/x",
  );
  expect(rendered.md).toContain("visible output");
  expect(rendered.md).toContain("call-1");
  expect(rendered.md).toContain("not found");
  expect(rendered.sidecars.map((item) => item.content)).toEqual([long]);
});

function exportItems(content: unknown[]): string {
  return renderSessionMarkdown(
    "fixture",
    [{ type: "message", data: { role: "user", content } }],
    "/x",
  ).md;
}

function codeBlocks(md: string): string[] {
  const out: string[] = [];
  const walk = (tokens: ReturnType<typeof lexer>): void => {
    for (const token of tokens) {
      if (token.type === "code") out.push(token.text);
      const nested = (token as { tokens?: ReturnType<typeof lexer> }).tokens;
      if (nested) walk(nested);
    }
  };
  walk(lexer(md));
  return out;
}

// Regression (audit R2-03): tool bodies were wrapped in a fixed ``` fence, so a
// tool result that itself contained a ``` line closed the export's code block
// early and its `# heading` became a heading of the exported document.
describe("renderSessionMarkdown code fences", () => {
  const body = "before\n```\n# literal tool output\n````\nafter";

  test("keeps a tool result containing backtick fences in one code block", () => {
    const md = exportItems([{ type: "tool_result", tool_use_id: "call-1", content: body }]);
    expect(lexer(md).some((t) => t.type === "heading" && t.text === "literal tool output")).toBe(
      false,
    );
    expect(codeBlocks(md)).toEqual([body]);
  });

  test("keeps reasoning containing backtick fences in one code block", () => {
    const md = exportItems([{ type: "reasoning", reasoningContent: body }]);
    expect(codeBlocks(md)).toEqual([body]);
  });

  test("keeps a truncated long tool result preview in one code block", () => {
    const long = `${body}\n${"x".repeat(3_000)}`;
    const rendered = renderSessionMarkdown(
      "fixture",
      [
        {
          type: "message",
          data: { role: "user", content: [{ type: "tool_result", content: long }] },
        },
      ],
      "/x",
    );
    const blocks = codeBlocks(rendered.md);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.startsWith(body)).toBe(true);
    expect(rendered.sidecars[0]!.content).toBe(long);
  });

  test("uses one portable filename for a tool identifier with punctuation", () => {
    const content = [{ type: "tool_result", tool_use_id: "part/a:b", content: "x".repeat(3000) }];
    const { md, sidecars } = renderSessionMarkdown(
      "fixture",
      [{ type: "message", data: { role: "user", content } }],
      "/x",
    );
    expect(md).toContain("(./session-fixture-attachments/t1-i1-part_a_b.txt)");
    expect(sidecars[0]?.path.endsWith("t1-i1-part_a_b.txt")).toBe(true);
  });

  test("still uses a plain triple-backtick fence for ordinary output", () => {
    const md = exportItems([{ type: "tool_result", tool_use_id: "call-1", content: "a\nb" }]);
    expect(md).toContain("```\na\nb\n```");
    expect(codeBlocks(md)).toEqual(["a\nb"]);
  });
});

describe("renderSessionMarkdown engine context", () => {
  test("ledger and hook-reminder events are not exported as turns", () => {
    const { md } = renderSessionMarkdown(
      "fixture",
      [
        { type: "message", data: { role: "user", content: "real question" } },
        {
          type: "message",
          data: {
            role: "user",
            injected: true,
            content: "<system-reminder>MEMORY INDEX</system-reminder>",
            contextLedger: { kind: "snapshot", state: "{}" },
          },
        },
        {
          type: "message",
          data: {
            role: "user",
            injected: true,
            content: "<system-reminder>HOOK RULES</system-reminder>",
            hookReminder: { sessionStart: ["HOOK RULES"] },
          },
        },
        { type: "message", data: { role: "assistant", content: "real answer" } },
      ],
      "/x",
    );
    expect(md).toContain("## turn 1 · user");
    expect(md).toContain("## turn 2 · assistant");
    expect(md).not.toContain("turn 3");
    expect(md).not.toContain("MEMORY INDEX");
    expect(md).not.toContain("HOOK RULES");
  });
});
