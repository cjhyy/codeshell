import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readSettings, writeSettings } from "../../main/settings-service";
import type { DesktopHostStatus } from "../../preload/types";
import { saveProjects, type TrackedProject } from "../projects";
import { findAllByProp, reactPropsOf, textOf } from "../test-utils/focusFake";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";

// Radix decides its layout-effect implementation at import time.
ensureMiniDom();
const {
  EnvironmentSection,
  GitSection,
  HooksSection,
  ImageSettingsSection,
  InstructionFilesSection,
  PersonalizationSection,
  ResponsePrefsSection,
} = await import("./AdvancedSections");
const { AgentsSection } = await import("./AgentsSection");
const { PetExternalSessionsToggles } = await import("./DigitalHumansSection");
const { MemoryStoreView } = await import("./MemorySection");
const { PermissionSection } = await import("./PermissionSection");
const { SandboxSection } = await import("./SandboxSection");
const { DialogProvider } = await import("../ui/DialogProvider");
const { ToastProvider } = await import("../ui/ToastProvider");

const HOST_DOWN = "Desktop Host reconnecting (-32001)";
const USER = {
  hooks: [
    { event: "pre_tool_use", command: "guard-a" },
    { event: "post_tool_use", command: "audit-b" },
  ],
  disabledAgents: ["one", "two"],
  agent: {
    appendSystemPrompt: "my long custom instructions",
    responseLanguage: "zh",
    userProfile: "my profile",
    instructions: { compatClaude: false, compatCodex: false },
  },
  sandbox: { mode: "seatbelt", network: "deny", writableRoots: ["/w"], deniedReads: ["/secret"] },
  env: { KEEP: "1" },
  images: { detail: "low" },
  permissionMode: "accept_edits",
  git: { path: "/opt/tools/git" },
  pet: { externalSessions: { visible: { codex: false, "claude-code": false } } },
  memories: { autoExtract: false },
};
const PROJECT = {
  localEnvironment: {
    name: "Demo",
    setupScripts: { default: "make setup", macos: "brew bundle", linux: "", windows: "" },
    cleanupScripts: { default: "make clean", macos: "", linux: "", windows: "" },
    env: { TOKEN: "t" },
  },
};

let directory: string;
let userFile: string;
let projectFile: string;
let project: TrackedProject;
let hostDown = false;
let inFlight = 0;
let hostListeners: Set<(status: DesktopHostStatus) => void>;
let root: Root | undefined;
let container: HTMLElement;
const originalHome = process.env.CODE_SHELL_HOME;
const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

/** Every call goes to the real settings files, unless the desktop service is away. */
const host =
  <A extends unknown[], R>(call: (...args: A) => R | Promise<R>) =>
  async (...args: A): Promise<R> => {
    inFlight += 1;
    try {
      if (hostDown) throw new Error(HOST_DOWN);
      return await call(...args);
    } finally {
      inFlight -= 1;
    }
  };

async function settle(work: () => unknown = () => {}) {
  await act(async () => {
    await work();
  });
  let waiting: boolean;
  do {
    waiting = inFlight > 0;
    await act(async () => {
      for (let i = 0; i < 4; i += 1) await flushMicrotasks();
      if (waiting) await new Promise((resolve) => setTimeout(resolve, 1));
    });
  } while (waiting || inFlight > 0);
}

const show = (page: React.ReactElement | null) =>
  settle(() =>
    root?.render(
      <ToastProvider>
        <DialogProvider>{page}</DialogProvider>
      </ToastProvider>,
    ),
  );

async function mount(element: React.ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await show(element);
}

async function leave() {
  if (!root) return;
  const current = root;
  root = undefined;
  await settle(() => current.unmount());
  document.body.removeChild(container);
}

const tagged = (tag: string): any[] => {
  const visit = (node: any): any[] => [
    ...(node.tagName === tag ? [node] : []),
    ...Array.from(node.childNodes ?? []).flatMap(visit),
  ];
  return visit(container);
};
const button = (name: RegExp) => {
  const found = tagged("BUTTON").find((node) => name.test(textOf(node)));
  if (!found) throw new Error(`No button ${name}: ${tagged("BUTTON").map(textOf).join(" | ")}`);
  return found;
};
const switches = () =>
  findAllByProp(container, "role").filter((n) => reactPropsOf(n).role === "switch");
const event = (value?: string) => ({
  target: { value },
  defaultPrevented: false,
  preventDefault() {},
  stopPropagation() {},
  isPropagationStopped: () => true,
});
const click = (node: unknown) => settle(() => reactPropsOf(node).onClick(event()));
async function type(node: () => unknown, value: string) {
  await settle(() => reactPropsOf(node()).onChange(event(value)));
}
async function typeAndLeaveField(node: () => unknown, value: string) {
  await type(node, value);
  await settle(() => reactPropsOf(node()).onBlur(event()));
}
const locked = () => tagged("FIELDSET").some((node) => reactPropsOf(node).disabled === true);

interface Page {
  name: string;
  element: () => React.ReactElement;
  /** From the list of scopes into the form. */
  open?: () => Promise<void>;
  /** One edit, saved the way the page saves it. */
  edit: () => Promise<void>;
  part: (settings: any) => unknown;
  saved: unknown;
  edited: unknown;
  file?: "project";
}

const pages: Page[] = [
  {
    name: "hooks",
    element: () => <HooksSection scope="user" projectPath={null} />,
    edit: async () => {
      const command = () =>
        findAllByProp(container, "onKeyDown").find((n) => n.tagName === "INPUT");
      await type(command, "new-c");
      await settle(() => reactPropsOf(command()).onKeyDown({ key: "Enter" }));
    },
    part: (settings) => settings.hooks,
    saved: USER.hooks,
    edited: [...USER.hooks, { event: "pre_tool_use", command: "new-c" }],
  },
  {
    name: "custom instructions",
    element: () => <PersonalizationSection scope="user" activeProjectPath={null} />,
    edit: () => typeAndLeaveField(() => tagged("TEXTAREA")[0], "be brief"),
    part: (settings) => settings.agent,
    saved: USER.agent,
    edited: { ...USER.agent, appendSystemPrompt: "be brief" },
  },
  {
    name: "response preferences",
    element: () => <ResponsePrefsSection scope="user" activeProjectPath={null} />,
    edit: () => typeAndLeaveField(() => tagged("INPUT")[0], "en"),
    part: (settings) => settings.agent,
    saved: USER.agent,
    edited: { ...USER.agent, responseLanguage: "en" },
  },
  {
    name: "instruction files",
    element: () => <InstructionFilesSection scope="user" activeProjectPath={null} />,
    edit: () => click(switches()[0]),
    part: (settings) => settings.agent,
    saved: USER.agent,
    edited: { ...USER.agent, instructions: { compatClaude: true, compatCodex: false } },
  },
  {
    name: "sandbox",
    element: () => <SandboxSection projects={[]} />,
    open: () => click(button(/全局/)),
    edit: () => click(button(/保存/)),
    part: (settings) => settings.sandbox,
    saved: USER.sandbox,
    edited: USER.sandbox,
  },
  {
    name: "global environment",
    element: () => <EnvironmentSection projects={[]} />,
    edit: async () => {
      await type(() => tagged("TEXTAREA")[0], "KEEP=1\nNEW=2");
      await click(button(/保存/));
    },
    part: (settings) => settings.env,
    saved: USER.env,
    edited: { KEEP: "1", NEW: "2" },
  },
  {
    name: "project environment",
    element: () => <EnvironmentSection projects={[project]} />,
    open: () => click(button(/demo/)),
    edit: async () => {
      await type(() => tagged("INPUT")[0], "Renamed");
      await click(button(/保存/));
    },
    part: (settings) => settings.localEnvironment,
    saved: PROJECT.localEnvironment,
    edited: { ...PROJECT.localEnvironment, name: "Renamed" },
    file: "project",
  },
  {
    name: "sub-agents",
    element: () => <AgentsSection projects={[]} />,
    open: () => click(button(/全局/)),
    edit: async () => {
      const last = switches().at(-1);
      if (last) await click(last);
    },
    part: (settings) => settings.disabledAgents,
    saved: USER.disabledAgents,
    edited: ["one", "two", "three"],
  },
  {
    name: "image clarity",
    element: () => <ImageSettingsSection scope="user" activeProjectPath={null} />,
    edit: () => click(tagged("BUTTON")[3]),
    part: (settings) => settings.images,
    saved: USER.images,
    edited: { detail: "high" },
  },
  {
    name: "permission mode",
    element: () => <PermissionSection scope="user" activeProjectPath={null} />,
    edit: () => click(tagged("BUTTON")[0]),
    part: (settings) => settings.permissionMode,
    saved: USER.permissionMode,
    edited: "plan",
  },
  {
    name: "git path",
    element: () => <GitSection />,
    edit: () => typeAndLeaveField(() => tagged("INPUT")[0], "/usr/local/bin/git"),
    part: (settings) => settings.git,
    saved: USER.git,
    edited: { path: "/usr/local/bin/git" },
  },
  {
    name: "external sessions",
    element: () => <PetExternalSessionsToggles />,
    edit: () => click(switches()[0]),
    part: (settings) => settings.pet,
    saved: USER.pet,
    edited: { externalSessions: { visible: { codex: true, "claude-code": false } } },
  },
  {
    name: "memory extraction",
    element: () => <MemoryStoreView level="user" />,
    edit: () => click(switches()[0]),
    part: (settings) => settings.memories,
    saved: USER.memories,
    edited: { autoExtract: true },
  },
];

const fileOf = (page: Page) => (page.file === "project" ? projectFile : userFile);
const contentOf = (page: Page) => (page.file === "project" ? PROJECT : USER);
const onDisk = (page: Page) => page.part(JSON.parse(readFileSync(fileOf(page), "utf8")));
const text = (settings: unknown) => JSON.stringify(settings, null, 2);
const damage = (page: Page) => writeFileSync(fileOf(page), text(contentOf(page)).slice(0, -20));
const repair = async (page: Page, content: unknown = contentOf(page)) => {
  writeFileSync(fileOf(page), text(content));
  await settle(() => window.dispatchEvent(new Event("focus")));
};
const hostStatus = (status: DesktopHostStatus) =>
  settle(() => {
    hostDown = status !== "ready";
    for (const listener of [...hostListeners]) listener(status);
  });

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-settings-forms-")));
  process.env.CODE_SHELL_HOME = join(directory, "home");
  userFile = join(directory, "home", "settings.json");
  const path = join(directory, "demo");
  projectFile = join(path, ".code-shell", "settings.json");
  mkdirSync(join(directory, "home"), { recursive: true });
  mkdirSync(join(path, ".code-shell"), { recursive: true });
  writeFileSync(userFile, text(USER));
  writeFileSync(projectFile, text(PROJECT));
  const main = { id: "root-1", path, name: "demo", addedAt: 1 };
  project = { ...main, id: "project-1", roots: [main], primaryRootId: main.id };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  saveProjects([project]);
  hostDown = false;
  inFlight = 0;
  hostListeners = new Set();
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    writable: true,
    value: {
      getSettings: host((scope: "user") => readSettings(scope)),
      updateSettings: host((scope: "user", patch: Record<string, unknown>) =>
        writeSettings(scope, patch),
      ),
      getConfigurationSettings: host(() => readSettings("project", project.path)),
      updateConfigurationSettings: host((_target: unknown, patch: Record<string, unknown>) =>
        writeSettings("project", patch, project.path),
      ),
      listPluginHooks: host(() => []),
      listAgents: host(() =>
        ["one", "two", "three"].map((name) => ({
          name,
          description: name,
          source: "user",
          systemPrompt: "",
          filePath: `/fixture/${name}.md`,
        })),
      ),
      getModelCatalog: host(() => []),
      checkGit: host(() => ({ available: false })),
      listMemory: async () => [],
      listPendingMemory: async () => [],
      onDesktopHostStatus: (listener: (status: DesktopHostStatus) => void) => {
        hostListeners.add(listener);
        listener(hostDown ? "reconnecting" : "ready");
        return () => hostListeners.delete(listener);
      },
      log() {},
    },
  });
});

afterEach(async () => {
  await leave();
  saveProjects([]);
  if (originalHome === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = originalHome;
  if (originalLocalStorage) Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
  rmSync(directory, { recursive: true, force: true });
});

describe.each(pages)("$name", (page) => {
  test("nothing is saved until the desktop service answers again", async () => {
    // A list of scopes needs no settings; the form behind it does.
    if (!page.open) hostDown = true;
    await mount(page.element());
    hostDown = true;
    await page.open?.();
    expect(locked()).toBe(true);
    expect(textOf(container)).toContain(HOST_DOWN);

    await page.edit();
    await hostStatus("ready");
    expect(locked()).toBe(false);
    expect(textOf(container)).not.toContain(HOST_DOWN);
    expect(onDisk(page)).toEqual(page.saved);

    await page.edit();
    expect(onDisk(page)).toEqual(page.edited);
    await leave();
    expect(onDisk(page)).toEqual(page.edited);
  });

  test("nothing is saved over a damaged file the user repairs", async () => {
    damage(page);
    await mount(page.element());
    await page.open?.();
    expect(locked()).toBe(true);
    expect(textOf(container)).toContain("settings.json");

    await page.edit();
    await repair(page);
    expect(locked()).toBe(false);
    await leave();
    expect(onDisk(page)).toEqual(page.saved);
  });

  test("a refused save is said, and saves once the file is repaired", async () => {
    await mount(page.element());
    await page.open?.();
    expect(locked()).toBe(false);
    damage(page);
    await page.edit();
    expect(textOf(container)).toContain("settings.json");

    await repair(page);
    await page.edit();
    expect(onDisk(page)).toEqual(page.edited);
  });
});

test("the memory switch is read when the view turns to the user's own memory", async () => {
  await mount(<MemoryStoreView level="project" cwd={project.path} />);
  await show(<MemoryStoreView level="user" />);
  expect(locked()).toBe(false);
  expect(reactPropsOf(switches()[0])["aria-checked"]).toBe(USER.memories.autoExtract);
});

for (const source of ["here", "another window"]) {
  test("a late Git probe cannot replace the path chosen in " + source, async () => {
    let finish!: () => void;
    Object.assign(window.codeshell, {
      checkGit: () =>
        new Promise((resolve) => {
          finish = () => resolve({ available: true, path: "/detected/git" });
        }),
    });
    await mount(<GitSection />);
    const input = () => tagged("INPUT")[0];
    const chosen = "/chosen/git";
    if (source === "here") await typeAndLeaveField(input, chosen);
    else await writeSettings("user", { git: { path: chosen } });
    await settle(() => finish());
    await leave();
    expect(JSON.parse(readFileSync(userFile, "utf8")).git.path).toBe(chosen);
  });
}

test("a settings refresh keeps an agent draft and updates only the fields the user edited", async () => {
  const row = {
    name: "three",
    source: "user",
    systemPrompt: "saved",
    filePath: "/fixture/three.md",
  };
  let description = "initial";
  let submitted: unknown;
  Object.assign(window.codeshell, {
    listAgents: host(() => [{ ...row, description }]),
    saveAgent: host((definition: unknown) => {
      submitted = definition;
      return { ...row, description };
    }),
  });
  await mount(<AgentsSection projects={[]} />);
  await click(button(/全局/));
  await click(tagged("LI").find((node) => textOf(node).includes("three")));
  const prompt = () => tagged("TEXTAREA")[0];
  await type(prompt, "draft");
  description = "elsewhere";
  for (const name of ["codeshell:files-changed", "codeshell:settings-changed"]) {
    await settle(() => window.dispatchEvent(new Event(name)));
    expect(reactPropsOf(prompt()).value).toBe("draft");
  }
  await click(button(/保存/));
  expect(submitted).toMatchObject({
    systemPrompt: "draft",
    edit: { name: "three", filePath: row.filePath, fields: ["systemPrompt"] },
  });
});

describe("an edit the settings file refused", () => {
  const instructions = pages.find((page) => page.name === "custom instructions")!;
  const elsewhere = { ...USER, agent: { ...USER.agent, appendSystemPrompt: "edited elsewhere" } };
  const typed = () => reactPropsOf(tagged("TEXTAREA")[0]).value;
  const refuseEdit = async () => {
    await mount(instructions.element());
    damage(instructions);
    await instructions.edit();
    expect(typed()).toBe("be brief");
  };

  test("is saved on leaving the page once the file is back", async () => {
    await refuseEdit();
    await repair(instructions);
    await show(null);
    expect(onDisk(instructions)).toEqual(instructions.edited);
    expect(textOf(container)).toBe("");
  });

  test("never replaces what the file holds by then", async () => {
    await refuseEdit();
    await repair(instructions, elsewhere);
    await show(null);
    expect(onDisk(instructions)).toEqual(elsewhere.agent);
    expect(textOf(container)).toContain("设置在文件里已经变了");
  });

  test("goes on from what the file holds by then", async () => {
    await refuseEdit();
    await repair(instructions, elsewhere);
    await instructions.edit();
    expect(onDisk(instructions)).toEqual(elsewhere.agent);
    expect(textOf(container)).toContain("设置在文件里已经变了");
    expect(typed()).toBe("be brief");

    await click(button(/重新读取/));
    expect(typed()).toBe("edited elsewhere");
    await instructions.edit();
    expect(onDisk(instructions)).toEqual(instructions.edited);
  });

  test("is said even after the page was left", async () => {
    await refuseEdit();
    await show(null);
    expect(textOf(container)).toContain("settings.json");
  });

  test("puts a switch back", async () => {
    await mount(<InstructionFilesSection scope="user" activeProjectPath={null} />);
    damage(instructions);
    await click(switches()[0]);
    expect(reactPropsOf(switches()[0])["aria-checked"]).toBe(false);
    expect(locked()).toBe(true);
  });
});

test("the permission editor identifies the damaged rule without displaying its value", async () => {
  writeFileSync(userFile, JSON.stringify({
    ...USER,
    permissions: { rules: [{ tool: "Write", decision: "private-value" }] },
  }));
  await mount(<PermissionSection scope="user" activeProjectPath={null} />);
  expect(textOf(container)).toContain("permissions.rules[0].decision");
  expect(textOf(container)).toContain("settings.json");
  expect(textOf(container)).not.toContain("private-value");
  expect(locked()).toBe(false);
});

test("the sandbox editor points to the network setting and keeps usable fields", async () => {
  writeFileSync(userFile, JSON.stringify({ ...USER, sandbox: { ...USER.sandbox, network: 42 } }));
  await mount(<SandboxSection projects={[]} />);
  await click(button(/全局/));
  expect(textOf(container)).toContain("sandbox.network");
  expect(textOf(container)).toContain("settings.json");
  expect(locked()).toBe(false);
});

test("pending memory buttons address the selected ID even with identical names", async () => {
  const decisions: string[] = [];
  Object.assign(window.codeshell, {
    listPendingMemory: async () =>
      ["first", "second"].map((id) => ({
        id,
        fileName: id + ".md",
        name: "same",
        originProject: id,
        content: id,
      })),
    approvePendingMemory: async (id: string) => decisions.push("approve " + id),
    demotePendingMemory: async (id: string) => decisions.push("demote " + id),
    rejectPendingMemory: async (id: string) => decisions.push("reject " + id),
  });
  await mount(<MemoryStoreView level="user" />);
  for (const label of ["批准", "降级", "拒绝"]) {
    const buttons = tagged("BUTTON").filter((n) => reactPropsOf(n).title?.startsWith(label));
    await click(buttons[1]);
  }
  expect(decisions).toEqual(["approve second", "demote second", "reject second"]);
});

test("normal deletion and auto cleanup use the selected filename for duplicate memory names", async () => {
  const removed: string[] = [];
  const rows = ["pinned", "auto"].map((id) => ({
    name: "same",
    id,
    fileName: id + ".md",
    pinned: id === "pinned",
    origin: "auto",
    type: "user",
    scope: "user",
    level: "user",
    description: id,
  }));
  Object.assign(window.codeshell, {
    listMemory: async () => rows,
    deleteMemory: async (_level: string, _scope: string, key: string) => removed.push(key),
  });
  await mount(<MemoryStoreView level="user" confirmDialog={async () => true} />);
  await click(tagged("BUTTON").filter((n) => reactPropsOf(n).title === "删除")[1]);
  await click(button(/清理自动提取/));
  await click(button(/清理已选/));
  expect(removed).toEqual(["auto.md", "auto.md"]);
});
