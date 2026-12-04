import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryManager } from "@cjhyy/code-shell-core";
import { ActivityHistoryWorker } from "./activity-history-worker-client.js";

test("the storage worker renders only visible global, bound project and portable profile metadata", async () => {
  const baseDir = mkdtempSync(join(tmpdir(), "codeshell-index-"));
  const projectDir = join(baseDir, "bound-project");
  const profileDir = join(baseDir, "portable-profile");
  const worker = new ActivityHistoryWorker({ sessionsDir: join(baseDir, "sessions") });
  const seed = {
    content: "private memory body",
    type: "feedback",
    description: "metadata only\ncontinued description",
  } as const;
  try {
    new MemoryManager({ baseDir }).save({ ...seed, name: "global item" });
    new MemoryManager({ baseDir: profileDir }).save({ ...seed, name: "profile item" });
    new MemoryManager({ baseDir, projectDir: join(baseDir, "other") }).save({
      ...seed,
      name: "other workspace",
    });
    const project = new MemoryManager({ baseDir, projectDir, scope: "dream" });
    project.save({
      ...seed,
      name: "past trial",
      origin: "auto",
      createdAt: "2000-01-01T00:00:00Z",
    });
    project.save({
      ...seed,
      name: "old read item",
      origin: "auto",
      useCount: 1,
      createdAt: "2000-01-01T00:00:00Z",
    });
    const index = await worker.externalMemoryIndex({ projectDir, profileDir });
    expect(index).toContain("global item");
    expect(index).toContain("profile item");
    expect(index).toContain("old read item");
    expect(index).toContain("metadata only continued description");
    expect(index).toContain('<context-section key="memory">');
    expect(index).not.toContain("private memory body");
    expect(index).not.toContain("other workspace");
    expect(index).not.toContain("past trial");
  } finally {
    try {
      await worker.close();
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  }
});
