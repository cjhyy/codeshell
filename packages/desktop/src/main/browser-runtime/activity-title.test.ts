import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import { readBrowserActivityTitle } from "./activity.js";

test("title selection returns only the latest matching title for this Session", async () => {
  const sessionId = randomUUID(),
    directory = join(sessionsRoot(), sessionId);
  await mkdir(directory, { recursive: true });
  try {
    const page = { title: "Guide", url: "https://synthetic.invalid/", thumbnail: "abcd" };
    await writeFile(
      join(directory, "browser-activity.json"),
      JSON.stringify([
        { ...page, toolCallId: "one" },
        { ...page, title: "Instructions", toolCallId: "two" },
        { ...page, title: "", toolCallId: "empty" },
        { ...page, title: "x".repeat(513), toolCallId: "oversized" },
      ]),
    );
    expect(await readBrowserActivityTitle(sessionId, ["one", "two"])).toBe("Instructions");
    expect(await readBrowserActivityTitle(sessionId, ["one"])).toBe("Guide");
    for (const id of ["missing", "empty", "oversized"])
      expect(await readBrowserActivityTitle(sessionId, [id])).toBeNull();
    expect(await readBrowserActivityTitle(randomUUID(), ["one"])).toBeNull();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
