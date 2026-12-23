import { describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import type { MimiRecentSessionsSnapshot } from "../../shared/mimi-recent-sessions";
import { PetRecentSessions } from "./PetRecentSessions";
import {
  codeshellRecentRows,
  externalRecentRows,
  filterRecentRows,
  groupRecentRows,
  recentRangeStart,
} from "./petRecentRows";
import { buildPetWorkMap, type PetWorkItem } from "./petWorkMap";

const NOW = new Date(2026, 11, 2, 15, 0, 0).getTime();
const HOUR = 60 * 60_000;

function reactPropsOf(node: unknown): Record<string, any> {
  const current = node as Record<string, any>;
  const key = Object.keys(current).find((name) => name.startsWith("__reactProps$"));
  return key ? current[key] : {};
}

function findElementByProp(node: unknown, prop: string, value?: string): any {
  const current = node as { childNodes?: unknown[] };
  const foundValue = reactPropsOf(current)[prop];
  if (foundValue !== undefined && (value === undefined || String(foundValue) === value))
    return current;
  for (const child of current.childNodes ?? []) {
    const found = findElementByProp(child, prop, value);
    if (found) return found;
  }
  return undefined;
}

function textOf(node: unknown): string {
  const current = node as { data?: string; textContent?: string; childNodes?: unknown[] };
  if (current.data !== undefined) return current.data;
  const children = (current.childNodes ?? []).map(textOf).join("");
  return children || current.textContent || "";
}

function item(id: string, lastActivityAt: number, extra: Partial<PetWorkItem> = {}): PetWorkItem {
  return {
    id: `running:${id}`,
    group: "running",
    state: "running",
    title: `Session ${id}`,
    workspace: "codeshell",
    detail: `Working on ${id}`,
    lastActivityAt,
    navigation: { agentSessionId: id },
    ...extra,
  };
}

const snapshot: MimiRecentSessionsSnapshot = {
  refreshedAt: NOW,
  sinceDays: 1,
  sources: { claude: { enabled: true }, codex: { enabled: false } },
  sessions: [
    {
      source: "claude",
      sessionId: "cc-1",
      cwd: "/work/app",
      title: "Fix the login bug",
      lastActiveAt: NOW - HOUR,
      status: "waiting",
      waitingFor: "permission prompt",
      latest: { role: "assistant", text: "Run the tests?" },
    },
  ],
};

describe("recent rows", () => {
  test("CodeShell rows skip decision duplicates, observed CLIs and old sessions", () => {
    const rows = codeshellRecentRows(
      [
        item("a", NOW - HOUR),
        item("a", NOW - HOUR, {
          id: "pending:a:r1",
          navigation: { agentSessionId: "a", requestId: "r1" },
        }),
        item("b", NOW - 3 * 24 * HOUR),
        item("c", NOW - HOUR, { external: { cli: "codex", cwd: "/x" } }),
      ],
      recentRangeStart(1, NOW),
    );
    expect(rows.map((row) => row.id)).toEqual(["codeshell:a"]);
  });

  test("filters by source and text, then groups by day or project", () => {
    const rows = [
      ...codeshellRecentRows([item("a", NOW - HOUR), item("b", NOW - 26 * HOUR)], 0),
      ...externalRecentRows(snapshot),
    ];
    const all = filterRecentRows(rows, {
      sources: new Set(["codeshell", "claude", "codex"]),
      query: "",
    });
    expect(all.map((row) => row.id)).toEqual(["claude:cc-1", "codeshell:a", "codeshell:b"]);
    expect(
      filterRecentRows(rows, { sources: new Set(["codeshell"]), query: "" }).map((row) => row.id),
    ).toEqual(["codeshell:a", "codeshell:b"]);
    expect(
      filterRecentRows(rows, { sources: new Set(["claude", "codeshell"]), query: "RUN THE" }).map(
        (row) => row.id,
      ),
    ).toEqual(["claude:cc-1"]);
    expect(
      groupRecentRows(all, "time", NOW).map((group) => [group.day, group.rows.length]),
    ).toEqual([
      ["today", 2],
      ["yesterday", 1],
    ]);
    expect(groupRecentRows(all, "project", NOW).map((group) => group.label)).toEqual([
      "app",
      "codeshell",
    ]);
  });
});

describe("PetRecentSessions", () => {
  async function mount(
    props: Partial<React.ComponentProps<typeof PetRecentSessions>> = {},
    recentSnapshot: MimiRecentSessionsSnapshot | (() => MimiRecentSessionsSnapshot) = snapshot,
  ) {
    ensureMiniDom();
    const calls = {
      reads: [] as unknown[],
      settings: [] as unknown[],
      opened: [] as unknown[],
    };
    const testWindow = window as unknown as Record<string, any>;
    const original = testWindow.codeshell;
    testWindow.codeshell = {
      getSettings: async () => ({
        pet: { externalSessions: { visible: { "claude-code": true } }, other: 1 },
      }),
      updateSettings: async (scope: string, patch: unknown) => {
        calls.settings.push([scope, patch]);
      },
      pet: {
        getRecentSessions: async (params: unknown) => {
          calls.reads.push(params);
          return typeof recentSnapshot === "function" ? recentSnapshot() : recentSnapshot;
        },
      },
    };
    const container = document.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);
    const render = async (next: Partial<React.ComponentProps<typeof PetRecentSessions>>) =>
      act(async () => {
        root.render(
          <PetRecentSessions
            items={[item("a", NOW - 2 * HOUR)]}
            active
            now={NOW}
            onOpenItem={(value) => calls.opened.push(value.id)}
            onOpenExternal={(value) => calls.opened.push(value.sessionId)}
            {...props}
            {...next}
          />,
        );
        await flushMicrotasks();
      });
    await render({});
    const click = async (prop: string, value?: string) =>
      act(async () => {
        reactPropsOf(findElementByProp(container, prop, value)).onClick();
        await flushMicrotasks();
      });
    const done = async () => {
      await act(async () => root.unmount());
      if (original === undefined) delete testWindow.codeshell;
      else testWindow.codeshell = original;
    };
    return { container, calls, render, click, done };
  }

  test("shows persisted CS model labels alongside separate same-ID external rows", async () => {
    const items = buildPetWorkMap(
      [
        {
          agentSessionId: "cc-1",
          title: "合成标题".repeat(45),
          modelLabel: "Codex",
          runState: "dormant",
          queueDepth: 0,
          lastActivityAt: NOW - 1,
          pendingDecisionCount: 0,
          freshness: { observedAt: NOW, source: "disk", workerState: "reclaimed" },
        },
      ],
      [],
    ).allItems!;
    const view = await mount(
      { items: [...items, item("title-only", NOW - HOUR, { title: "Claude Code" })] },
      {
        ...snapshot,
        sources: { ...snapshot.sources, codex: { enabled: true } },
        sessions: [...snapshot.sessions, { ...snapshot.sessions[0], source: "codex" }],
      },
    );
    try {
      for (const [key, badge] of [
        ["codeshell:cc-1", "CS · Codex"],
        ["claude:cc-1", "CC"],
        ["codex:cc-1", "Codex"],
        ["codeshell:title-only", "CS"],
      ]) {
        const row = findElementByProp(view.container, "data-pet-recent-row", key);
        expect(textOf(findElementByProp(row, "data-pet-recent-badge"))).toBe(badge);
      }
      await view.click("data-pet-recent-open", "codeshell:cc-1");
      expect(view.calls.opened).toEqual(["other:cc-1"]);
    } finally {
      await view.done();
    }
  });

  test("reads only while visible and again when the range changes", async () => {
    const view = await mount({ active: false });
    try {
      expect(view.calls.reads).toEqual([]);
      await view.render({ active: true });
      expect(view.calls.reads).toEqual([{ sinceDays: 1 }]);
      expect(textOf(view.container)).toContain("Fix the login bug");
      expect(textOf(view.container)).toContain("等你批准");
      expect(textOf(view.container)).toContain("Claude Code：Run the tests?");
      await view.click("data-pet-recent-range", "3");
      expect(view.calls.reads).toEqual([{ sinceDays: 1 }, { sinceDays: 3 }]);
    } finally {
      await view.done();
    }
  });

  test("a read made before the Host has the project list is read again without a click", async () => {
    // Cold start: the first read comes back before the Host has the project list.
    const waiting: MimiRecentSessionsSnapshot = {
      ...snapshot,
      sources: {
        claude: { enabled: true, error: "project list not loaded", waiting: true },
        codex: { enabled: false },
      },
      sessions: [],
    };
    let hostHasProjects = false;
    // The first re-read comes about a second later, not after the two-minute refresh.
    const afterRetry = 1_200;
    const visibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    const view = await mount({}, () => (hostHasProjects ? snapshot : waiting));
    try {
      expect(view.calls.reads).toEqual([{ sinceDays: 1 }]);
      expect(
        findElementByProp(view.container, "data-pet-recent-row", "claude:cc-1"),
      ).toBeUndefined();
      hostHasProjects = true;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, afterRetry));
        await flushMicrotasks();
      });
      expect(view.calls.reads).toEqual([{ sinceDays: 1 }, { sinceDays: 1 }]);
      expect(findElementByProp(view.container, "data-pet-recent-row", "claude:cc-1")).toBeDefined();
      // Settled: a read that is no longer waiting is a snapshot again, kept until a refresh.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, afterRetry));
        await flushMicrotasks();
      });
      expect(view.calls.reads).toHaveLength(2);
    } finally {
      await view.done();
      if (visibility) Object.defineProperty(document, "visibilityState", visibility);
      else delete (document as unknown as Record<string, unknown>).visibilityState;
    }
  });

  test("source chips write the existing Pet settings and keep other values", async () => {
    const view = await mount();
    try {
      await view.click("data-pet-recent-source", "codex");
      expect(view.calls.settings).toEqual([
        ["user", { pet: { externalSessions: { visible: { codex: false } } } }],
      ]);
    } finally {
      await view.done();
    }
  });

  test("an untitled CodeShell session shows a readable title", async () => {
    const view = await mount({ items: [item("u", NOW - HOUR, { title: "" })] });
    try {
      expect(textOf(view.container)).toContain("未命名会话");
    } finally {
      await view.done();
    }
  });

  test("opens rows in place; without the Focus API there is nothing to organize and no row menu", async () => {
    const view = await mount();
    try {
      expect(
        reactPropsOf(findElementByProp(view.container, "data-pet-recent-organize")).disabled,
      ).toBe(true);
      expect(findElementByProp(view.container, "data-pet-recent-focus-menu")).toBeUndefined();
      expect(findElementByProp(view.container, "data-pet-recent-focus")).toBeUndefined();
      await view.click("data-pet-recent-open", "claude:cc-1");
      await view.click("data-pet-recent-open", "codeshell:a");
      expect(view.calls.opened).toEqual(["cc-1", "running:a"]);
    } finally {
      await view.done();
    }
  });
});
