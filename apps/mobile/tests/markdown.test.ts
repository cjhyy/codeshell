import { expect, test } from "bun:test";
import { parsePhoneMarkdown, phoneMarkdownLink } from "../src/markdown";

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

test("only explicit workspace file links are eligible, including literal spaces and line numbers", async () => {
  const { workspaceFileLink, messageFileLinks } = await import("@cjhyy/code-shell-core/session-v2");
  const text =
    "普通 TODO.md:1 [行](目录/新 文件.ts:35) [文档](<文 档.md>) [PR](https://example.test/pr) " +
    "`[示例](private.md)` ![图](file.md)\n\n```\n[例](TODO.md)\n```";
  const { root } = parsePhoneMarkdown(text, true);
  expect(
    root.children[0].children.filter((part) => part.type === "link").map((part) => part.url),
  ).toEqual(["目录/新 文件.ts:35", "文 档.md", "https://example.test/pr"]);
  expect([...messageFileLinks(text)].map((entry) => entry.target)).toEqual([
    "目录/新 文件.ts:35",
    "文 档.md",
  ]);
  expect(workspaceFileLink("./目录/新%20文件.ts:35")).toEqual({
    path: "./目录/新 文件.ts",
    line: 35,
  });
  expect(workspaceFileLink("C:/repo/TODO.md#L4")?.line).toBe(4);
  for (const target of [
    "file:///private.md",
    "https://invalid/TODO.md",
    "//server/file.md",
    "foo%2fabc.md",
    "../test.md",
    "%2e%2e/test.md",
    "TODO.md:0",
    "x.png",
    "bad%zz.md",
  ])
    expect(workspaceFileLink(target)).toBeUndefined();
});
