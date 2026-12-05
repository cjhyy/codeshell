import { expect, test } from "bun:test";
import { parsePhoneMarkdown, phoneMarkdownLink } from "../apps/mobile/src/markdown";

test("phone Markdown preserves fenced code, bilingual tables and inline formatting", () => {
  const code = "const line = " + JSON.stringify("中文 and TypeScript ".repeat(16)) + ";";
  const { root, definitions } = parsePhoneMarkdown(
    "# 会话摘要\n\n**工具** 与 `Result`\n\n" +
      "```ts\n" +
      code +
      "\n```\n\n" +
      "| 名称 | Status | 数量 |\n| --- | :---: | ---: |\n| 检查 | Ready | 3 |\n\n" +
      "[说明][manual]\n\n[manual]: https://example.test/docs",
  );
  expect(root.children.map((node) => node.type)).toEqual([
    "heading",
    "paragraph",
    "code",
    "table",
    "paragraph",
    "definition",
  ]);
  expect(root.children[2]).toMatchObject({ lang: "ts", value: code });
  expect(root.children[3]).toMatchObject({ align: [null, "center", "right"] });
  expect(definitions.get("manual")).toBe("https://example.test/docs");
});

test("link taps use explicit web URLs while embedded data and local URLs stay inert", () => {
  expect(phoneMarkdownLink("https://example.test/docs?q=text")).toBe(
    "https://example.test/docs?q=text",
  );
  expect(phoneMarkdownLink("http://example.test/")).toBe("http://example.test/");
  for (const value of [
    "javascript:alert(1)",
    "file:///tmp/test",
    "data:text/html,x",
    "//example.test",
    "https://user:pass@example.test/",
    "https:\n//example.test",
    "https://example.test/\\foo",
  ])
    expect(phoneMarkdownLink(value)).toBeUndefined();
});
