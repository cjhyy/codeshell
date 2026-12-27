import { afterEach, beforeEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ProjectTrustSummary } from "@cjhyy/code-shell-core/internal";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";

// Radix decides its layout-effect implementation at import time.
ensureMiniDom();
// App-level tests replace "./workspace-trust/TrustGate" with mock.module, and
// Bun shares that registry within a shard: load the real module explicitly.
// @ts-expect-error Bun supports query-suffixed TypeScript module imports.
const { TrustGate } = await import("./TrustGate.tsx?trust-gate-test");
const { knownTrustLevel, rememberTrustLevel, resetTrustDecisionCacheForTests } =
  await import("./trustDecisionCache");

const ROOT = "/fixture/trusted-project";
const TIMEOUT = "Desktop Host request timed out: projects/trust (-32011)";
const NOTHING: ProjectTrustSummary = {
  permissionRules: 0,
  hooks: 0,
  setupScripts: false,
  mcpServers: [],
  envKeys: [],
  credentialEnvKeys: [],
  credentialsWithoutAsking: false,
  modelConnections: [],
  sandbox: false,
  capabilities: [],
  panels: [],
  otherSettings: [],
  agents: [],
  unreadable: [],
};

class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, String(value));
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
  clear() {
    this.values.clear();
  }
}

let root: Root | null = null;
let container: HTMLElement | null = null;
let reads: string[] = [];
let writes: string[][] = [];
let decided: string[] = [];
let answer: () => Promise<"trusted" | "untrusted" | "unknown">;
let summary: () => Promise<ProjectTrustSummary>;
const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

// Another file in the same Bun shard may import Radix before a DOM exists,
// which leaves its Portal unmounted. Observe the gate's own Dialog element
// through React's fiber tree instead of the portal's DOM.
function dialogProps(): { children?: React.ReactNode } | undefined {
  const key = Object.keys(container ?? {}).find((name) => name.startsWith("__reactContainer$"));
  const visit = (fiber: any): { children?: React.ReactNode } | undefined => {
    for (let node = fiber; node; node = node.sibling) {
      const props = node.memoizedProps;
      if (props?.open === true && "onOpenChange" in props) return props;
      const inner = visit(node.child);
      if (inner) return inner;
    }
    return undefined;
  };
  // The container keeps the initial HostRoot fiber; its FiberRoot knows the
  // currently committed tree.
  return key ? visit((container as any)[key].stateNode.current) : undefined;
}

const dialogOpen = () => dialogProps() !== undefined;

/** What the open dialog says, from the elements the gate gave it. */
function dialogText(): string {
  const words: string[] = [];
  const collect = (node: React.ReactNode): void => {
    if (typeof node === "string" || typeof node === "number") words.push(String(node));
    else if (Array.isArray(node)) node.forEach(collect);
    else if (React.isValidElement(node))
      collect((node.props as { children?: React.ReactNode }).children);
  };
  collect(dialogProps()?.children);
  return words.join("\n");
}

/** Press the open dialog's button with this label. */
async function press(label: RegExp) {
  const find = (node: React.ReactNode): (() => void) | undefined => {
    if (Array.isArray(node)) return node.map(find).find(Boolean);
    if (!React.isValidElement(node)) return undefined;
    const props = node.props as { children?: React.ReactNode; onClick?: () => void };
    if (props.onClick) return label.test(String(props.children)) ? props.onClick : undefined;
    return find(props.children);
  };
  const onClick = find(dialogProps()?.children);
  if (!onClick) throw new Error(`No button ${label} in the open dialog`);
  await act(async () => {
    onClick();
    await settle();
  });
}

async function settle() {
  for (let i = 0; i < 4; i += 1) await flushMicrotasks();
}

async function mount(
  projectPath: string | null,
  promptWhenUntrusted = false,
  onCancel?: () => void,
) {
  await act(async () => {
    root?.render(
      <TrustGate
        projectPath={projectPath}
        promptWhenUntrusted={promptWhenUntrusted}
        onDecide={(level: string) => decided.push(level)}
        onCancel={onCancel}
      />,
    );
    await settle();
  });
}

beforeEach(() => {
  ensureMiniDom();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: new MemoryStorage(),
  });
  resetTrustDecisionCacheForTests();
  reads = [];
  writes = [];
  decided = [];
  answer = async () => "trusted";
  summary = async () => NOTHING;
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    writable: true,
    value: {
      getTrust: (path: string) => {
        reads.push(path);
        return answer();
      },
      getTrustRisks: () => summary(),
      setTrust: async (path: string, level: string) => {
        writes.push([path, level]);
      },
    },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
    await settle();
  });
  if (container) document.body.removeChild(container);
  root = null;
  container = null;
  resetTrustDecisionCacheForTests();
  if (originalLocalStorage) Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

test("a timed-out re-read of a known trusted project stays quiet", async () => {
  await mount(ROOT);
  expect(knownTrustLevel(ROOT)).toBe("trusted");
  expect(dialogOpen()).toBe(false);

  answer = async () => {
    throw new Error(TIMEOUT);
  };
  await mount(null);
  await mount(ROOT);
  expect(reads).toEqual([ROOT, ROOT]);
  expect(dialogOpen()).toBe(false);
  // The failure never changes the known decision.
  expect(knownTrustLevel(ROOT)).toBe("trusted");
});

test("a failed read with no known decision still shows the blocking read error", async () => {
  answer = async () => {
    throw new Error(TIMEOUT);
  };
  await mount(ROOT);
  expect(dialogOpen()).toBe(true);
  expect(knownTrustLevel(ROOT)).toBeUndefined();
});

test("a known untrusted root that must re-prompt still shows the read error", async () => {
  rememberTrustLevel(ROOT, "untrusted");
  answer = async () => {
    throw new Error(TIMEOUT);
  };
  await mount(ROOT, true);
  expect(dialogOpen()).toBe(true);
});

test("a successful read always replaces the cached decision", async () => {
  rememberTrustLevel(ROOT, "trusted");
  answer = async () => "unknown";
  await mount(ROOT);
  expect(knownTrustLevel(ROOT)).toBeUndefined();
  expect(dialogOpen()).toBe(true);
});

test.each([
  ["zh", /会话权限/, /仅查看（不启用项目设置）/, /拒绝/],
  ["en", /session's permission mode/, /View only \(project settings off\)/, /\bden(y|ied)\b/i],
] as const)(
  "says what stays off without trust and that tools follow the session (%s)",
  async (language, asking, choice, refusing) => {
    localStorage.setItem("codeshell.uiLanguage", language);
    answer = async () => "unknown";
    await mount(ROOT);
    expect(dialogText()).toMatch(choice);
    expect(dialogText()).toMatch(asking);
    // No tool is refused for lack of trust; the Session's permission decides.
    expect(dialogText()).not.toMatch(refusing);
  },
);

test.each([
  [
    "zh",
    [
      /默认权限: 完全访问权限/,
      /凭据文件注入的环境变量: TEAM_TOKEN/,
      /使用凭据时不再询问/,
      /模型连接.*: team-model/,
      /沙箱设置/,
      /插件与能力开关: team-plugin/,
      /启用的面板: team-panel/,
      /其他设置: search/,
      /使用 Claude Code 时生效: 3 个钩子.*MCP 服务器 repo-tools.*apiKeyHelper/,
      /使用 Codex 时生效: MCP 服务器 repo/,
      /读不懂.*: \.mcp\.json/,
    ],
  ],
  [
    "en",
    [
      /Default permission of new sessions: Full access/,
      /credentials file: TEAM_TOKEN/,
      /credentials without asking/,
      /Model connections.*: team-model/,
      /Sandbox settings/,
      /capability switches: team-plugin/,
      /Enabled panels: team-panel/,
      /Other settings: search/,
      /When you use Claude Code: 3 hook.*MCP servers repo-tools.*apiKeyHelper/,
      /When you use Codex: MCP servers repo/,
      /Could not read.*: \.mcp\.json/,
    ],
  ],
] as const)("names what the project carries before asking (%s)", async (language, lines) => {
  localStorage.setItem("codeshell.uiLanguage", language);
  answer = async () => "unknown";
  summary = async () => ({
    ...NOTHING,
    defaultPermission: "bypass",
    credentialEnvKeys: ["TEAM_TOKEN"],
    credentialsWithoutAsking: true,
    modelConnections: ["team-model"],
    sandbox: true,
    capabilities: ["team-plugin"],
    panels: ["team-panel"],
    otherSettings: ["search"],
    agents: [
      {
        agent: "claude-code",
        hooks: 3,
        mcpServers: ["repo-tools"],
        commands: ["apiKeyHelper"],
        otherSettings: [],
      },
      { agent: "codex", hooks: 0, mcpServers: ["repo"], commands: [], otherSettings: [] },
    ],
    unreadable: [".mcp.json"],
  });
  await mount(ROOT);
  for (const line of lines) expect(dialogText()).toMatch(line);
});

test.each([
  ["zh", /没有自带会自动生效的配置/, /无法列出此项目自带的配置/],
  ["en", /no config that takes effect on its own/, /Could not list the config/],
] as const)(
  "tells an empty list from one it could not make (%s)",
  async (language, none, failed) => {
    localStorage.setItem("codeshell.uiLanguage", language);
    answer = async () => "unknown";
    await mount(ROOT);
    expect(dialogText()).toMatch(none);
    expect(dialogText()).not.toMatch(failed);

    await mount(null);
    summary = async () => {
      throw new Error(TIMEOUT);
    };
    await mount(ROOT);
    expect(dialogText()).toMatch(failed);
    expect(dialogText()).not.toMatch(none);
  },
);

test("opened to change a decision, it asks whatever that is and can be left alone", async () => {
  for (const level of ["trusted", "untrusted"] as const) {
    rememberTrustLevel(ROOT, level);
    // The question needs no answer from a host that is slow right now.
    answer = async () => {
      throw new Error(TIMEOUT);
    };
    let left = 0;
    await mount(ROOT, false, () => {
      left += 1;
    });
    expect(dialogOpen()).toBe(true);
    expect(dialogText()).not.toMatch(/无法读取项目信任状态/);
    await press(/^取消$/);
    expect(left).toBe(1);
    expect(knownTrustLevel(ROOT)).toBe(level);
    await mount(null);
  }
  expect(writes).toEqual([]);

  await mount(ROOT, false, () => undefined);
  await press(/^信任并继续$/);
  await mount(null);
  await mount(ROOT, false, () => undefined);
  await press(/^仅查看/);
  expect(writes).toEqual([
    [ROOT, "trusted"],
    [ROOT, "untrusted"],
  ]);
  expect(decided).toEqual(["trusted", "untrusted"]);
  expect(knownTrustLevel(ROOT)).toBe("untrusted");
});

test("the question a project opens with offers no way around it", async () => {
  answer = async () => "unknown";
  await mount(ROOT);
  expect(dialogText()).toMatch(/信任并继续/);
  expect(dialogText()).not.toMatch(/取消/);
});
