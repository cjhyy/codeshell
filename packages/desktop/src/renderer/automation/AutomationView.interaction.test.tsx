import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AutomationSummary } from "../../preload/types";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { SimpleSelect } from "@/components/ui/simple-select";
import { componentProps } from "../digital-humans/fiberProps";
import { AutomationDetail, AutomationView } from "./AutomationView";

function descendants(node: Element): Element[] {
  return [node, ...Array.from(node.children).flatMap(descendants)];
}

function props(node: Element): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? (node as unknown as Record<string, any>)[key] : {};
}

function textOf(node: Node): string {
  if (node.nodeType === 3) return node.nodeValue ?? (node as Text).data ?? node.textContent ?? "";
  const children = Array.from(node.childNodes);
  return children.length ? children.map(textOf).join("") : (node.textContent ?? "");
}

const firstJob: AutomationSummary = {
  id: "daily",
  name: "每日摘要",
  schedule: "0 9 * * *",
  prompt: "整理昨日进展。",
  enabled: true,
  cwd: null,
  timezone: "UTC",
  permissionLevel: "read-only",
  lastRun: null,
  nextRun: 1_800_000_000_000,
  runCount: 0,
  createdAt: 0,
  lastRunId: null,
  once: false,
  resumeSessionId: null,
};
const secondJob: AutomationSummary = {
  ...firstJob,
  id: "weekly",
  name: "每周复查",
  prompt: "回顾这一周。",
  enabled: false,
  once: true,
};
const noop = () => undefined;

describe("AutomationView interaction", () => {
  let root: Root;
  let container: HTMLElement;
  let codeshellBefore: PropertyDescriptor | undefined;
  let storageBefore: PropertyDescriptor | undefined;
  let jobs: AutomationSummary[];
  let createCalls: number;
  const writes: string[] = [];

  beforeEach(() => {
    ensureMiniDom();
    codeshellBefore = Object.getOwnPropertyDescriptor(window, "codeshell");
    storageBefore = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: () => null },
    });
    jobs = [firstJob, secondJob];
    createCalls = 0;
    writes.length = 0;
    Object.defineProperty(window, "codeshell", {
      configurable: true,
      value: {
        listAutomations: async () => jobs,
        listProfiles: async () => [],
        pauseAutomation: async () => writes.push("pause"),
        resumeAutomation: async () => writes.push("resume"),
        runAutomationNow: async () => writes.push("run"),
        deleteAutomation: async () => writes.push("delete"),
        updateAutomation: async () => writes.push("update"),
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
      await flushMicrotasks();
    });
    document.body.removeChild(container);
    if (codeshellBefore) Object.defineProperty(window, "codeshell", codeshellBefore);
    else Reflect.deleteProperty(window, "codeshell");
    if (storageBefore) Object.defineProperty(globalThis, "localStorage", storageBefore);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });

  async function renderView(initialAutomationId?: string) {
    await act(async () => {
      root.render(
        <AutomationView
          initialAutomationId={initialAutomationId}
          projects={[]}
          sessionIndices={{}}
          onCreateConversational={() => createCalls++}
          onOpenRunSession={noop}
          onOpenDiskSession={noop}
          onOpenSession={noop}
        />,
      );
      await flushMicrotasks();
    });
  }

  const button = (label: string) => {
    const found = descendants(container).find(
      (node) => node.tagName === "BUTTON" && textOf(node) === label,
    );
    expect(found).toBeDefined();
    return found as HTMLButtonElement;
  };

  async function click(node: Element) {
    await act(async () => {
      props(node).onClick();
      await flushMicrotasks();
    });
  }

  test("uses native selection buttons connected to the detail, without running or changing a job", async () => {
    await renderView();
    const list = descendants(container).find(
      (node) => node.tagName === "UL" && node.getAttribute("aria-label") === "自动化任务",
    )!;
    const choices = descendants(list).filter((node) => node.tagName === "BUTTON");
    expect(choices).toHaveLength(2);
    expect(choices[0].getAttribute("aria-pressed")).toBe("true");
    expect(choices[1].getAttribute("aria-pressed")).toBe("false");
    expect(props(choices[1]).type).toBe("button");
    const detail = descendants(container).find(
      (node) => node.getAttribute("id") === choices[1].getAttribute("aria-controls"),
    )!;
    expect(detail.getAttribute("aria-label")).toBe(firstJob.name);

    (choices[1] as HTMLElement).focus();
    await click(choices[1]);
    expect(choices[0].getAttribute("aria-pressed")).toBe("false");
    expect(choices[1].getAttribute("aria-pressed")).toBe("true");
    expect(detail.getAttribute("aria-label")).toBe(secondJob.name);
    expect(textOf(detail)).toContain(secondJob.prompt);
    expect(textOf(detail)).toContain("已暂停");
    expect(textOf(descendants(detail).find((node) => node.tagName === "P")!)).toContain("一次性");
    expect(document.activeElement).toBe(choices[1]);
    expect(writes).toEqual([]);

    await click(button("编辑"));
    expect(document.activeElement?.tagName).toBe("TEXTAREA");
    (choices[0] as HTMLElement).focus();
    await click(choices[0]);
    expect(descendants(detail).some((node) => node.tagName === "TEXTAREA")).toBe(false);
    expect(document.activeElement).toBe(choices[0]);
  });

  test("a job the Host stops in the background refreshes the open detail", async () => {
    const listeners = new Set<(version: number) => void>();
    window.codeshell.taskInbox = {
      onChanged: (listener: (version: number) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as never;
    await renderView();
    await click(button("立即运行"));
    const detail = () => descendants(container).find((node) => props(node).role === "region")!;
    expect(textOf(detail())).toContain("活跃");
    // The run fails after the action's own refresh: the scheduler auto-disables it.
    jobs = [{ ...firstJob, enabled: false, disabledReason: "续接的对话已被删除" }, secondJob];
    await act(async () => {
      for (const listener of listeners) listener(2);
      await flushMicrotasks();
    });
    expect(textOf(detail())).not.toContain("活跃");
    expect(textOf(detail())).toContain("续接的对话已被删除");
    await act(async () => {
      root.unmount();
      await flushMicrotasks();
    });
    expect(listeners.size).toBe(0);
    root = createRoot(container);
  });

  test("task-center deep links select the exact automation and missing IDs do not silently select another", async () => {
    await renderView("weekly");
    const detail = descendants(container).find((node) => props(node).role === "region");
    expect(detail?.getAttribute("aria-label")).toBe(secondJob.name);
    expect(writes).toEqual([]);
    await renderView("missing");
    expect(textOf(container)).toContain("找不到原始任务");
    expect(writes).toEqual([]);
  });

  test("retains delayed action failures only on their source job and clears them on retry", async () => {
    let rejectRun!: (error: Error) => void;
    let calls = 0;
    window.codeshell.runAutomationNow = async () => {
      calls++;
      if (calls === 1)
        await new Promise<void>((_resolve, reject) => {
          rejectRun = reject;
        });
    };
    await renderView();
    await click(button("立即运行"));
    expect(calls).toBe(1);
    const choices = descendants(container).filter(
      (node) => node.tagName === "BUTTON" && node.getAttribute("aria-controls") != null,
    );
    await click(choices[1]);
    await act(async () => {
      rejectRun(new Error("Daily job failed"));
      await flushMicrotasks();
    });
    expect(textOf(container)).not.toContain("Daily job failed");
    await click(choices[0]);
    expect(textOf(container)).toContain("Daily job failed");
    await click(button("立即运行"));
    expect(calls).toBe(2);
    expect(textOf(container)).not.toContain("Daily job failed");
  });
  describe("one rejected save is reported once, by the section that sent it", () => {
    const failure = "synthetic binding save failure";
    const patches: unknown[] = [];
    let failNext: boolean;
    const labelled = (label: string) => {
      const found = descendants(container).find((node) => props(node)["aria-label"] === label);
      expect(found).toBeDefined();
      return found!;
    };
    const alerts = (scope: Element = container) =>
      descendants(scope).filter((node) => props(node).role === "alert");
    const executionSection = () => labelled("执行方式");
    const targetSection = () => labelled("数字人与模型");
    const profileSelect = () =>
      componentProps<{ value: string; onChange: (value: string) => void }>(
        labelled("数字人"),
        SimpleSelect,
      );
    const targetSave = () =>
      descendants(container).find((node) => props(node)["data-automation-target-save"])!;

    beforeEach(() => {
      patches.length = 0;
      failNext = true;
      jobs = [{ ...firstJob, resumeSessionId: "engine-bound" }, secondJob];
      window.codeshell.listProfiles = (async () => [{ name: "writer", label: "Writer" }]) as never;
      window.codeshell.updateAutomation = (async (_id: string, patch: Record<string, unknown>) => {
        patches.push(patch);
        if (failNext) {
          failNext = false;
          throw new Error(failure);
        }
        jobs = jobs.map((job) => (job.id === firstJob.id ? { ...job, ...patch } : job));
        return true;
      }) as never;
    });

    test("a rejected conversation binding keeps its draft, retries and cancels", async () => {
      await renderView();
      expect(alerts()).toHaveLength(0);
      await click(labelled("每次新建对话"));
      await click(button("保存执行方式"));
      expect(patches).toEqual([{ resumeSessionId: null }]);
      expect(alerts().map(textOf)).toEqual([failure]);
      expect(alerts(executionSection())).toHaveLength(1);
      expect(alerts(targetSection())).toHaveLength(0);
      // The rejected draft stays selected and can be sent again.
      expect(labelled("每次新建对话").getAttribute("aria-pressed")).toBe("true");
      expect(props(button("保存执行方式")).disabled).toBe(false);

      await click(button("取消"));
      expect(alerts()).toHaveLength(0);
      expect(labelled("续接已有对话").getAttribute("aria-pressed")).toBe("true");
      expect(patches).toHaveLength(1);

      failNext = true;
      await click(labelled("每次新建对话"));
      await click(button("保存执行方式"));
      expect(alerts().map(textOf)).toEqual([failure]);
      await click(button("保存执行方式"));
      expect(patches).toEqual([
        { resumeSessionId: null },
        { resumeSessionId: null },
        { resumeSessionId: null },
      ]);
      expect(alerts()).toHaveLength(0);
      expect(labelled("每次新建对话").getAttribute("aria-pressed")).toBe("true");
    });

    test("a rejected digital-human or model save is reported beside those controls", async () => {
      await renderView();
      await act(async () => {
        profileSelect().onChange("writer");
        await flushMicrotasks();
      });
      await click(targetSave());
      expect(patches).toEqual([{ workspaceProfile: "writer" }]);
      expect(alerts().map(textOf)).toEqual([failure]);
      expect(alerts(targetSection())).toHaveLength(1);
      expect(alerts(executionSection())).toHaveLength(0);
      expect(profileSelect().value).toBe("writer");
      expect(props(targetSave()).disabled).toBe(false);

      await click(targetSave());
      expect(patches).toEqual([{ workspaceProfile: "writer" }, { workspaceProfile: "writer" }]);
      expect(alerts()).toHaveLength(0);
      expect(profileSelect().value).toBe("writer");
    });

    test("an unrelated action failure still has its own single alert", async () => {
      window.codeshell.runAutomationNow = async () => {
        throw new Error("Daily job failed");
      };
      await renderView();
      await click(button("立即运行"));
      expect(alerts().map(textOf)).toEqual(["Daily job failed"]);
      expect(alerts(executionSection())).toHaveLength(0);
      expect(alerts(targetSection())).toHaveLength(0);
    });
  });

  test("the empty state has one working conversational creation entry", async () => {
    jobs = [];
    await renderView();
    expect(textOf(container)).toContain("从一件重复的小事开始");
    expect(descendants(container).filter((node) => node.tagName === "BUTTON")).toHaveLength(1);
    await click(button("新建自动化"));
    expect(createCalls).toBe(1);
    expect(writes).toEqual([]);
  });

  test("prompt editing labels and focuses the field, then restores focus on cancel and save", async () => {
    const saves: unknown[] = [];
    let changeSchedule!: () => void;
    function DetailHarness() {
      const [job, setJob] = React.useState(firstJob);
      changeSchedule = () => setJob((previous) => ({ ...previous, schedule: "0 10 * * *" }));
      return (
        <AutomationDetail
          job={job}
          projects={[]}
          sessions={[]}
          onToggleEnabled={noop}
          onDelete={noop}
          onRunNow={noop}
          onSave={(patch) => {
            saves.push(patch);
            setJob((current) => ({ ...current, ...patch }));
          }}
          runNowBusy={false}
          deleteBusy={false}
          toggleBusy={false}
          saveBusy={false}
          onOpenConversation={noop}
        />
      );
    }
    await act(async () => {
      root.render(<DetailHarness />);
      await flushMicrotasks();
    });
    const edit = button("编辑");
    edit.focus();
    await click(edit);
    const textarea = descendants(container).find((node) => node.tagName === "TEXTAREA")!;
    expect(document.activeElement).toBe(textarea);
    expect(
      textOf(
        descendants(container).find(
          (node) => node.getAttribute("id") === textarea.getAttribute("aria-labelledby"),
        )!,
      ),
    ).toBe("任务指令");
    await act(async () => {
      props(textarea).onChange({ target: { value: "  更新后的任务指令。  " } });
    });
    await act(async () => {
      changeSchedule();
    });
    expect(descendants(container).find((node) => node.tagName === "TEXTAREA")).toBe(textarea);
    expect(props(textarea).value).toBe("  更新后的任务指令。  ");
    await click(button("取消"));
    expect(document.activeElement).toBe(edit);
    expect(saves).toEqual([]);

    await click(edit);
    const reopened = descendants(container).find((node) => node.tagName === "TEXTAREA")!;
    expect(props(reopened).value).toBe(firstJob.prompt);
    await act(async () => {
      props(reopened).onChange({ target: { value: "  更新后的任务指令。  " } });
    });
    await click(button("保存"));
    expect(saves).toEqual([{ prompt: "更新后的任务指令。" }]);
    expect(document.activeElement).toBe(edit);
    expect(textOf(container)).toContain("更新后的任务指令。");
  });
});
