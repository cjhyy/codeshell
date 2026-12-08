import { describe, expect, test } from "bun:test";
import { TASK_INBOX_GROUPS, taskInboxGroup } from "./task-inbox-groups";

describe("task inbox groups", () => {
  test("interrupted work is its own group, not something waiting for the user", () => {
    expect(TASK_INBOX_GROUPS).toEqual(["waiting", "running", "failed", "interrupted", "done"]);
    expect(taskInboxGroup("interrupted")).toBe("interrupted");
    expect(taskInboxGroup("waiting")).toBe("waiting");
    expect(taskInboxGroup("paused")).toBe("waiting");
    expect(taskInboxGroup("queued")).toBe("running");
    expect(taskInboxGroup("running")).toBe("running");
    expect(taskInboxGroup("failed")).toBe("failed");
    expect(taskInboxGroup("done")).toBe("done");
    expect(taskInboxGroup("cancelled")).toBe("done");
  });
});
