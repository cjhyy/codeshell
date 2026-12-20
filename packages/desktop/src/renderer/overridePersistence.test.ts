import { describe, it, expect, beforeEach } from "bun:test";
import { loadPanelState, savePanelState } from "./transcripts";

class MemoryStorage {
  private data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
  clear(): void {
    this.data.clear();
  }
}

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    value: new MemoryStorage(),
    configurable: true,
  });
});

describe("savePanelState / loadPanelState", () => {
  it("restores terminal labels only on their own tab", () => {
    const tabs = [
      { id: "terminal-1", kind: "terminal", terminalName: "Build" },
      { id: "terminal-2", kind: "terminal" },
      { id: "files-3", kind: "files", terminalName: "unrelated" },
    ];
    savePanelState("repoA::s1", { open: true, tabs, activeId: "terminal-1" });
    expect(loadPanelState("repoA::s1").tabs).toEqual([
      tabs[0],
      tabs[1],
      { id: "files-3", kind: "files" },
    ]);
  });

  it("drops a CC Room tab's task binding, whose request does not survive a reload", () => {
    const tabs = [{ id: "ccRoom-1", kind: "ccRoom", cliTask: "parent:job-1" }];
    savePanelState("repoA::s1", { open: true, tabs, activeId: "ccRoom-1" });
    expect(loadPanelState("repoA::s1").tabs).toEqual([{ id: "ccRoom-1", kind: "ccRoom" }]);
  });
});
