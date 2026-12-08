import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, appendFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDelegationBrief } from "../delegation-brief.js";
import { readLatestAssistantText, readLatestWorkContext } from "./latest-result.js";

interface RawEvent {
  role: string;
  content: unknown;
}

function makeSessionDir(events: RawEvent[]): string {
  const dir = mkdtempSync(join(tmpdir(), "pet-disclosure-"));
  const lines = events.map((event, index) =>
    JSON.stringify({
      id: `e${index}`,
      type: "message",
      timestamp: 1000 + index,
      turnNumber: 0,
      data: { role: event.role, content: event.content },
    }),
  );
  writeFileSync(join(dir, "transcript.jsonl"), lines.join("\n") + "\n", "utf-8");
  return dir;
}

describe("readLatestAssistantText", () => {
  test.skipIf(process.platform === "win32")(
    "ignores linked session directories and transcript leaves",
    async () => {
      const actual = makeSessionDir([{ role: "assistant", content: "outside this session" }]);
      const dir = mkdtempSync(join(tmpdir(), "pet-linked-transcript-"));
      try {
        symlinkSync(actual, join(dir, "linked"));
        symlinkSync(join(actual, "transcript.jsonl"), join(dir, "transcript.jsonl"));
        for (const path of [dir, join(dir, "linked")]) {
          expect(await readLatestAssistantText(path, { maxChars: 40 })).toBeNull();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(actual, { recursive: true, force: true });
      }
    },
  );
  test("recent work context excludes injected reminders and system/agent authored user-role inputs", async () => {
    const dir = makeSessionDir([
      { role: "user", content: "Latest real request" },
      { role: "assistant", content: "Latest result" },
    ]);
    for (const data of [
      { role: "user", content: "injected", injected: true },
      { role: "user", content: "system control", authority: "system" },
      { role: "user", content: "agent control", authority: "agent" },
      { role: "tool", content: "tool text" },
      { role: "user", content: [{ type: "tool_result", content: "untrusted tool output" }] },
    ])
      appendFileSync(
        join(dir, "transcript.jsonl"),
        JSON.stringify({ type: "message", data }) + "\n",
      );
    expect(await readLatestWorkContext(dir, { maxChars: 10 })).toMatchObject({
      latestRequest: { text: "Latest rea", truncated: true },
      latestResult: { text: "Latest res", truncated: true },
    });
  });

  test("finds a request pushed out of the default tail by long tool output", async () => {
    const dir = makeSessionDir([{ role: "user", content: "Merge the fix into main" }]);
    const bulky = "x".repeat(64 * 1024);
    // ~1 MiB of output after the request, then an injected reminder and a result.
    for (let index = 0; index < 16; index++)
      appendFileSync(
        join(dir, "transcript.jsonl"),
        JSON.stringify({ type: "tool_result", data: { result: bulky } }) + "\n",
      );
    appendFileSync(
      join(dir, "transcript.jsonl"),
      [
        JSON.stringify({ type: "message", data: { role: "user", content: "bg", injected: true } }),
        JSON.stringify({ type: "message", data: { role: "assistant", content: "Merged." } }),
      ].join("\n") + "\n",
    );
    expect(await readLatestWorkContext(dir, { maxChars: 100 })).toMatchObject({
      latestRequest: { text: "Merge the fix into main" },
      latestResult: { text: "Merged." },
    });
  });

  test("an older delegated request without displayText drops Mimi's brief", async () => {
    const brief = buildDelegationBrief({ origin: "im", channelLabel: "WeChat" });
    const dir = makeSessionDir([
      { role: "user", content: `${brief}\n\nFix the login page` },
      { role: "assistant", content: `${brief} is quoted back` },
    ]);
    expect(await readLatestWorkContext(dir, { maxChars: 12 })).toMatchObject({
      latestRequest: { text: "Fix the logi", truncated: true },
      // Only user requests carry the brief; assistant text is never rewritten.
      latestResult: { text: "[Delegated b", truncated: true },
    });
  });

  test("a user request reads as its displayText when the host recorded one", async () => {
    const dir = makeSessionDir([]);
    writeFileSync(
      join(dir, "transcript.jsonl"),
      JSON.stringify({
        type: "message",
        data: {
          role: "user",
          content: `${buildDelegationBrief({ origin: "desktop" })}\n\nRename billing`,
          displayText: "Rename billing",
        },
      }) + "\n",
    );
    expect((await readLatestWorkContext(dir, { maxChars: 100 })).latestRequest).toMatchObject({
      text: "Rename billing",
      truncated: false,
    });
  });

  test("returns the newest assistant text, skipping a trailing user message", async () => {
    const dir = makeSessionDir([
      { role: "user", content: "first question" },
      { role: "assistant", content: [{ type: "text", text: "the answer" }] },
      { role: "user", content: "thanks, one more thing" },
    ]);

    const result = await readLatestAssistantText(dir, { maxChars: 5000 });

    expect(result).not.toBeNull();
    expect(result?.text).toBe("the answer");
    expect(result?.truncated).toBe(false);
  });

  test("truncates to maxChars and sets truncated: true", async () => {
    const longText = "x".repeat(5000);
    const dir = makeSessionDir([{ role: "assistant", content: longText }]);

    const result = await readLatestAssistantText(dir, { maxChars: 100 });

    expect(result).not.toBeNull();
    expect(result?.text.length).toBe(100);
    expect(result?.truncated).toBe(true);
  });

  test("returns null when there is no assistant message", async () => {
    const dir = makeSessionDir([{ role: "user", content: "hello" }]);

    const result = await readLatestAssistantText(dir, { maxChars: 5000 });

    expect(result).toBeNull();
  });

  test("returns null for a nonexistent directory", async () => {
    const dir = join(tmpdir(), "pet-disclosure-does-not-exist-" + Date.now());

    const result = await readLatestAssistantText(dir, { maxChars: 5000 });

    expect(result).toBeNull();
  });

  test("skips malformed lines and supports plain-string content", async () => {
    const dir = makeSessionDir([{ role: "assistant", content: "plain string answer" }]);
    appendFileSync(join(dir, "transcript.jsonl"), "not-json\n");

    const result = await readLatestAssistantText(dir, { maxChars: 5000 });

    expect(result).not.toBeNull();
    expect(result?.text).toBe("plain string answer");
    expect(result?.truncated).toBe(false);
  });

  test("does not split a surrogate pair when truncating at the boundary", async () => {
    // "😀" is a surrogate pair (2 UTF-16 code units). Placing it so its high
    // surrogate lands exactly at maxChars must drop the whole character, not
    // slice through it and leave a lone unpaired surrogate.
    const prefix = "x".repeat(99);
    const text = prefix + "😀" + "y".repeat(10);
    const dir = makeSessionDir([{ role: "assistant", content: text }]);

    const result = await readLatestAssistantText(dir, { maxChars: 100 });

    expect(result).not.toBeNull();
    expect(result?.truncated).toBe(true);
    expect(result?.text).toBe(prefix);
    expect(/[\uD800-\uDBFF]$/.test(result?.text ?? "")).toBe(false);
  });
});
