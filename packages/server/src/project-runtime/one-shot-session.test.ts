import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { SessionManager } from "@cjhyy/code-shell-core";
import { seedSandboxForkSession } from "./one-shot-session.js";

test("the sandbox opens a fresh Session with only the reviewed context transfer", async () => {
  const root = await mkdtemp(join(tmpdir(), "cs-one-shot-session-"));
  const fork = {
    ref: "refs/heads/topic",
    commit: "a".repeat(40),
    sourceRange: { sessionId: "desktop", fromEventId: "start", toEventId: "end" },
    sourceEventCount: 2,
  };
  try {
    seedSandboxForkSession(root, root, "sandbox", "fixture", "Reviewed handoff", fork);
    const { transcript } = new SessionManager(root).resume("sandbox");
    expect(transcript.getEvents().map((event) => event.type)).toEqual([
      "session_meta",
      "context_transfer",
    ]);
    expect(transcript.getEvents().at(-1)?.data).toMatchObject({
      summary: "Reviewed handoff",
      sourceRange: fork.sourceRange,
      sourceEventCount: 2,
      summaryVersion: 1,
    });
    expect(transcript.toMessages()).toHaveLength(1);
    expect(String(transcript.toMessages()[0]?.content)).toContain("Reviewed handoff");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
