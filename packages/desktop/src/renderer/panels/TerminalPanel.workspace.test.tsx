import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ILink, ILinkProvider } from "@xterm/xterm";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { closeTerminals, forgetSessionTerminals } from "./terminalLifecycle";
import { translate } from "../i18n/translate";

let focusCalls = 0;
let printed = "";
let links: ILinkProvider | undefined;

class FakeTerminal {
  options = { disableStdin: false, cursorBlink: true };
  cols = 80;
  rows = 24;
  buffer = { active: { getLine: () => ({ translateToString: () => printed }) } };
  loadAddon() {}
  open() {}
  focus() {
    focusCalls++;
  }
  write() {}
  dispose() {}
  attachCustomKeyEventHandler() {}
  onSelectionChange() {
    return { dispose() {} };
  }
  onData() {
    return { dispose() {} };
  }
  registerLinkProvider(provider: ILinkProvider) {
    links = provider;
    return { dispose() {} };
  }
}

class FakeFitAddon {
  fit() {}
}

mock.module("@xterm/xterm", () => ({ Terminal: FakeTerminal }));
mock.module("@xterm/addon-fit", () => ({ FitAddon: FakeFitAddon }));

const { TerminalPanel } = await import("./TerminalPanel");

function reactProps(node: Element): Record<string, any> {
  const key = Object.keys(node).find((candidate) => candidate.startsWith("__reactProps$"));
  return key ? (node as unknown as Record<string, any>)[key] : {};
}

function buttonLabelled(node: Element, label: string): Element | undefined {
  if (node.getAttribute?.("aria-label") === label) return node;
  for (const child of Array.from(node.children)) {
    const found = buttonLabelled(child, label);
    if (found) return found;
  }
  return undefined;
}

let root: Root | null = null;
let container: HTMLElement;
const starts: Array<{
  sessionId: string;
  cwd?: string;
  cols: number;
  rows: number;
  engineSessionId?: string;
  historyKey?: string;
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
  focusCalls = 0;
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
      root?.render(<TerminalPanel cwd="/repo/.worktrees/feature" bucket="bucket" tabId="1" />);
      await flushMicrotasks();
    });
    expect(starts).toEqual([
      {
        sessionId: "term:bucket:1@window-7",
        historyKey: "term:bucket:1",
        cwd: "/repo/.worktrees/feature",
        cols: 80,
        rows: 24,
      },
    ]);

    await act(async () => {
      root?.render(<TerminalPanel cwd="/repo" bucket="bucket" tabId="1" />);
      await flushMicrotasks();
    });
    expect(starts).toHaveLength(1);
  });
  test("names the conversation's Session so Main can authorize its managed worktree", async () => {
    await act(async () => {
      root?.render(
        <TerminalPanel
          cwd="/repo/.worktrees/feature"
          bucket="bucket"
          tabId="2"
          engineSessionId="engine-1"
        />,
      );
      await flushMicrotasks();
    });

    expect(starts).toEqual([
      {
        sessionId: "term:bucket:2@window-7",
        historyKey: "term:bucket:2",
        cwd: "/repo/.worktrees/feature",
        engineSessionId: "engine-1",
        cols: 80,
        rows: 24,
      },
    ]);
  });
});

describe("TerminalPanel file links", () => {
  test("a document opens in its default app, a file that may run in the Files panel", async () => {
    const asked: unknown[][] = [];
    const shown: unknown[] = [];
    Object.assign(window.codeshell, {
      openPath: async (...args: string[]) => {
        asked.push(args);
        return args[0]!.endsWith(".md") ? "opened" : "in-app";
      },
    });
    const onOpenFile = (event: Event) => void shown.push((event as CustomEvent).detail);
    window.addEventListener("codeshell:open-file", onOpenFile);
    try {
      await act(async () => {
        root?.render(<TerminalPanel cwd="/repo" bucket="bucket" tabId="1" />);
        await flushMicrotasks();
      });
      printed = "wrote docs/README.md and bin/setup.command:12";
      const found: ILink[] = [];
      links!.provideLinks(1, (matches) => void found.push(...(matches ?? [])));
      for (const link of found) link.activate({} as MouseEvent, link.text);
      await flushMicrotasks();
    } finally {
      window.removeEventListener("codeshell:open-file", onOpenFile);
    }
    expect(asked).toEqual([
      ["docs/README.md", "/repo", { inApp: true }],
      ["bin/setup.command", "/repo", { inApp: true }],
    ]);
    expect(shown).toEqual([{ path: "bin/setup.command", cwd: "/repo", line: 12 }]);
  });
});

describe("TerminalPanel sub-tabs", () => {
  test("phone-created shells appear without switching tabs, then reopen with the same id as history", async () => {
    const id = "term:remote::phone-1";
    let live = true;
    let refresh: (() => void) | undefined;
    const attached: Array<{ sessionId: string; remoteId: string; cwd?: string }> = [];
    const detached: string[] = [];
    let exists = false;
    Object.assign(window.codeshell, {
      ptyRemoteList: async () => (exists ? [{ id, live, startedAt: 1 }] : []),
      onPtyRemoteCatalogChanged: (cb: () => void) => {
        refresh = cb;
        return () => {
          refresh = undefined;
        };
      },
      ptyRemoteAttach: async (input: (typeof attached)[number]) => {
        attached.push(input);
        return { ok: true, live };
      },
      ptyRemoteDetach: async (handle: string) => {
        detached.push(handle);
      },
    });
    await act(async () => {
      root?.render(<TerminalPanel cwd="/repo" bucket="my-session" tabId="terminal-1" />);
      await flushMicrotasks();
    });
    await act(async () => {
      exists = true;
      refresh?.();
      await flushMicrotasks();
    });
    expect(attached).toHaveLength(0);
    const select = buttonLabelled(container, translate("zh", "panels.terminal.remoteTerminals"))!;
    expect(select).toBeDefined();
    await act(async () => {
      reactProps(select).onChange({ target: { value: id } });
      await flushMicrotasks();
    });
    expect(attached).toMatchObject([{ remoteId: id, cwd: "/repo" }]);
    await act(async () => {
      live = false;
      refresh?.();
      await flushMicrotasks();
    });
    expect(attached).toHaveLength(2);
    expect(detached).toContain(attached[0]!.sessionId);
    expect(attached[1]!.sessionId).not.toBe(attached[0]!.sessionId);
    expect(starts).toHaveLength(1);
    expect(kills).toEqual([]);
  });

  test("restores every saved terminal and starts each with its history key", async () => {
    await act(async () => {
      root?.render(
        <TerminalPanel
          cwd="/repo"
          bucket="p::s"
          tabId="terminal-1"
          restore={{
            v: 1,
            terminals: [{ id: "terminal-1" }, { id: "terminal-9", name: "srv" }],
            activeId: "terminal-9",
          }}
        />,
      );
      await flushMicrotasks();
    });
    expect(starts.map((s) => [s.sessionId, s.historyKey])).toEqual([
      ["term:p::s:terminal-1@window-7", "term:p::s:terminal-1"],
      ["term:p::s:terminal-9@window-7", "term:p::s:terminal-9"],
    ]);
  });

  test("reports its state so the dock can persist it", async () => {
    const seen: unknown[] = [];
    await act(async () => {
      root?.render(
        <TerminalPanel
          cwd="/repo"
          bucket="p::s"
          tabId="terminal-1"
          onRestoreChange={(v) => seen.push(v)}
        />,
      );
      await flushMicrotasks();
    });
    expect(seen.at(-1)).toEqual({
      v: 1,
      terminals: [{ id: "terminal-1" }],
      activeId: "terminal-1",
    });
  });

  test("a new shell gets a fresh id and its own history key", async () => {
    const seen: Array<{ terminals: Array<{ id: string }>; activeId: string | null }> = [];
    await act(async () => {
      root?.render(
        <TerminalPanel
          cwd="/repo"
          bucket="p::s"
          tabId="terminal-1"
          onRestoreChange={(v) => seen.push(v)}
        />,
      );
      await flushMicrotasks();
    });
    await act(async () => {
      reactProps(buttonLabelled(container, translate("zh", "panels.terminal.newTab"))!).onClick();
      await flushMicrotasks();
    });
    const ids = seen.at(-1)!.terminals.map((e) => e.id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe("terminal-1");
    expect(ids[1]).toMatch(/^terminal-\d+$/);
    expect(ids[1]).not.toBe("terminal-1");
    expect(seen.at(-1)!.activeId).toBe(ids[1]!);
    expect(starts.at(-1)!.historyKey).toBe(`term:p::s:${ids[1]}`);
  });

  test("closing the last idle shell removes the dock tab", async () => {
    let removed = 0;
    await act(async () => {
      root?.render(
        <TerminalPanel cwd="/repo" bucket="p::s" tabId="terminal-1" onCloseTab={() => removed++} />,
      );
      await flushMicrotasks();
    });
    const close = buttonLabelled(
      container,
      `${translate("zh", "panels.common.closeTab")}: ${translate("zh", "panels.terminal.title")}`,
    )!;
    await act(async () => {
      reactProps(close).onClick({ currentTarget: close });
      await flushMicrotasks();
    });
    expect(removed).toBe(1);
    expect(kills.map((k) => k.historyKey ?? "probe")).toEqual(["probe", "term:p::s:terminal-1"]);
  });

  const twoShells = {
    v: 1,
    terminals: [{ id: "terminal-1" }, { id: "terminal-2" }],
    activeId: "terminal-1",
  };
  const allNodes = () => {
    const all: Element[] = [];
    const walk = (node: Element) => {
      all.push(node);
      for (const child of Array.from(node.children)) walk(child);
    };
    walk(container);
    return all;
  };
  const selectedTab = () =>
    allNodes().find(
      (node) =>
        node.getAttribute("role") === "tab" && node.getAttribute("aria-selected") === "true",
    )!;

  test("arrow keys in the sub-tab strip switch shells without pulling focus into xterm", async () => {
    const seen: Array<{ activeId: string | null }> = [];
    await act(async () => {
      root?.render(
        <TerminalPanel
          cwd="/repo"
          bucket="p::s"
          tabId="terminal-1"
          restore={twoShells}
          onRestoreChange={(v) => seen.push(v)}
        />,
      );
      await flushMicrotasks();
    });
    const tab = selectedTab();
    await act(async () => {
      reactProps(tab).onKeyDown({ key: "ArrowRight", currentTarget: tab, preventDefault() {} });
      await flushMicrotasks();
    });
    expect(seen.at(-1)?.activeId).toBe("terminal-2");
    expect(selectedTab().getAttribute("id")).toBe("terminal-sub-terminal-1-tab-terminal-2");
    expect(focusCalls).toBe(0);
  });

  test("clicking a sub-tab moves focus into that shell", async () => {
    await act(async () => {
      root?.render(
        <TerminalPanel cwd="/repo" bucket="p::s" tabId="terminal-1" restore={twoShells} />,
      );
      await flushMicrotasks();
    });
    const nodes = allNodes();
    const strip = nodes.find((node) => typeof reactProps(node).onClickCapture === "function")!;
    const second = nodes.find(
      (node) => node.getAttribute("id") === "terminal-sub-terminal-1-tab-terminal-2",
    )!;
    await act(async () => {
      reactProps(strip).onClickCapture();
      reactProps(second).onClick();
      reactProps(strip).onClick();
      await flushMicrotasks();
    });
    expect(selectedTab()).toBe(second);
    expect(focusCalls).toBe(1);
  });

  test("each shell body is the tabpanel its sub-tab controls", async () => {
    await act(async () => {
      root?.render(
        <TerminalPanel cwd="/repo" bucket="p::s" tabId="terminal-1" restore={twoShells} />,
      );
      await flushMicrotasks();
    });
    const tab = selectedTab();
    const body = allNodes().find(
      (node) => node.getAttribute("id") === tab.getAttribute("aria-controls"),
    )!;
    expect(body.getAttribute("role")).toBe("tabpanel");
    expect(body.getAttribute("aria-labelledby")).toBe(tab.getAttribute("id"));
  });

  test("a busy shell stays open when there is no dialog to confirm", async () => {
    busyMap.set("term:p::s:terminal-1@window-7", "vim");
    let removed = 0;
    await act(async () => {
      root?.render(
        <TerminalPanel cwd="/repo" bucket="p::s" tabId="terminal-1" onCloseTab={() => removed++} />,
      );
      await flushMicrotasks();
    });
    const close = buttonLabelled(
      container,
      `${translate("zh", "panels.common.closeTab")}: ${translate("zh", "panels.terminal.title")}`,
    )!;
    await act(async () => {
      reactProps(close).onClick({ currentTarget: close });
      await flushMicrotasks();
    });
    expect(removed).toBe(0);
    expect(kills.every((k) => k.probe)).toBe(true);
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
      { sessionId: "term:p::s:terminal-1@window-7", historyKey: "term:p::s:terminal-1" },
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
    expect(kills.map((k) => k.historyKey)).toEqual([
      "term:p::s:terminal-1",
      "term:p::s:terminal-4",
    ]);
    expect(kills.some((k) => k.probe)).toBe(false);
  });

  test("a terminal tab that never saved its shells still forgets the one keyed by its id", async () => {
    localStorage.getItem = () =>
      JSON.stringify({
        open: true,
        tabs: [{ id: "terminal-7", kind: "terminal" }],
        activeId: "terminal-7",
      });
    await forgetSessionTerminals("p::s");
    expect(kills).toEqual([
      { sessionId: "term:p::s:terminal-7@window-7", historyKey: "term:p::s:terminal-7" },
    ]);
  });
});
