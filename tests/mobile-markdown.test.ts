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

test("Chinese reply labels and tool names render as bold text and inline code inside lists", () => {
  const { root } = parsePhoneMarkdown(
    "**工具列表：** 模型可以看到工具。\n\n" +
      "- **屏蔽了哪些：** 包括 `run_script` 和 `kill_app`。\n" +
      "- **返回结果：** `tool-not-offered`。",
  );
  expect(root.children[0]).toMatchObject({
    type: "paragraph",
    children: [
      { type: "strong", children: [{ type: "text", value: "工具列表：" }] },
      { type: "text", value: " 模型可以看到工具。" },
    ],
  });
  expect(root.children[1]).toMatchObject({
    type: "list",
    children: [
      {
        type: "listItem",
        children: [
          {
            type: "paragraph",
            children: [
              { type: "strong" },
              { type: "text" },
              { type: "inlineCode", value: "run_script" },
              { type: "text" },
              { type: "inlineCode", value: "kill_app" },
              { type: "text" },
            ],
          },
        ],
      },
      { type: "listItem" },
    ],
  });
});
