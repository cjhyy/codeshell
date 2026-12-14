import { beforeEach, describe, expect, test } from "bun:test";
import { startSessionOnBase } from "./startSessionOnBase";
import { hasDesktopModelChoice } from "./useSessionModelReconcile";
import { loadSessionIndex } from "../transcripts";

class MemoryStorage {
  private data = new Map<string, string>();
  writes: string[] = [];
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.writes.push(key);
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
  clear(): void {
    this.data.clear();
  }
  get length(): number {
    return this.data.size;
  }
  key(i: number): string | null {
    return [...this.data.keys()][i] ?? null;
  }
}

let storage: MemoryStorage;
beforeEach(() => {
  storage = new MemoryStorage();
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
});

describe("DK-25 use directly", () => {
  test("creates an active Session with no digital human and an explicit model", () => {
    const started = startSessionOnBase({
      projectId: "p1",
      title: "Codex",
      modelKey: "codex/gpt-5",
    });
    const entry = loadSessionIndex("p1").sessions.find(
      (session) => session.id === started.sessionId,
    );
    expect(entry?.profileChoice).toEqual({ kind: "none" });
    expect(entry?.workspaceProfile).toBeUndefined();
    expect(loadSessionIndex("p1").activeSessionId).toBe(started.sessionId);
    expect(hasDesktopModelChoice(started.bucket, "codex/gpt-5")).toBe(true);
    // Only the Session index is written; nothing touches a profile store.
    expect(storage.writes.every((key) => !/profile/i.test(key))).toBe(true);
  });

  test("two starts are two independent Sessions", () => {
    const first = startSessionOnBase({ projectId: "p1", title: "A", modelKey: "codex/gpt-5" });
    const second = startSessionOnBase({
      projectId: "p1",
      title: "B",
      modelKey: "claude-code/opus",
    });
    expect(first.sessionId).not.toBe(second.sessionId);
    expect(hasDesktopModelChoice(first.bucket, "codex/gpt-5")).toBe(true);
    expect(hasDesktopModelChoice(second.bucket, "claude-code/opus")).toBe(true);
    expect(hasDesktopModelChoice(first.bucket, "claude-code/opus")).toBe(false);
  });
});
