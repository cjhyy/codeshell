// Run in a fresh process: App-level tests replace the trust question with a stub.
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { SettingsModuleId } from "../settings/SettingsPage";
import { applySettingsPatch } from "../../shared/settings-edits";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";

ensureMiniDom();
for (const owner of [globalThis, window])
  Object.assign(owner, {
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  });
const [scenario, language] = process.argv.slice(2);
const en = language === "en";
const storage = new Map([["codeshell.uiLanguage", en ? "en" : "zh"]]);
const value = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
};
for (const name of ["localStorage", "sessionStorage"])
  for (const owner of [globalThis, window])
    Object.defineProperty(owner, name, { configurable: true, value });

const PROJECT = "/fixture/project";
const project = {
  id: "project",
  name: "Project",
  path: PROJECT,
  roots: [{ id: "root", path: PROJECT }],
  primaryRootId: "root",
  addedAt: 1,
} as never;
const TEXT = {
  notice: en
    ? /view only: the settings in it have no effect until you trust it/
    : /“仅查看”，项目里的设置要等你信任它才会生效/,
  trusted: en ? /trusted, so the settings in it apply/ : /已受信任，项目里的设置会生效/,
  waiting: en ? "Saved. It takes effect once you trust the project." : "已保存，信任项目后生效",
  saved: en ? /Saved · / : /已保存 · /,
  trust: en ? "Trust project…" : "信任项目…",
  change: en ? "Change…" : "更改…",
  cancel: en ? "Cancel" : "取消",
  viewOnly: en ? "View only (project settings off)" : "仅查看（不启用项目设置）",
  trustContinue: en ? "Trust and continue" : "信任并继续",
};

let level: "trusted" | "untrusted" | "unknown" = "untrusted";
let stored: Record<string, unknown> = {};
const written: string[][] = [];
const listeners = new Set<() => void>();
/** What Main sends to every window after a trust decision, whoever made it. */
function decide(next: typeof level) {
  level = next;
  for (const listener of listeners) listener();
  window.dispatchEvent(
    new CustomEvent("codeshell:settings-changed", { detail: { workerReloaded: true } }),
  );
}
const bridge: Record<string, unknown> = {
  getTrust: async (path: string) => {
    assert.equal(path, PROJECT);
    return level;
  },
  setTrust: async (path: string, next: "trusted" | "untrusted") => {
    written.push([path, next]);
    decide(next);
  },
  getTrustRisks: async () => ({ mcpServers: [], agents: [], unreadable: [] }),
  listSkills: async () => [],
  listPlugins: async () => [],
  getSettings: async () => ({}),
  getConfigurationSettings: async () => structuredClone(stored),
  updateConfigurationSettings: async (_target: unknown, patch: Record<string, unknown>) => {
    stored = applySettingsPatch(stored, patch);
  },
  onPanelAppsChanged: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
Object.defineProperty(window, "codeshell", {
  configurable: true,
  value: new Proxy(bridge, {
    get: (target, key: string) =>
      // Keep each function, as the real bridge does: effects depend on its identity.
      (target[key] ??= /^on[A-Z]/.test(key)
        ? () => () => undefined
        : async () => {
            throw new Error(`${key} is not part of this fixture`);
          }),
  }),
});

const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);
function nodes(node: any = document.body): any[] {
  return [node, ...Array.from(node.childNodes ?? []).flatMap(nodes)];
}
function props(node: any): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? node[key] : {};
}
function textOf(node: any = document.body): string {
  if (node.nodeType === 3) return node.data ?? node.textContent ?? "";
  const children = Array.from(node.childNodes ?? []);
  return children.length ? children.map(textOf).join("") : (node.textContent ?? "");
}
/** The props of the component that rendered this node and takes `name`. */
function ownerProps(node: any, name: string): Record<string, any> {
  let fiber = node?.[Object.keys(node).find((key) => key.startsWith("__reactFiber$")) ?? ""];
  while (fiber && !(name in (fiber.memoizedProps ?? {}))) fiber = fiber.return;
  assert.ok(fiber, `Nothing here takes ${name}`);
  return fiber.memoizedProps;
}
const button = (label: string) =>
  nodes().find((node) => node.tagName === "BUTTON" && textOf(node) === label);
const asking = () => nodes().some((node) => props(node).role === "dialog");
async function update(action: () => void) {
  await act(async () => {
    action();
    for (let i = 0; i < 6; i += 1) await flushMicrotasks();
  });
}
async function press(label: string) {
  const target = button(label);
  assert.ok(target, `No button ${label} in: ${textOf()}`);
  await update(() => props(target).onClick({ currentTarget: target }));
}

const { saveProjects } = await import("../projects");
saveProjects([project]);
const { DialogProvider } = await import("../ui/DialogProvider");
const { ToastProvider } = await import("../ui/ToastProvider");
const { loadToastHistory } = await import("../ui/toastHistoryStorage");
let shown = 0;
/** Render the page anew, as if it had just been opened. */
const show = (page: React.ReactNode) =>
  update(() =>
    root.render(
      <DialogProvider key={++shown}>
        <ToastProvider>{page}</ToastProvider>
      </DialogProvider>,
    ),
  );

/** Every page that saves into the project says so, and can change the decision. */
async function settingsPages() {
  const { SettingsPage } = await import("../settings/SettingsPage");
  const open = (module: SettingsModuleId, projectPath: string | null = PROJECT) =>
    show(
      <SettingsPage
        key={`${module}:${projectPath}`}
        activeProjectPath={PROJECT}
        initialProjectPath={projectPath}
        initialModule={module}
        projects={[project]}
        sessionIndices={{}}
        onRestoreArchivedSession={() => undefined}
        onDeleteArchivedSession={() => undefined}
        isMac={false}
        isFullscreen={false}
        onBack={() => undefined}
      />,
    );

  await open("project-overview");
  assert.match(textOf(), TEXT.notice);
  await press(TEXT.trust);
  assert.ok(asking());
  await press(TEXT.cancel);
  assert.equal(asking(), false);
  assert.deepEqual(written, []);
  assert.match(textOf(), TEXT.notice);

  await press(TEXT.trust);
  await press(TEXT.trustContinue);
  assert.deepEqual(written, [[PROJECT, "trusted"]]);
  assert.equal(asking(), false);
  assert.doesNotMatch(textOf(), TEXT.notice);
  assert.match(textOf(), TEXT.trusted);
  // Only the project's own page repeats that everything is as expected.
  await open("hooks");
  assert.doesNotMatch(textOf(), TEXT.trusted);
  assert.equal(button(TEXT.change), undefined);

  await open("project-overview");
  await press(TEXT.change);
  await press(TEXT.viewOnly);
  assert.deepEqual(written.at(-1), [PROJECT, "untrusted"]);
  assert.match(textOf(), TEXT.notice);

  // Another window decides while this one is open.
  await update(() => decide("trusted"));
  assert.doesNotMatch(textOf(), TEXT.notice);
  await update(() => decide("unknown"));
  assert.match(textOf(), TEXT.notice);

  for (const module of [
    "general",
    "config",
    "personalization",
    "digital-humans",
    "capabilities",
    "mcp",
    "hooks",
    "connections",
    "data-sources",
  ] as const) {
    await open(module);
    assert.match(textOf(), TEXT.notice, module);
  }
  // Instruction files are read whatever the decision is; plugins and skills are the user's own.
  for (const module of ["instructions", "plugins-skills"] as const) {
    await open(module);
    assert.doesNotMatch(textOf(), TEXT.notice, module);
  }
  await open("hooks", null);
  assert.doesNotMatch(textOf(), TEXT.notice);
}

/** The pages where the user picks the project inside the page. */
async function pickedProjects() {
  const { AgentsSection } = await import("../settings/AgentsSection");
  const { SandboxSection } = await import("../settings/SandboxSection");
  const { EnvironmentSection } = await import("../settings/AdvancedSections");
  const pick = async (page: React.ReactNode) => {
    level = "untrusted";
    await show(page);
    assert.doesNotMatch(textOf(), TEXT.notice);
    const row = nodes(container).find(
      (node) => node.tagName === "BUTTON" && textOf(node).includes(PROJECT),
    );
    await update(() => props(row).onClick({ currentTarget: row }));
    assert.match(textOf(), TEXT.notice);
  };
  const field = (value: string) =>
    nodes(container).find(
      (node) => /^(INPUT|TEXTAREA)$/.test(node.tagName) && props(node).value === value,
    );
  /** Edit a field, trust the project from the notice, and still find the edit there. */
  const editThenTrust = async (value: string) => {
    const target = field(value);
    assert.ok(target, `No field holding ${value}`);
    await update(() => props(target).onChange({ target: { value: "draft" } }));
    await press(TEXT.trust);
    await press(TEXT.trustContinue);
    assert.doesNotMatch(textOf(), TEXT.notice);
    assert.ok(field("draft"), "Trusting the project keeps what was typed");
  };

  bridge.getModelCatalog = async () => [];
  bridge.listAgents = async () => [
    { name: "reviewer", description: "Reviews changes", systemPrompt: "Review.", source: "user" },
  ];
  await pick(<AgentsSection projects={[project]} />);
  const agent = nodes(container).find((node) => node.tagName === "LI");
  await update(() => props(agent).onClick());
  await editThenTrust("Reviews changes");

  stored = { sandbox: { mode: "seatbelt", writableRoots: ["/stored"] } };
  for (const [page, value, save] of [
    [
      <SandboxSection key="sandbox" projects={[project]} />,
      "/stored",
      en ? "Save sandbox settings" : "保存沙箱设置",
    ],
    [
      <EnvironmentSection key="environment" projects={[project]} />,
      "project",
      en ? "Save local environment" : "保存本地环境",
    ],
  ] as const) {
    await pick(page);
    await editThenTrust(value);
    await update(() => decide("untrusted"));
    await press(save);
    assert.ok(textOf().includes(TEXT.waiting));
    assert.doesNotMatch(textOf(), TEXT.saved);
    await update(() => decide("trusted"));
    assert.ok(!textOf().includes(TEXT.waiting));
    assert.match(textOf(), TEXT.saved);
  }
}

/** Saving says whether what was saved is in effect. */
async function saves() {
  const { TextConnectionsPanel } = await import("../settings/TextConnectionsPanel");
  const { ConnectionsSection } = await import("../settings/AdvancedSections");
  const { DataSourcesModule } = await import("../settings/DataSourcesModule");
  const { DigitalHumansSection } = await import("../settings/DigitalHumansSection");
  const { DigitalHumansView } = await import("../digital-humans/DigitalHumansView");
  const saying = async (page: React.ReactNode, save: () => Promise<void>, applied: string) => {
    for (const [decision, message] of [
      ["untrusted", TEXT.waiting],
      ["trusted", applied],
    ] as const) {
      level = decision;
      await show(page);
      await save();
      assert.equal(loadToastHistory().at(-1)?.message, message);
    }
  };

  bridge.getModelCatalog = async () => [
    { id: "fixture", tag: "text", displayName: "Fixture", needsKey: true },
  ];
  const panel = { scope: "project", activeProjectPath: PROJECT } as const;
  const save = () => press(en ? "Save" : "保存");
  const saved = en ? "Saved" : "已保存";
  await saying(
    <TextConnectionsPanel {...panel} />,
    async () => {
      stored = {};
      await update(() => decide(level));
      await press(en ? "Add" : "添加");
    },
    en ? "Added fixture" : "已添加 fixture",
  );
  await saying(<TextConnectionsPanel {...panel} />, save, saved);
  await saying(
    <TextConnectionsPanel {...panel} />,
    async () => {
      const picker = nodes().find((node) => props(node).role === "combobox");
      await update(() => ownerProps(picker, "onSetAux").onSetAux("fixture"));
    },
    en ? "Background-task model set to fixture" : "后台任务模型已设为 fixture",
  );
  await saying(<ConnectionsSection {...panel} />, save, saved);

  bridge.listSourceCatalog = async () => [
    { id: "docs", kind: "mcp-resource", label: "Docs", adapterConfig: {}, enabled: true },
  ];
  bridge.listSourceScopes = async () => [{ id: "alpha", label: "Alpha" }];
  bridge.projectSourceAccess = async () => ({ access: [], bindings: [], uploads: [] });
  bridge.bindProjectSource = async () => undefined;
  await saying(
    <DataSourcesModule scope="project" projectId="project" projects={[project]} />,
    async () => {
      const picker = nodes().find(
        (node) => props(node)["aria-label"] === (en ? "Data source" : "数据源"),
      );
      await update(() => ownerProps(picker, "options").onChange("docs"));
      const scope = nodes().find((node) => props(node)["data-scope-id"] === "alpha");
      await update(() => ownerProps(scope, "onCheckedChange").onCheckedChange(true));
      await press(en ? "Bind selected scopes" : "绑定所选范围");
    },
    en ? "Data source bound" : "已绑定数据源",
  );

  const profile = {
    name: "researcher",
    label: "Research Partner",
    basePreset: "general",
    plugins: [],
    skills: [],
    mcp: [],
    agents: [],
    portableMemory: false,
  };
  // Main reports the default that applies, so a project without trust shows none.
  bridge.listProfiles = async () => [{ ...profile, active: level === "trusted" && adopted }];
  bridge.listProfileCatalog = async () => [];
  bridge.listDigitalHumanTeams = async () => [];
  bridge.listProfileRepos = async () => [];
  bridge.previewProfileRequirements = async () => ({
    needsInstall: false,
    willRun: [],
    warnings: [],
    blockers: [],
  });
  bridge.previewProfileSwitch = async () => ({
    revision: "a".repeat(64),
    target: { kind: "project", projectId: "project" },
    before: null,
    after: null,
    instruction: { changed: null, beforeLength: null, afterLength: 0 },
    memory: { before: null, after: null },
    capabilities: [],
    missingDeclarations: [],
    sources: { before: [], after: [] },
    exclusiveSkillsOnly: false,
  });
  bridge.adoptProfileSwitch = async () => {
    adopted = true;
    return { status: "adopted" };
  };
  let adopted = false;
  const target = { projectId: "project" };
  const makeDefault = en ? "Set as project default" : "设为项目默认";
  for (const [page, choose, isDefault] of [
    [
      <DigitalHumansSection scope="project" configurationTarget={target} projectPath={PROJECT} />,
      () => press(makeDefault),
      () => !button(makeDefault),
    ],
    [
      <DigitalHumansView
        configurationTarget={target}
        projectPath={PROJECT}
        projectName="Project"
        onUse={() => undefined}
      />,
      () => {
        const card = nodes().find((node) => props(node)["data-digital-human-card"]);
        return update(() => ownerProps(card, "onToggleDefault").onToggleDefault(null));
      },
      () => !textOf().includes(en ? "No default digital human" : "未设置默认数字人"),
    ],
  ] as const) {
    await saying(
      page,
      async () => {
        adopted = false;
        await update(() => decide(level));
        await choose();
        await press(en ? "Apply reviewed change" : "确认采用");
      },
      en ? "Default digital human configuration applied." : "默认数字人配置已采用。",
    );
    // The page follows a decision made anywhere.
    assert.equal(isDefault(), true);
    await update(() => decide("untrusted"));
    assert.equal(isDefault(), false);
    await update(() => decide("trusted"));
    assert.equal(isDefault(), true);
  }
}

/** Pages of their own that save into the project. */
async function ownPages() {
  const { DigitalHumansView } = await import("../digital-humans/DigitalHumansView");
  const { PanelsTab } = await import("../extensions/PanelsTab");
  for (const page of [
    <DigitalHumansView
      configurationTarget={{ projectId: "project" }}
      projectPath={PROJECT}
      projectName="Project"
      onUse={() => undefined}
    />,
    <PanelsTab cwd={PROJECT} activeProjectPath={PROJECT} query="" />,
  ]) {
    level = "untrusted";
    await show(page);
    assert.match(textOf(), TEXT.notice);
    await press(TEXT.trust);
    await press(TEXT.trustContinue);
    assert.doesNotMatch(textOf(), TEXT.notice);
  }
}

const scenarios: Record<string, () => Promise<void>> = {
  "settings-pages": settingsPages,
  "picked-projects": pickedProjects,
  saves,
  "own-pages": ownPages,
};
try {
  await scenarios[scenario]!();
} finally {
  await update(() => root.unmount());
  document.body.removeChild(container);
}
