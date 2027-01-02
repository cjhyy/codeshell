import { expect, test } from "bun:test";
import { chatReplyExcerpt, teamMessagePreview } from "./chat-preview.js";

test("previews wrap long group messages without splitting a Unicode code point", () => {
  const short = "测".repeat(199) + "📎";
  expect(teamMessagePreview(short, false)).toBeUndefined();
  expect(teamMessagePreview(short + "原文", false)).toBe(short + "…");
  expect(teamMessagePreview("1\n2\n3\n4", false)).toBe("1\n2\n3…");
  expect(teamMessagePreview("1\n2\n3\n4", true)).toBeUndefined();
  expect(teamMessagePreview("😀".repeat(430), true)).toBe("😀".repeat(420) + "…");
});

test("only simplify formatting in a reply preview", () => {
  const text = "## **上线建议**\n- 暂缓\n- 原因\n\n检查\n\n需要复查";
  expect(teamMessagePreview(text, true)).toBe("上线建议\n• 暂缓\n• 原因\n\n检查…");
  expect(teamMessagePreview(text, false)).toBe("## **上线建议**\n- 暂缓\n- 原因…");
  expect(chatReplyExcerpt("**Done.**\n\nReviewed.")).toBe("Done. Reviewed.");
  expect(chatReplyExcerpt("a".repeat(159) + "😀")).toBe("a".repeat(159));
  expect(chatReplyExcerpt("Use `**/*.ts` in this_project_name")).toBe(
    "Use `**/*.ts` in this_project_name",
  );
});
