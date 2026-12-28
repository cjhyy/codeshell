import { expandSettingsEdit } from "../../shared/settings-edits";
import { afterEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { textOf } from "../test-utils/focusFake";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import type { SkillSummary } from "../../main/skills-service";

ensureMiniDom();
const { ManagePage } = await import("./ManagePage");
const { DialogProvider } = await import("../ui/DialogProvider");
const { ToastProvider } = await import("../ui/ToastProvider");

let root: Root | undefined;

afterEach(async () => {
  await act(async () => {
    root?.unmount();
    await flushMicrotasks();
  });
  root = undefined;
});

function nodes(node: unknown): unknown[] {
  const current = node as { childNodes?: unknown[] };
  return [node, ...Array.from(current.childNodes ?? []).flatMap(nodes)];
}

function props(node: unknown): Record<string, any> {
  const current = node as Record<string, any>;
  const key = Object.keys(current).find((name) => name.startsWith("__reactProps$"));
  return key ? current[key] : {};
}

function plugin(name: string) {
  return {
    name,
    displayName: name,
    installKey: `${name}@local`,
    marketplace: null,
    sourceLabel: "Local",
    installPath: `/fixture/${name}`,
    installedAt: "fixture",
    version: "1",
    skillCount: 0,
    mediaAvailability: { composerIcon: false, logo: false, logoDark: false },
  };
}

test("plugin switches stay inert until settings load and then keep unrelated disables", async () => {
  let resolveSkills!: (skills: SkillSummary[]) => void;
  const skills = new Promise<SkillSummary[]>((resolve) => (resolveSkills = resolve));
  let disk: Record<string, unknown> = {
    disabledPlugins: ["alpha"],
    disabledSkills: ["alpha:skill"],
  };
  const writes: Record<string, unknown>[] = [];
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    writable: true,
    value: {
      listSkills: () => skills,
      getSettings: async () => structuredClone(disk),
      listPlugins: async () => [plugin("alpha"), plugin("beta")],
      checkPluginUpdate: async () => ({ updateAvailable: false }),
      updateSettings: async (_scope: string, patch: Record<string, unknown>) => {
        writes.push(patch);
        disk = { ...disk, ...expandSettingsEdit(disk,patch) };
      },
    },
  });
  const container = document.createElement("div");
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <DialogProvider>
        <ManagePage
          cwd="/fixture"
          configurationTarget={{ noRepo: true }}
          activeProjectPath={null}
        />
      </DialogProvider>,
    );
    await flushMicrotasks();
  });
  const switches = () => nodes(container).filter((node) => props(node).role === "switch");
  const click = async (node: unknown) => {
    await act(async () => {
      props(node).onClick({ defaultPrevented: false, stopPropagation() {} });
      await flushMicrotasks();
    });
  };
  expect(switches()).toHaveLength(2);

  // The skill scan is still pending, so a plugin cascade cannot be computed.
  expect(props(switches()[1]).disabled).toBe(true);
  await click(switches()[1]);
  expect(writes).toEqual([]);

  await act(async () => {
    resolveSkills([
      {
        name: "alpha:skill",
        source: "plugin",
        filePath: "/fixture/alpha/SKILL.md",
        description: "fixture",
      } as SkillSummary,
    ]);
    await flushMicrotasks();
  });
  expect(props(switches()[0])["aria-checked"]).toBe(false);
  expect(props(switches()[1])["aria-checked"]).toBe(true);
  expect(props(switches()[1]).disabled).toBe(false);

  await click(switches()[1]);
  expect(writes).toHaveLength(1);
  expect(disk.disabledPlugins).toEqual(["alpha", "beta"]);
  expect(disk.disabledSkills).toEqual(["alpha:skill"]);
  expect(props(switches()[1])["aria-checked"]).toBe(false);
});

test("switches say why they are locked, and a refused switch goes back", async () => {
  let failure: string | null = "settings.json is damaged";
  const writes: unknown[] = [];
  const answer = async <T,>(value: T): Promise<T> => {
    if (failure) throw new Error(failure);
    return value;
  };
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    writable: true,
    value: {
      listSkills: async () => [],
      getSettings: () => answer({ disabledPlugins: ["alpha"] }),
      listPlugins: async () => [plugin("alpha"), plugin("beta")],
      checkPluginUpdate: async () => ({ updateAvailable: false }),
      updateSettings: async (_scope: string, patch: Record<string, unknown>) => {
        writes.push(patch);
        await answer(null);
      },
    },
  });
  const container = document.createElement("div");
  root = createRoot(container);
  const settle = async (work: () => void) => {
    await act(async () => {
      work();
      await flushMicrotasks();
    });
    for (let i = 0; i < 3; i += 1) await act(flushMicrotasks);
  };
  await settle(() =>
    root?.render(
      <ToastProvider>
        <DialogProvider>
          <ManagePage
            cwd="/fixture"
            configurationTarget={{ noRepo: true }}
            activeProjectPath={null}
          />
        </DialogProvider>
      </ToastProvider>,
    ),
  );
  const found = (role: string) => nodes(container).filter((node) => props(node).role === role);
  const click = (node: unknown) =>
    settle(() => props(node).onClick({ defaultPrevented: false, stopPropagation() {} }));
  const beta = () => props(found("switch")[1]);

  expect(textOf(found("alert")[0])).toContain("settings.json is damaged");
  expect(beta().disabled).toBe(true);

  failure = null;
  await click(nodes(found("alert")[0]).find((node) => props(node).onClick));
  expect(found("alert")).toEqual([]);
  expect(beta()).toMatchObject({ disabled: false, "aria-checked": true });

  failure = "settings.json is read-only";
  await click(found("switch")[1]);
  expect(writes).toEqual([{$edit:{lists:{
    disabledSkills:{add:[],remove:[]},disabledPlugins:{add:["beta"],remove:[]},
  }}}]);
  expect(beta()["aria-checked"]).toBe(true);
  expect(textOf(found("status")[0])).toContain("settings.json is read-only");
});
