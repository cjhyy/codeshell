import { afterEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";

ensureMiniDom();
const { createRoot } = await import("react-dom/client");
const { SimpleSelect } = await import("@/components/ui/simple-select");
const { componentProps } = await import("../digital-humans/fiberProps");
const { AutomationTargetSettings, useAutomationProfiles } =
  await import("./AutomationTargetSettings");
const { I18nProvider, useT } = await import("../i18n/I18nProvider");

const nodes = (node: any): any[] => [node, ...Array.from(node.childNodes ?? []).flatMap(nodes)];
const props = (node: any): Record<string, any> => {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? node[key] : {};
};
const textOf = (node: any): string => {
  if (node.nodeType === 3) return node.data ?? node.textContent ?? "";
  const children = Array.from(node.childNodes ?? []);
  return children.length ? children.map(textOf).join("") : (node.textContent ?? "");
};
const update = (fn: () => void) =>
  act(async () => {
    fn();
    await flushMicrotasks();
  });

let container: any;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(async () => {
  if (root) await update(() => root!.unmount());
  root = undefined;
  container?.remove?.();
});
function mount(element: React.ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  return update(() => root!.render(<I18nProvider>{element}</I18nProvider>));
}
const select = (label: string) => {
  const trigger = nodes(container).find((node) => props(node)["aria-label"] === label);
  if (!trigger) throw new Error(`no select ${label}`);
  return componentProps<{ value: string; onChange: (v: string) => void; disabled?: boolean }>(
    trigger,
    SimpleSelect,
  );
};
const saveButton = () =>
  nodes(container).find((node) => props(node)["data-automation-target-save"]);

function Panel(input: {
  job: any;
  profiles: any;
  onSave: (patch: unknown) => void;
  models?: any[];
}) {
  const { t } = useT();
  return (
    <AutomationTargetSettings
      job={input.job}
      profiles={input.profiles}
      modelOptions={
        input.models ?? [
          { key: "conn-a", label: "Sonnet" },
          { key: "codex/gpt-5", label: "GPT-5" },
        ]
      }
      busy={false}
      t={t}
      onSave={input.onSave}
    />
  );
}
const job = (extra = {}) => ({
  id: "j1",
  workspaceProfile: null,
  modelKey: null,
  lastExecution: null,
  ...extra,
});
const profiles = [{ name: "writer", label: "Writer" }];

describe("AutomationTargetSettings", () => {
  test("model only, profile only, both and neither produce exact patches", async () => {
    for (const [profile, model, expected] of [
      ["", "conn-a", { modelKey: "conn-a" }],
      ["writer", "", { workspaceProfile: "writer" }],
      ["writer", "codex/gpt-5", { workspaceProfile: "writer", modelKey: "codex/gpt-5" }],
    ] as const) {
      const saved: unknown[] = [];
      await mount(<Panel job={job()} profiles={profiles} onSave={(patch) => saved.push(patch)} />);
      expect(props(saveButton()).disabled).toBe(true);
      await update(() => select("数字人").onChange(profile));
      await update(() => select("模型").onChange(model));
      await update(() => props(saveButton()).onClick());
      expect(saved).toEqual([expected]);
      await update(() => root!.unmount());
      root = undefined;
    }
  });

  test("clearing a saved target sends null; untouched fields are omitted", async () => {
    const saved: unknown[] = [];
    await mount(
      <Panel
        job={job({ workspaceProfile: "writer", modelKey: "conn-a" })}
        profiles={profiles}
        onSave={(p) => saved.push(p)}
      />,
    );
    await update(() => select("模型").onChange(""));
    await update(() => props(saveButton()).onClick());
    expect(saved).toEqual([{ modelKey: null }]);
  });

  test("shows the source, unavailable reasons and the last run status", async () => {
    await mount(
      <Panel
        job={job({
          workspaceProfile: "ghost",
          modelKey: "gone/model",
          lastExecution: { id: "t1", status: "interrupted", startedAt: 1, detail: "数字人已删除" },
        })}
        profiles={profiles}
        onSave={() => {}}
      />,
    );
    const text = textOf(container);
    expect(text).toContain("模型：任务指定");
    expect(text).toContain("数字人 ghost 已不存在");
    expect(text).toContain("模型 gone/model 不在当前模型目录中");
    expect(text).toContain("上次运行：中断/阻塞");
    expect(text).toContain("数字人已删除");
  });

  test("profiles still loading keeps the digital-human select disabled", async () => {
    await mount(<Panel job={job()} profiles={null} onSave={() => {}} />);
    expect(select("数字人").disabled).toBe(true);
  });
});

describe("useAutomationProfiles", () => {
  test("a slow response for the previous project never lands on the new one", async () => {
    const pending = new Map<string, (rows: unknown[]) => void>();
    const calls: unknown[] = [];
    Object.assign(window, {
      codeshell: {
        listProfiles: (target: { projectId: string } | null) => {
          calls.push(target);
          return new Promise((resolve) => pending.set(target?.projectId ?? "", resolve));
        },
      },
    });
    let seen: unknown = undefined;
    function Probe({ projectId }: { projectId: string | null }) {
      seen = useAutomationProfiles(projectId);
      return null;
    }
    await mount(<Probe projectId="a" />);
    await update(() =>
      root!.render(
        <I18nProvider>
          <Probe projectId="b" />
        </I18nProvider>,
      ),
    );
    await update(() => pending.get("b")!([{ name: "b-profile" }]));
    await update(() => pending.get("a")!([{ name: "a-profile" }]));
    expect(seen).toEqual([{ name: "b-profile" }]);
    expect(calls).toEqual([{ projectId: "a" }, { projectId: "b" }]);
  });
});
