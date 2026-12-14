import { describe, expect, test } from "bun:test";
import type { PetProjectionSnapshot, PetWorkInboxSnapshot } from "../../preload/types";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { installFocusFake } from "../test-utils/focusFake";
import { ensureMiniDom, flushMicrotasks, waitForRender } from "../test-utils/renderHook";
import { DialogProvider } from "../ui/DialogProvider";
import type { PetLongTask } from "../../preload/types";
import { INERT_PET_CONTEXT, PetStateContext } from "./PetStateProvider";
import { selectVisibleFollowUps, PetWorldPane } from "./PetWorldPane";

const reclaimed: PetProjectionSnapshot = {
  version: 1,
  generation: 0,
  workerState: "reclaimed",
  observedAt: 1_000,
  sessions: [],
  pending: [],
};

function reactPropsOf(node: unknown): Record<string, any> {
  const current = node as Record<string, any>;
  const key = Object.keys(current).find((name) => name.startsWith("__reactProps$"));
  return key ? current[key] : {};
}

function findElementByProp(node: unknown, prop: string, value?: string): any {
  const current = node as { childNodes?: unknown[] };
  const foundValue = reactPropsOf(current)[prop];
  if (foundValue !== undefined && (value === undefined || foundValue === value)) return current;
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

async function openCompletedGroup(container: unknown) {
  await act(async () => {
    const group = findElementByProp(container, "data-pet-progress-group", "completed");
    const header = reactPropsOf(findElementByProp(group, "aria-expanded"));
    if (!header["aria-expanded"]) header.onClick();
    await flushMicrotasks();
  });
}

describe("PetWorldPane", () => {
  test("header count follows registered status instead of legacy dismissal ids", () => {
    expect(
      selectVisibleFollowUps(
        [
          {
            followUpId: "open",
            kind: "registered",
            title: "open",
            text: "pending",
            status: "open",
          },
          {
            followUpId: "closed",
            kind: "registered",
            title: "closed",
            text: "handled",
            status: "cancelled",
          },
        ],
        new Set(["follow-up:open"]),
      ).length,
    ).toBe(1);
  });
  test("counts only the canonical Needs follow-up rows that remain visible", () => {
    expect(
      selectVisibleFollowUps(
        [
          {
            followUpId: "followup-handled",
            sessionId: "handled",
            title: "Handled",
            terminalAt: 1,
            text: "done",
          },
          {
            followUpId: "followup-open",
            sessionId: "open",
            title: "Open",
            terminalAt: 2,
            text: "next",
          },
        ],
        new Set(["follow-up:followup-handled"]),
      ).length,
    ).toBe(1);
    expect(
      selectVisibleFollowUps(
        Array.from({ length: 25 }, (_, index) => ({
          followUpId: `followup-${index}`,
          sessionId: `session-${index}`,
          title: `Open ${index}`,
          terminalAt: index,
          text: "next",
        })),
        new Set(),
      ).length,
    ).toBe(25);
  });

  test("shows an empty work map without exposing a raw session list", () => {
    ensureMiniDom();
    (window as unknown as Record<string, any>).codeshell = { pet: {} };
    const html = renderToStaticMarkup(
      <DialogProvider>
        <PetWorldPane projection={reclaimed} status="ready" now={2_000} />
      </DialogProvider>,
    );

    expect(html).toContain("目前没有工作记录");
    expect(html).toContain("工作总览");
    expect(html).not.toContain("工作会话");
    expect(html).not.toContain("待你决定");
    expect(html).toContain('data-pet-world-pane="deterministic"');
    expect(html).toContain("self-stretch overflow-visible");
    expect(html).toContain("@container/work-pane");
    expect(html).toContain("@min-[1100px]/pet-page:col-start-2");
    expect(html).toContain("@min-[1100px]/pet-page:row-start-1");
    expect(html).toContain("@min-[1100px]/pet-page:overflow-hidden");
    expect(html).toContain("@min-[1100px]/pet-page:overflow-y-auto");
  });

  test("keeps a dedicated loading state without occupying the chat pane", () => {
    ensureMiniDom();
    (window as unknown as Record<string, any>).codeshell = { pet: {} };
    const html = renderToStaticMarkup(
      <DialogProvider>
        <PetWorldPane projection={null} status="loading" now={2_000} />
      </DialogProvider>,
    );
    expect(html).toContain("正在加载工作状态");
    expect(html).not.toContain("目前没有工作记录");
  });

  test("reports snapshot failure as retrying instead of looking freshly updated", () => {
    ensureMiniDom();
    (window as unknown as Record<string, any>).codeshell = { pet: {} };
    const html = renderToStaticMarkup(
      <DialogProvider>
        <PetWorldPane projection={null} status="error" now={2_000} />
      </DialogProvider>,
    );
    expect(html).toContain("加载失败，正在重试");
    expect(html).not.toContain("目前没有工作记录");
    expect(html).not.toContain("刚刚更新");
  });

  test("opens a recent Codex session through its Room locator", async () => {
    ensureMiniDom();
    const requests: unknown[] = [];
    const reads: unknown[] = [];
    const testWindow = window as unknown as Record<string, any>;
    const originalCodeshell = testWindow.codeshell;
    testWindow.codeshell = {
      getSettings: async () => ({ pet: { externalSessions: { visible: { codex: true } } } }),
      pet: {
        getDismissedWorkItemIds: async () => ({ revision: 1, dismissedIds: [] }),
        updateDismissedWorkItemIds: async () => ({ revision: 1, dismissedIds: [] }),
        onDismissedWorkItemIdsChanged: () => () => undefined,
        getRecentSessions: async (params: unknown) => {
          reads.push(params);
          return {
            refreshedAt: 1_900,
            sinceDays: 1,
            sources: { claude: { enabled: false }, codex: { enabled: true } },
            sessions: [
              {
                source: "codex",
                sessionId: "thread-123",
                cwd: "/tmp/project",
                title: "Refresh the model list",
                lastActiveAt: 1_500,
                status: "running",
                latest: { role: "assistant", text: "Updated the catalog" },
              },
            ],
          };
        },
      },
    };
    const container = document.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <DialogProvider>
          <PetWorldPane
            projection={reclaimed}
            status="ready"
            now={2_000}
            onNavigate={(request) => requests.push(request)}
          />
        </DialogProvider>,
      );
      await flushMicrotasks();
    });
    // Nothing is read while the recent view is hidden.
    expect(reads).toEqual([]);
    await act(async () => {
      reactPropsOf(findElementByProp(container, "data-pet-rail-view", "recent")).onClick();
      await flushMicrotasks();
    });
    expect(reads).toEqual([{ sinceDays: 1 }]);
    expect(textOf(container)).toContain("Refresh the model list");
    expect(textOf(container)).toContain("Codex：Updated the catalog");
    await act(async () => {
      reactPropsOf(
        findElementByProp(container, "data-pet-recent-open", "codex:thread-123"),
      ).onClick();
      await flushMicrotasks();
    });

    expect(requests).toEqual([
      {
        agentSessionId: "thread-123",
        external: { cli: "codex", cwd: "/tmp/project", sessionId: "thread-123" },
        snapshotVersion: 1,
        generation: 0,
      },
    ]);
    await act(async () => root.unmount());
    if (originalCodeshell === undefined) delete testWindow.codeshell;
    else testWindow.codeshell = originalCodeshell;
  });

  test("an active filter stays clearable after its group empties", async () => {
    ensureMiniDom();
    const session = (terminal: boolean) => ({
      agentSessionId: "session-r",
      runState: terminal ? ("terminal" as const) : ("running" as const),
      queueDepth: 0,
      lastActivityAt: 1_500,
      pendingDecisionCount: 0,
      ...(terminal ? { terminal: { status: "completed" as const, at: 1_600 } } : {}),
      freshness: { source: "disk" as const, observedAt: 1_600, workerState: "reclaimed" as const },
      title: "Filtered session",
    });
    const testWindow = window as unknown as Record<string, any>;
    const originalCodeshell = testWindow.codeshell;
    testWindow.codeshell = {
      pet: {
        getDismissedWorkItemIds: async () => ({ revision: 1, dismissedIds: [] }),
        updateDismissedWorkItemIds: async () => ({ revision: 1, dismissedIds: [] }),
        onDismissedWorkItemIdsChanged: () => () => undefined,
      },
    };
    const container = document.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);
    const render = (terminal: boolean, version: number) =>
      act(async () => {
        root.render(
          <DialogProvider>
            <PetWorldPane
              projection={{ ...reclaimed, version, sessions: [session(terminal)] }}
              status="ready"
              now={2_000}
            />
          </DialogProvider>,
        );
        await flushMicrotasks();
      });
    await render(false, 1);
    await act(async () => {
      reactPropsOf(findElementByProp(container, "data-pet-progress-filter", "running")).onClick();
      await flushMicrotasks();
    });
    await render(true, 2);
    const chip = findElementByProp(container, "data-pet-progress-filter", "running");
    expect(reactPropsOf(chip)["aria-pressed"]).toBe(true);
    expect(findElementByProp(container, "data-pet-progress-group", "completed")).toBeUndefined();
    await act(async () => {
      reactPropsOf(findElementByProp(container, "data-pet-progress-filter", "all")).onClick();
      await flushMicrotasks();
    });
    expect(findElementByProp(container, "data-pet-progress-group", "completed")).toBeDefined();
    await act(async () => root.unmount());
    if (originalCodeshell === undefined) delete testWindow.codeshell;
    else testWindow.codeshell = originalCodeshell;
  });

  test("next steps group by project and a settled row can be dismissed", async () => {
    ensureMiniDom();
    const failed = (id: string, workspace: string) => ({
      agentSessionId: id,
      runState: "terminal" as const,
      queueDepth: 0,
      lastActivityAt: 1_500,
      pendingDecisionCount: 0,
      terminal: { status: "failed" as const, at: 1_500 },
      freshness: { source: "disk" as const, observedAt: 1_600, workerState: "reclaimed" as const },
      title: `Failed ${id}`,
      workspaceDisplayName: workspace,
    });
    const updates: unknown[] = [];
    const testWindow = window as unknown as Record<string, any>;
    const originalCodeshell = testWindow.codeshell;
    testWindow.codeshell = {
      pet: {
        getDismissedWorkItemIds: async () => ({ revision: 1, dismissedIds: [] }),
        updateDismissedWorkItemIds: async (update: { ids?: string[] }) => {
          updates.push(update);
          return { revision: 2, dismissedIds: update.ids ?? [] };
        },
        onDismissedWorkItemIdsChanged: () => () => undefined,
      },
    };
    const container = document.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <DialogProvider>
          <PetWorldPane
            projection={{ ...reclaimed, sessions: [failed("s-a", "app"), failed("s-b", "relay")] }}
            status="ready"
            now={2_000}
          />
        </DialogProvider>,
      );
      await flushMicrotasks();
    });
    expect(findElementByProp(container, "data-pet-progress-project", "app")).toBeDefined();
    expect(findElementByProp(container, "data-pet-progress-project", "relay")).toBeDefined();
    const row = findElementByProp(container, "data-pet-progress-item", "other:s-a");
    await act(async () => {
      reactPropsOf(findElementByProp(row, "aria-expanded")).onClick();
      await flushMicrotasks();
    });
    await act(async () => {
      reactPropsOf(
        findElementByProp(container, "data-pet-progress-dismiss", "other:s-a"),
      ).onClick();
      await flushMicrotasks();
    });
    expect(updates).toEqual([{ action: "add", ids: ["other:s-a"] }]);
    expect(textOf(container)).not.toContain("Failed s-a");
    expect(textOf(container)).toContain("Failed s-b");
    await act(async () => root.unmount());
    if (originalCodeshell === undefined) delete testWindow.codeshell;
    else testWindow.codeshell = originalCodeshell;
  });

  test("restore-dismissed keeps handled follow-ups hidden while restoring session rows", async () => {
    ensureMiniDom();
    const projection: PetProjectionSnapshot = {
      ...reclaimed,
      sessions: [
        {
          agentSessionId: "session-a",
          runState: "terminal",
          queueDepth: 0,
          lastActivityAt: 1_500,
          pendingDecisionCount: 0,
          terminal: { status: "completed", at: 1_500 },
          freshness: {
            source: "disk",
            observedAt: 1_500,
            workerState: "reclaimed",
          },
          title: "Completed session",
        },
      ],
    };
    const updates: unknown[] = [];
    let resolveUpdate: ((snapshot: PetWorkInboxSnapshot) => void) | undefined;
    const testWindow = window as unknown as Record<string, any>;
    const originalCodeshell = testWindow.codeshell;
    testWindow.codeshell = {
      pet: {
        getDismissedWorkItemIds: async () => ({
          revision: 1,
          dismissedIds: ["completed:session-a", "follow-up:followup-handled"],
        }),
        updateDismissedWorkItemIds: (update: unknown) => {
          updates.push(update);
          return new Promise<PetWorkInboxSnapshot>((resolve) => {
            resolveUpdate = resolve;
          });
        },
        onDismissedWorkItemIdsChanged: () => () => undefined,
        getSummaries: async () => [
          {
            followUpId: "followup-handled",
            sessionId: "session-a",
            title: "Handled follow-up",
            terminalAt: 1_500,
            text: "已处理的跟进事项",
          },
        ],
      },
    };
    const container = document.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <DialogProvider>
          <PetWorldPane projection={projection} status="ready" now={2_000} />
        </DialogProvider>,
      );
      // useFollowUps 的首次拉取走 setTimeout(0)，微任务冲不掉。
      await new Promise((resolve) => setTimeout(resolve, 0));
      await flushMicrotasks();
    });
    // 已处理的跟进（follow-up:* 已在 dismissed 集合里）不应显示。
    expect(textOf(container)).not.toContain("已处理的跟进事项");

    await openCompletedGroup(container);
    expect(textOf(container)).not.toContain("Completed session");
    await act(async () => {
      reactPropsOf(findElementByProp(container, "data-pet-progress-restore")).onClick();
      await flushMicrotasks();
    });

    // 「恢复已忽略」只还原会话行，绝不能把已处理的跟进复活——
    // 主进程回包之前，本地乐观状态就必须保住 follow-up:* 的已处理标记。
    expect(textOf(container)).toContain("Completed session");
    expect(textOf(container)).not.toContain("已处理的跟进事项");
    expect(updates).toEqual([{ action: "clear" }]);

    await act(async () => {
      resolveUpdate?.({ revision: 2, dismissedIds: ["follow-up:followup-handled"] });
      await flushMicrotasks();
    });
    expect(textOf(container)).not.toContain("已处理的跟进事项");

    await act(async () => root.unmount());
    if (originalCodeshell === undefined) delete testWindow.codeshell;
    else testWindow.codeshell = originalCodeshell;
  });

  test("does not let an equal-revision inbox event undo an optimistic dismissal", async () => {
    ensureMiniDom();
    const projection: PetProjectionSnapshot = {
      ...reclaimed,
      sessions: [
        {
          agentSessionId: "session-a",
          runState: "terminal",
          queueDepth: 0,
          lastActivityAt: 1_500,
          pendingDecisionCount: 0,
          terminal: { status: "completed", at: 1_500 },
          freshness: {
            source: "disk",
            observedAt: 1_500,
            workerState: "reclaimed",
          },
          title: "Completed session",
        },
      ],
    };
    let inboxListener: ((snapshot: PetWorkInboxSnapshot) => void) | undefined;
    let resolveUpdate: ((snapshot: PetWorkInboxSnapshot) => void) | undefined;
    const testWindow = window as unknown as Record<string, any>;
    const originalCodeshell = testWindow.codeshell;
    testWindow.codeshell = {
      pet: {
        getDismissedWorkItemIds: async () => ({ revision: 4, dismissedIds: [] }),
        updateDismissedWorkItemIds: () =>
          new Promise<PetWorkInboxSnapshot>((resolve) => {
            resolveUpdate = resolve;
          }),
        onDismissedWorkItemIdsChanged: (listener: (snapshot: PetWorkInboxSnapshot) => void) => {
          inboxListener = listener;
          return () => {
            inboxListener = undefined;
          };
        },
      },
    };
    const container = document.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <DialogProvider>
          <PetWorldPane projection={projection} status="ready" now={2_000} />
        </DialogProvider>,
      );
      await flushMicrotasks();
    });
    await openCompletedGroup(container);
    expect(textOf(container)).toContain("Completed session");

    await act(async () => {
      reactPropsOf(findElementByProp(container, "data-pet-progress-clear-completed")).onClick();
      await flushMicrotasks();
    });
    expect(textOf(container)).not.toContain("Completed session");

    await act(async () => {
      inboxListener?.({ revision: 4, dismissedIds: [] });
      await flushMicrotasks();
    });
    expect(textOf(container)).not.toContain("Completed session");

    await act(async () => {
      resolveUpdate?.({ revision: 5, dismissedIds: ["completed:session-a"] });
      await flushMicrotasks();
    });
    expect(textOf(container)).not.toContain("Completed session");

    await act(async () => root.unmount());
    if (originalCodeshell === undefined) delete testWindow.codeshell;
    else testWindow.codeshell = originalCodeshell;
  });

  test("work Mimi dispatched is its session's row, and dismissing it closes Mimi's record", async () => {
    ensureMiniDom();
    const updates: Array<{ ids?: string[] }> = [];
    const calls: string[] = [];
    const testWindow = window as unknown as Record<string, any>;
    const originalCodeshell = testWindow.codeshell;
    testWindow.codeshell = {
      pet: {
        getDismissedWorkItemIds: async () => ({ revision: 1, dismissedIds: [] }),
        updateDismissedWorkItemIds: async (update: { ids?: string[] }) => {
          updates.push(update);
          return { revision: 2, dismissedIds: update.ids ?? [] };
        },
        onDismissedWorkItemIdsChanged: () => () => undefined,
      },
    };
    const record = {
      schemaVersion: 1,
      id: "record-1",
      originClientMessageId: "asked",
      objective: "Dispatched objective",
      workspacePath: "/work/app",
      sessionId: "s-mimi",
      verificationMode: "turn",
      status: "failed",
      phase: "executing",
      attempt: 1,
      revision: 1,
      createdAt: 1_000,
      updatedAt: 1_500,
      events: [],
      artifacts: [],
    } as unknown as PetLongTask;
    const container = document.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <DialogProvider>
          <PetStateContext.Provider
            value={{
              ...INERT_PET_CONTEXT,
              longTasks: { revision: 1, observedAt: 1_600, tasks: [record] },
              controlLongTask: async (id, action) => {
                calls.push(`${action}:${id}`);
                return { ok: true, task: record };
              },
              clearLongTask: async (id) => {
                calls.push(`clear:${id}`);
                return true;
              },
            }}
          >
            <PetWorldPane
              projection={{
                ...reclaimed,
                sessions: [
                  {
                    agentSessionId: "s-mimi",
                    runState: "terminal",
                    queueDepth: 0,
                    lastActivityAt: 1_500,
                    pendingDecisionCount: 0,
                    terminal: { status: "failed", at: 1_500 },
                    freshness: { source: "disk", observedAt: 1_600, workerState: "reclaimed" },
                    title: "Session title",
                    workspaceDisplayName: "app",
                  },
                ],
              }}
              status="ready"
              now={2_000}
            />
          </PetStateContext.Provider>
        </DialogProvider>,
      );
      await flushMicrotasks();
    });
    // One row, the session's, tagged; no separate card for Mimi's record.
    const row = findElementByProp(container, "data-pet-progress-item", "other:s-mimi");
    expect(findElementByProp(row, "data-pet-mimi-tag")).toBeDefined();
    expect(findElementByProp(container, "data-pet-progress-item", "task:record-1")).toBeUndefined();
    expect(textOf(container)).toContain("Session title");
    expect(textOf(container)).not.toContain("Dispatched objective");
    await act(async () => {
      reactPropsOf(findElementByProp(row, "aria-expanded")).onClick();
      await flushMicrotasks();
    });
    expect(findElementByProp(container, "data-pet-long-task-control", "retry")).toBeDefined();
    await act(async () => {
      reactPropsOf(
        findElementByProp(container, "data-pet-progress-dismiss", "other:s-mimi"),
      ).onClick();
      await flushMicrotasks();
    });
    expect(updates).toEqual([{ action: "add", ids: ["other:s-mimi"] }]);
    // The record had already ended, so it is cleared without a cancel.
    expect(calls).toEqual(["clear:record-1"]);

    await act(async () => root.unmount());
    if (originalCodeshell === undefined) delete testWindow.codeshell;
    else testWindow.codeshell = originalCodeshell;
  });

  test("the Focus tab reads nothing until it is chosen", async () => {
    const { fake, restore } = installFocusFake({
      pet: {
        getDismissedWorkItemIds: async () => ({ revision: 1, dismissedIds: [] }),
        updateDismissedWorkItemIds: async () => ({ revision: 1, dismissedIds: [] }),
        onDismissedWorkItemIdsChanged: () => () => undefined,
      },
    });
    const container = document.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <DialogProvider>
            <PetWorldPane projection={reclaimed} status="ready" now={2_000} />
          </DialogProvider>,
        );
        await flushMicrotasks();
      });
      expect(textOf(findElementByProp(container, "data-pet-rail-view", "focus"))).toBe("Focus");
      expect(fake.reads).toEqual([]);
      await act(async () => {
        reactPropsOf(findElementByProp(container, "data-pet-rail-view", "focus")).onClick();
        await flushMicrotasks();
      });
      await waitForRender("the Focus tab", () => textOf(container).includes("还没有整理过"));
      expect(fake.reads).toEqual([{ view: "overview" }]);
    } finally {
      await act(async () => root.unmount());
      restore();
    }
  });

  test("a Focus record opens its session through the workbench's navigation", async () => {
    const focusId = "11111111-1111-4111-8111-111111111111";
    const { fake, restore } = installFocusFake({
      pet: {
        getDismissedWorkItemIds: async () => ({ revision: 1, dismissedIds: [] }),
        updateDismissedWorkItemIds: async () => ({ revision: 1, dismissedIds: [] }),
        onDismissedWorkItemIdsChanged: () => () => undefined,
      },
    });
    fake.read = async (query) =>
      query.view === "overview"
        ? {
            items: [
              {
                id: focusId,
                title: "0.12 发版",
                note: "",
                closed: false,
                revision: 1,
                createdAt: 1,
                updatedAt: 1,
                lastAt: 1_500,
                sessions: 1,
              },
            ],
            other: { lastAt: 0, sessions: 0 },
            ignored: [],
            status: { lastRunAt: 1_500, left: 0, skipped: 0, bytes: 0, full: false },
          }
        : {
            item: null,
            days: [
              {
                day: "2026-12-08",
                records: [
                  {
                    session: "codeshell:s-1",
                    day: "2026-12-08",
                    item: focusId,
                    text: "修提醒回执重复发送",
                    title: "提醒回执",
                    source: "codeshell",
                    at: 1_500,
                  },
                ],
              },
            ],
            more: false,
          };
    const requests: unknown[] = [];
    const container = document.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);
    const click = (prop: string, value: string) =>
      act(async () => {
        reactPropsOf(findElementByProp(container, prop, value)).onClick();
        await flushMicrotasks();
      });
    try {
      await act(async () => {
        root.render(
          <DialogProvider>
            <PetWorldPane
              projection={reclaimed}
              status="ready"
              now={2_000}
              onNavigate={(request) => requests.push(request)}
            />
          </DialogProvider>,
        );
        await flushMicrotasks();
      });
      await click("data-pet-rail-view", "focus");
      await waitForRender("the Focus list", () =>
        Boolean(findElementByProp(container, "data-focus-item", focusId)),
      );
      await click("data-focus-item", focusId);
      await waitForRender("the record", () => textOf(container).includes("修提醒回执重复发送"));
      await click("data-focus-record-open", "codeshell:s-1|2026-12-08");
      expect(requests).toEqual([{ agentSessionId: "s-1", snapshotVersion: 1, generation: 0 }]);
    } finally {
      await act(async () => root.unmount());
      restore();
    }
  });

  test("去看 after 整理 in recent sessions opens the Focus tab", async () => {
    const { fake, restore } = installFocusFake({
      getSettings: async () => ({ pet: {} }),
      pet: {
        getDismissedWorkItemIds: async () => ({ revision: 1, dismissedIds: [] }),
        updateDismissedWorkItemIds: async () => ({ revision: 1, dismissedIds: [] }),
        onDismissedWorkItemIdsChanged: () => () => undefined,
        getRecentSessions: async () => ({
          refreshedAt: 1_900,
          sinceDays: 1,
          sources: { claude: { enabled: false }, codex: { enabled: false } },
          sessions: [],
        }),
      },
    });
    fake.read = async (query) =>
      query.view === "days"
        ? { days: [], more: false }
        : {
            items: [],
            other: { lastAt: 0, sessions: 0 },
            ignored: [],
            status: { lastRunAt: 1_900, left: 0, skipped: 0, bytes: 0, full: false },
          };
    fake.organize = async () => ({
      state: "idle",
      last: {
        status: "done",
        at: 1_900,
        trigger: "manual",
        sessions: 2,
        records: 2,
        newItems: 1,
        items: 1,
        left: 0,
      },
    });
    const container = document.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);
    const click = (prop: string, value?: string) =>
      act(async () => {
        reactPropsOf(findElementByProp(container, prop, value)).onClick();
        await flushMicrotasks();
      });
    try {
      await act(async () => {
        root.render(
          <DialogProvider>
            <PetWorldPane projection={reclaimed} status="ready" now={2_000} />
          </DialogProvider>,
        );
        await flushMicrotasks();
      });
      await click("data-pet-rail-view", "recent");
      await waitForRender("the run's line", () =>
        textOf(container).includes("已整理 2 个会话，归入 1 个 Focus"),
      );
      await click("data-pet-recent-show-focus");
      expect(
        reactPropsOf(findElementByProp(container, "data-pet-rail-view", "focus"))["aria-pressed"],
      ).toBe(true);
      expect(findElementByProp(container, "data-focus-pane")).toBeDefined();
    } finally {
      await act(async () => root.unmount());
      restore();
    }
  });
});
