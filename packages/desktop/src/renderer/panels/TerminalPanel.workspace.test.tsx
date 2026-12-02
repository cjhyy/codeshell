import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { closeTerminals, forgetSessionTerminals } from "./terminalLifecycle";

class FakeTerminal {
  cols = 80;
  rows = 24;
  buffer = { active: { getLine: () => undefined } };
  loadAddon() {}
  open() {}
  focus() {}
  write() {}
  dispose() {}
  attachCustomKeyEventHandler() {}
  onSelectionChange() {
    return { dispose() {} };
  }
  onData() {
    return { dispose() {} };
  }
  registerLinkProvider() {
    return { dispose() {} };
  }
}

class FakeFitAddon {
  fit() {}
}

mock.module("@xterm/xterm", () => ({ Terminal: FakeTerminal }));
mock.module("@xterm/addon-fit", () => ({ FitAddon: FakeFitAddon }));

const { TerminalPanel } = await import("./TerminalPanel");

let root: Root | null = null;
let container: HTMLElement;
const starts: Array<{
  sessionId: string;
  cwd?: string;
  cols: number;
  rows: number;
  engineSessionId?: string;
}> = [];

const kills: Array<{ sessionId: string; historyKey?: string; probe?: boolean }> = [];
const busyMap = new Map<string, string>();

beforeEach(() => {
  ensureMiniDom();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => null, setItem: () => undefined },
  });
  Object.assign(globalThis, {
    // Full stub: this global leaks to later test files in the same bun
    // process; Radix useSize cleanup calls unobserve and would crash on a
    // partial stub.
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });
  Object.assign(document.documentElement, {
    classList: { contains: () => false },
  });
  starts.length = 0;
  kills.length = 0;
  busyMap.clear();
  Object.assign(window, {
    codeshell: {
      windowToken: "window-7",
      ptyStart: async (request: (typeof starts)[number]) => {
        starts.push(request);
        return { ok: true };
      },
      ptyKill: async (sessionId: string, opts?: { historyKey?: string; probe?: boolean }) => {
        kills.push({ sessionId, ...(opts ?? {}) });
        return { busy: opts?.probe ? (busyMap.get(sessionId) ?? null) : null };
      },
      ptyResize: async () => undefined,
      ptyWrite: async () => undefined,
      onPtyData: () => () => undefined,
      onPtyExit: () => () => undefined,
      openExternal: async () => undefined,
      openPath: async () => "",
    },
  });
  container = document.createElement("div") as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
    await flushMicrotasks();
  });
  root = null;
});

describe("TerminalPanel workspace root", () => {
  test("uses the resolved root for its first PTY and never respawns that tab in another cwd", async () => {
    await act(async () => {
      root?.render(<TerminalPanel cwd="/repo/.worktrees/feature" sessionId="term:bucket:1" />);
      await flushMicrotasks();
    });
    expect(starts).toEqual([
      {
        sessionId: "term:bucket:1@window-7",
        cwd: "/repo/.worktrees/feature",
        cols: 80,
        rows: 24,
      },
    ]);

    await act(async () => {
      root?.render(<TerminalPanel cwd="/repo" sessionId="term:bucket:1" />);
      await flushMicrotasks();
    });
    expect(starts).toHaveLength(1);
  });
  test("names the conversation's Session so Main can authorize its managed worktree", async () => {
    await act(async () => {
      root?.render(
        <TerminalPanel
          cwd="/repo/.worktrees/feature"
          sessionId="term:bucket:2"
          engineSessionId="engine-1"
        />,
      );
      await flushMicrotasks();
    });

    expect(starts).toEqual([
      {
        sessionId: "term:bucket:2@window-7",
        cwd: "/repo/.worktrees/feature",
        engineSessionId: "engine-1",
        cols: 80,
        rows: 24,
      },
    ]);
  });
});

describe("terminal lifecycle", () => {
  test("idle terminals close without asking and their text is forgotten", async () => {
    let asked = false;
    const ok = await closeTerminals("p::s", ["terminal-1"], async () => {
      asked = true;
      return true;
    });
    expect(ok).toBe(true);
    expect(asked).toBe(false);
    expect(kills).toEqual([
      { sessionId: "term:p::s:terminal-1@window-7", probe: true },
      { sessionId: "term:p::s:terminal-1@window-7", historyKey: "term:terminal-1" },
    ]);
  });

  test("a busy terminal asks first; cancelling kills nothing", async () => {
    busyMap.set("term:p::s:terminal-2@window-7", "vim");
    let shown: string[] = [];
    const ok = await closeTerminals("p::s", ["terminal-1", "terminal-2"], async (busy) => {
      shown = busy;
      return false;
    });
    expect(ok).toBe(false);
    expect(shown).toEqual(["vim"]);
    expect(kills).toHaveLength(2);
    expect(kills.every((k) => k.probe)).toBe(true);
  });

  test("a failed probe counts as idle and does not ask", async () => {
    const original = window.codeshell.ptyKill;
    Object.assign(window.codeshell, {
      ptyKill: async (_id: string, opts?: { probe?: boolean }) => {
        if (opts?.probe) throw new Error("host unreachable");
        return { busy: null };
      },
    });
    let asked = false;
    const ok = await closeTerminals("p::s", ["terminal-1"], async () => {
      asked = true;
      return false;
    });
    Object.assign(window.codeshell, { ptyKill: original });
    expect(ok).toBe(true);
    expect(asked).toBe(false);
  });

  test("deleting a session forgets every terminal saved in its panel state", async () => {
    localStorage.getItem = () =>
      JSON.stringify({
        open: true,
        tabs: [
          {
            id: "terminal-1",
            kind: "terminal",
            restore: {
              v: 1,
              terminals: [{ id: "terminal-1" }, { id: "terminal-4" }],
              activeId: "terminal-1",
            },
          },
        ],
        activeId: "terminal-1",
      });
    await forgetSessionTerminals("p::s");
    expect(kills.map((k) => k.historyKey)).toEqual(["term:terminal-1", "term:terminal-4"]);
    expect(kills.some((k) => k.probe)).toBe(false);
  });
});
