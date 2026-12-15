import { beforeEach, describe, expect, test } from "bun:test";
import { startOnBaseFromApp, startSessionOnBase } from "./startSessionOnBase";
import { hasDesktopModelChoice } from "./useSessionModelReconcile";
import { loadSessionIndex, type SessionIndex } from "../transcripts";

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

describe("App onStartWithBase wiring", () => {
  test("starts one Session, wires every App projection and writes no profile", () => {
    const events: unknown[] = [];
    const ipc: string[] = [];
    let projected: SessionIndex | undefined;
    // Any preload call would be a profile/IPC write; the handler must make none.
    const previousWindow = (globalThis as { window?: unknown }).window;
    Object.assign(globalThis, {
      window: {
        localStorage: storage,
        codeshell: new Proxy({}, { get: (_t, name) => () => ipc.push(String(name)) }),
      },
    });
    const id = startOnBaseFromApp(
      {
        projectId: "p1",
        bucketSegment: (projectId) => `seg:${projectId}`,
        markLocallyCreated: (sessionId) => events.push(["local", sessionId]),
        activate: (bucket) => events.push(["activate", bucket]),
        setModelOverride: (bucket, key) => events.push(["model", bucket, key]),
        setSessionIndex: (segment, index) => {
          events.push(["index", segment, index.activeSessionId]);
          projected = index;
        },
        notify: (label) => events.push(["toast", label]),
        showChat: () => events.push(["chat"]),
      },
      { base: { label: "Codex" }, modelKey: "codex/gpt-5" },
    );
    expect(id).toBeString();
    const bucket = (events[1] as string[])[1];
    expect(events).toEqual([
      ["local", id],
      ["activate", bucket],
      ["model", bucket, "codex/gpt-5"],
      ["index", "seg:p1", id],
      ["toast", "Codex"],
      ["chat"],
    ]);
    // The index the App projects is the created one: no digital human, no profile name.
    const row = projected?.sessions.find((session) => session.id === id);
    expect(row?.profileChoice).toEqual({ kind: "none" });
    expect(row?.workspaceProfile).toBeUndefined();
    expect(ipc).toEqual([]);
    expect(storage.writes.every((key) => !/profile/i.test(key))).toBe(true);
    Object.assign(globalThis, { window: previousWindow });
  });

  test("without an active project nothing is created", () => {
    const calls: string[] = [];
    const noop = () => calls.push("called");
    expect(
      startOnBaseFromApp(
        {
          projectId: null,
          bucketSegment: () => "",
          markLocallyCreated: noop,
          activate: noop,
          setModelOverride: noop,
          setSessionIndex: noop,
          notify: noop,
          showChat: noop,
        },
        { base: { label: "Codex" }, modelKey: "codex/gpt-5" },
      ),
    ).toBeUndefined();
    expect(calls).toEqual([]);
    expect(storage.writes).toEqual([]);
  });
});
