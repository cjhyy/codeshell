import { describe, expect, test } from "bun:test";
import {
  addTerminal,
  closeTerminal,
  cycleTerminal,
  mergeLegacyTerminalTabs,
  parseTerminalTabsState,
  renameTerminal,
  terminalHistoryKey,
  terminalPtyBase,
  type TerminalTabsState,
} from "./terminalTabsState";

// Each query-suffixed import is a fresh module instance: what a renderer
// reload gives PanelArea, while terminal shells keyed by tab id survive it.
async function freshLoad(tag: string) {
  // @ts-expect-error Bun supports query-suffixed TypeScript module imports.
  return (await import(`./panelTabIds.ts?${tag}`)) as typeof import("./panelTabIds");
}

describe("panel tab ids", () => {
  test("ids stay unique within one load and skip ids already present", async () => {
    const ids = await freshLoad("one-load");
    const first = ids.nextPanelTabId("terminal", []);
    const second = ids.nextPanelTabId("terminal", [{ id: first, kind: "terminal" }]);
    expect(second).not.toBe(first);
    const ahead = `terminal-${Number(second.slice("terminal-".length)) + 50}`;
    const next = ids.nextPanelTabId("terminal", [{ id: ahead, kind: "terminal" }]);
    expect(Number(next.slice("terminal-".length))).toBeGreaterThan(
      Number(ahead.slice("terminal-".length)),
    );
  });

  test("a reload never reissues an id from an earlier load", async () => {
    const before = await freshLoad("before-reload");
    const closedBeforeReload = before.nextPanelTabId("terminal", []);
    const restored = before.nextPanelTabId("terminal", []);
    await new Promise((resolve) => setTimeout(resolve, 2));

    const after = await freshLoad("after-reload");
    // The restored tab was closed before any new tab was opened: neither id
    // remains in the bucket, but both shells may still be alive in Main.
    const reopened = after.nextPanelTabId("terminal", []);
    expect(reopened).not.toBe(closedBeforeReload);
    expect(reopened).not.toBe(restored);
    expect(reopened).not.toBe("terminal-1");
  });
});

describe("CC Room task tabs", () => {
  const job = (jobId: string) => ({
    nonce: 1,
    jobId,
    sourceSessionId: "parent",
    cliKind: "claude-code" as const,
    cwd: "/repo",
  });

  test("a task link binds one CC Room tab and never takes over the session list", async () => {
    const { cliSessionForTab, cliTaskKey, placeCliTaskTab } = await import("./cliTaskTabs");
    const list = { id: "ccRoom-1", kind: "ccRoom" };
    const first = placeCliTaskTab([list], cliTaskKey(job("job-1"))!, {
      id: "ccRoom-2",
      kind: "ccRoom",
    });
    expect(first).toEqual({
      activeId: "ccRoom-2",
      tabs: [list, { id: "ccRoom-2", kind: "ccRoom", cliTask: "parent:job-1" }],
    });
    // The list tab renders no task; the bound tab renders only its own task.
    expect(cliSessionForTab(list, job("job-1"))).toBeUndefined();
    expect(cliSessionForTab(first.tabs[1]!, job("job-1"))).toEqual(job("job-1"));
    expect(cliSessionForTab(first.tabs[1]!, job("job-2"))).toBeUndefined();

    // Another task reuses the task tab instead of opening a third.
    const second = placeCliTaskTab(first.tabs, cliTaskKey(job("job-2"))!, {
      id: "ccRoom-3",
      kind: "ccRoom",
    });
    expect(second).toEqual({
      activeId: "ccRoom-2",
      tabs: [list, { id: "ccRoom-2", kind: "ccRoom", cliTask: "parent:job-2" }],
    });
    // The same task again only focuses it.
    expect(placeCliTaskTab(second.tabs, "parent:job-2", list).tabs).toBe(second.tabs);
  });

  test("a plain room request goes to list tabs only", async () => {
    const { cliSessionForTab, cliTaskKey } = await import("./cliTaskTabs");
    const linked = { nonce: 2, externalSessionId: "s-1", cliKind: "codex" as const, cwd: "/repo" };
    expect(cliTaskKey(linked)).toBeUndefined();
    expect(cliSessionForTab({ id: "a", kind: "ccRoom" }, linked)).toBe(linked);
    expect(
      cliSessionForTab({ id: "b", kind: "ccRoom", cliTask: "parent:job-1" }, linked),
    ).toBeUndefined();
  });
});

describe("terminal tabs state", () => {
  const two: TerminalTabsState = {
    v: 1,
    terminals: [{ id: "terminal-1" }, { id: "terminal-2", name: "server" }],
    activeId: "terminal-2",
  };

  test("parse accepts the v1 shape and rejects junk", () => {
    expect(parseTerminalTabsState(two)).toEqual(two);
    expect(parseTerminalTabsState(null)).toBeNull();
    expect(parseTerminalTabsState({ v: 2, terminals: [] })).toBeNull();
    // Bad entries are dropped, not fatal.
    expect(
      parseTerminalTabsState({ v: 1, terminals: [{ id: 3 }, { id: "terminal-5" }], activeId: "x" }),
    ).toEqual({ v: 1, terminals: [{ id: "terminal-5" }], activeId: "terminal-5" });
    expect(parseTerminalTabsState({ v: 1, terminals: [], activeId: null })).toBeNull();
    // Ids the Host would reject (history key charset) are dropped too.
    expect(
      parseTerminalTabsState({
        v: 1,
        terminals: [{ id: "a b" }, { id: "a/b" }, { id: "a..b" }, { id: "ok-1" }],
        activeId: "a b",
      }),
    ).toEqual({ v: 1, terminals: [{ id: "ok-1" }], activeId: "ok-1" });
  });

  test("add activates the new terminal; close activates the left neighbour", () => {
    const three = addTerminal(two, "terminal-3");
    expect(three.activeId).toBe("terminal-3");
    expect(closeTerminal(three, "terminal-3").activeId).toBe("terminal-2");
    expect(closeTerminal(two, "terminal-1").activeId).toBe("terminal-2");
    expect(closeTerminal({ ...two, activeId: "terminal-1" }, "terminal-1").activeId).toBe(
      "terminal-2",
    );
    expect(closeTerminal(closeTerminal(two, "terminal-1"), "terminal-2").terminals).toEqual([]);
  });

  test("rename trims, caps at 64 chars and clears on empty", () => {
    expect(renameTerminal(two, "terminal-1", "  api  ").terminals[0]).toEqual({
      id: "terminal-1",
      name: "api",
    });
    expect(renameTerminal(two, "terminal-2", "").terminals[1]).toEqual({ id: "terminal-2" });
    expect(renameTerminal(two, "terminal-1", "x".repeat(80)).terminals[0]!.name).toHaveLength(64);
  });

  test("long panel titles keep complete Unicode characters when launched, renamed and restored", () => {
    const prefix = "研".repeat(63);
    const panel = addTerminal(two, "terminal-3", {
      title: prefix + "📊 / 趋势",
      appId: "quant-lab",
      packageDigest: "a".repeat(64),
      version: "1",
    });
    expect(panel.terminals[2]!.name).toBe(prefix);
    const fits = prefix.slice(1) + "📊";
    const renamed = renameTerminal(panel, "terminal-3", fits + " / 更多");
    expect(renamed.terminals[2]!.name).toBe(fits);
    expect(parseTerminalTabsState(renamed)).toEqual(renamed);
    panel.terminals[2]!.name = prefix + "\ud83d";
    expect(parseTerminalTabsState(panel)?.terminals[2]).toEqual({
      id: "terminal-3",
      panelAppId: "quant-lab",
      name: prefix,
    });
  });

  test("cycle wraps both ways", () => {
    expect(cycleTerminal(two, 1).activeId).toBe("terminal-1");
    expect(cycleTerminal(two, -1).activeId).toBe("terminal-1");
  });

  test("keys: pty base keeps the legacy shape; history key is per session", () => {
    expect(terminalPtyBase("p::s", "terminal-1")).toBe("term:p::s:terminal-1");
    expect(terminalHistoryKey("p::s", "terminal-1")).toBe("term:p::s:terminal-1");
  });

  test("the same terminal id in two sessions never shares saved text", () => {
    const a = terminalHistoryKey("proj::s-a", "terminal-1");
    const b = terminalHistoryKey("proj::s-b", "terminal-1");
    expect(a).not.toBe(b);
    // Realistic buckets (UUID project, s-<base36>-<hex> session) pass the Host's id check.
    const real = terminalHistoryKey(
      "3f1c2b9e-8d47-4a5e-9b1a-2c3d4e5f6a7b::s-mabc123-1a2b3c4d",
      "terminal-1764633600000",
    );
    expect(/^[A-Za-z0-9_.:@-]+$/.test(real) && !real.includes("..")).toBe(true);
    expect(terminalHistoryKey("__no_repo__::_none_", "terminal-1")).toMatch(/^term:/);
  });

  test("legacy terminal tabs merge into the first one, keeping ids and names", () => {
    const tabs = [
      { id: "files-1", kind: "files" },
      { id: "terminal-1", kind: "terminal" },
      { id: "terminal-2", kind: "terminal", terminalName: "server" },
    ];
    const merged = mergeLegacyTerminalTabs(tabs, "terminal-2");
    expect(merged.tabs).toEqual([
      { id: "files-1", kind: "files" },
      {
        id: "terminal-1",
        kind: "terminal",
        restore: {
          v: 1,
          terminals: [{ id: "terminal-1" }, { id: "terminal-2", name: "server" }],
          activeId: "terminal-2",
        },
      },
    ]);
    expect(merged.activeId).toBe("terminal-1");
  });

  test("a migrated tab that is active keeps its own sub-terminal focus when merging", () => {
    const tabs = [
      { id: "terminal-1", kind: "terminal", restore: two },
      { id: "terminal-3", kind: "terminal" },
    ];
    const merged = mergeLegacyTerminalTabs(tabs, "terminal-1");
    expect(merged.activeId).toBe("terminal-1");
    expect(merged.tabs).toHaveLength(1);
    expect((merged.tabs[0] as { restore: TerminalTabsState }).restore).toEqual({
      v: 1,
      terminals: [{ id: "terminal-1" }, { id: "terminal-2", name: "server" }, { id: "terminal-3" }],
      activeId: "terminal-2",
    });
  });

  test("a non-terminal active tab stays active; focus falls to the first migrated tab", () => {
    const tabs = [
      { id: "files-1", kind: "files" },
      { id: "terminal-1", kind: "terminal", restore: two },
      { id: "terminal-3", kind: "terminal" },
    ];
    const merged = mergeLegacyTerminalTabs(tabs, "files-1");
    expect(merged.activeId).toBe("files-1");
    expect((merged.tabs[1] as { restore: TerminalTabsState }).restore.activeId).toBe("terminal-2");
  });

  test("an already-migrated tab passes through unchanged", () => {
    const tabs = [{ id: "terminal-1", kind: "terminal", restore: two }];
    expect(mergeLegacyTerminalTabs(tabs, "terminal-1")).toEqual({ tabs, activeId: "terminal-1" });
  });
});
