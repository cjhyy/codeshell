import { expect, test } from "bun:test";
import { markdownToPlainText } from "./plain-text.js";

test("renders structured Markdown and retains URLs and source code in chat", () => {
  const source = [
    "# 进度",
    "",
    "> **完成**，请看 [文档](https://example.test/a_(b))。",
    "",
    "- __苹果__",
    "- ~~梨~~",
    "",
    "4. 下一步",
    "",
    "|列 A|列 B|",
    "|---|---|",
    "|*x*|y|",
    "",
    "![附件](https://example.test/media.png)",
    "",
    "~~~js",
    "const keep = '**示例**';",
    "",
    "",
    "",
    "  # code",
    "~~~",
  ].join("\n");
  expect(markdownToPlainText(source)).toBe(
    [
      "进度",
      "",
      "完成，请看 文档 https://example.test/a_(b)。",
      "",
      "· 苹果",
      "· 梨",
      "",
      "4. 下一步",
      "",
      "列 A  列 B",
      "x  y",
      "",
      "附件 https://example.test/media.png",
      "",
      "const keep = '**示例**';",
      "",
      "",
      "",
      "  # code",
    ].join("\n"),
  );
});

test("a code block with a long gap keeps it and does not take long", () => {
  const code = `a${"\n".repeat(200_000)}b`;
  const started = performance.now();
  expect(markdownToPlainText(`\`\`\`\n${code}\n\`\`\``)).toBe(code);
  expect(performance.now() - started).toBeLessThan(1_000);
});

test("preserves literal expressions, already-visible URLs, and ordinary paragraphs", () => {
  const tick = String.fromCharCode(96);
  const code = tick + "**literal**" + tick;
  expect(markdownToPlainText(code + " 使用 file_name_v2.ts 和 4 * 3。")).toBe(
    "**literal** 使用 file_name_v2.ts 和 4 * 3。",
  );
  expect(markdownToPlainText("https://example.test/a_b?x=1&y=2")).toBe(
    "https://example.test/a_b?x=1&y=2",
  );
  expect(markdownToPlainText("正常文本\n下一行")).toBe("正常文本\n下一行");
  expect(markdownToPlainText("---")).toBe("---");
  expect(markdownToPlainText("见上\n\n---\n\n见下")).not.toContain("---");
});
