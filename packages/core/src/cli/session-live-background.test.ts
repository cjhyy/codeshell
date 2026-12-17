import { expect, test } from "bun:test";
import { backgroundJobRegistry as jobs } from "../tool-system/builtin/background-jobs.js";
import { observeSessionBackground } from "./session-live-background.js";
test("worker forwards only live background identities, phase and counters", () => {
  const seen: unknown[] = [];
  const stop = observeSessionBackground((value) => seen.push(value));
  try {
    jobs.start("job", "session", "private input");
    jobs.updateProgress("job", {
      phase: "tool",
      lastActivityAt: Date.now(),
      eventCount: 1,
      permissionDenials: 1,
      summary: "private args",
    });
    jobs.finish("job", { status: "completed", finalText: "private result" });
    expect(seen).toMatchObject([
      { sessionId: "session", workId: "job", active: true },
      { workId: "job", phase: "tool", permissionDenials: 1 },
      { workId: "job", active: false },
    ]);
    expect(JSON.stringify(seen)).not.toContain("private");
  } finally {
    stop();
    jobs.reset();
  }
});
