import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { __setTrustFileForTest, getTrust, setTrust } from "@cjhyy/code-shell-host/project-trust";
import { textOf } from "../test-utils/focusFake";
import type { ProjectTrustSummary } from "@cjhyy/code-shell-core/internal";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { ToastProvider } from "../ui/ToastProvider";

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
function dialog(): { children?: React.ReactNode } | undefined {
  const key = Object.keys(container ?? {}).find((name) => name.startsWith("__reactContainer$"));
  const visit = (fiber: any): any => {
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

const dialogOpen = () => !!dialog();

function elements(node: React.ReactNode): React.ReactElement<any>[] {
  return React.Children.toArray(node).flatMap((child) =>
    React.isValidElement<any>(child) ? [child, ...elements(child.props.children)] : [],
  );
}

const label = (node: React.ReactNode): string =>
  React.Children.toArray(node)
    .map((child) =>
      React.isValidElement<any>(child) ? label(child.props.children) : String(child),
    )
    .join("");

const dialogText = () => label(dialog()?.children);

const buttons = () =>
  elements(dialog()?.children).filter((element) => typeof element.props.onClick === "function");

const alertText = () =>
  elements(dialog()?.children)
    .filter((element) => element.props.role === "alert")
    .map((element) => label(element.props.children))
    .join("");

async function press(name: RegExp) {
  const button = buttons().find((element) => name.test(label(element.props.children)));
  if (!button)
    throw new Error(`No button ${name}: ${buttons().map((b) => label(b.props.children))}`);
  await settle(() => button.props.onClick());
}

/** Calls that reach the real registry finish in their own time. */
let inFlight = 0;
const tracked =
  <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
  async (...args: A): Promise<R> => {
    inFlight += 1;
    try {
      return await call(...args);
    } finally {
      inFlight -= 1;
    }
  };

async function settle(work: () => void) {
  await act(async () => work());
  let waiting: boolean;
  do {
    waiting = inFlight > 0;
    await act(async () => {
      for (let i = 0; i < 4; i += 1) await flushMicrotasks();
      if (waiting) await new Promise((resolve) => setTimeout(resolve, 1));
    });
  } while (waiting || inFlight > 0);
}

async function mount(
  projectPath: string | null,
  promptWhenUntrusted = false,
  onCancel?: () => void,
) {
  await settle(() =>
    root?.render(
      <ToastProvider>
        <TrustGate
          projectPath={projectPath}
          promptWhenUntrusted={promptWhenUntrusted}
          onCancel={onCancel}
          onDecide={(level) => decided.push(level)}
        />
      </ToastProvider>,
    ),
  );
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
  await settle(() => root?.unmount());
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

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "while the trust registry cannot be read or written",
  () => {
    let directory: string;
    let registry: string;
    let project: string;
    let other: string;
    const saved = () => JSON.parse(readFileSync(registry, "utf8"));

    beforeEach(async () => {
      directory = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-trust-gate-")));
      registry = join(directory, "desktop", "trust.json");
      [project, other] = ["project", "other"].map((name) => join(directory, name)) as [
        string,
        string,
      ];
      mkdirSync(project);
      mkdirSync(other);
      __setTrustFileForTest(registry);
      Object.assign(window.codeshell, {
        getTrust: tracked(getTrust),
        setTrust: tracked(async (path: string, level: "trusted" | "untrusted") =>
          setTrust(path, level),
        ),
      });
      await setTrust(other, "trusted");
    });

    afterEach(() => {
      chmodSync(join(directory, "desktop"), 0o700);
      chmodSync(registry, 0o600);
      __setTrustFileForTest(null);
      rmSync(directory, { recursive: true, force: true });
    });

    test("a trusted project is not asked about again", async () => {
      await setTrust(project, "trusted");
      await mount(project);
      expect(dialogOpen()).toBe(false);

      chmodSync(registry, 0o000);
      await mount(null);
      await mount(project);
      expect(dialogOpen()).toBe(false);
      expect(knownTrustLevel(project)).toBe("trusted");

      chmodSync(registry, 0o600);
      expect(saved()).toEqual({ [project]: "trusted", [other]: "trusted" });
    });

    test("an undecided project says why and can still be opened view-only", async () => {
      chmodSync(registry, 0o000);
      await mount(project);
      expect(dialogOpen()).toBe(true);
      expect(alertText()).toContain("EACCES");

      await press(/仅查看/);
      expect(dialogOpen()).toBe(false);
      expect(decided).toEqual(["untrusted"]);
      // Nothing was decided about the project: the saved answers are untouched, and the
      // question comes once they can be read.
      chmodSync(registry, 0o600);
      expect(saved()).toEqual({ [other]: "trusted" });
      await mount(null);
      await mount(project);
      expect(dialogOpen()).toBe(true);
      expect(alertText()).toBe("");
    });

    test("view-only goes on when the answer cannot be saved", async () => {
      await mount(project);
      expect(dialogOpen()).toBe(true);
      chmodSync(join(directory, "desktop"), 0o500);

      // Trusting needs a saved answer, so that choice stays open with its error.
      await press(/信任并继续/);
      expect(dialogOpen()).toBe(true);
      expect(alertText()).toContain("EACCES");
      expect(decided).toEqual([]);

      await press(/仅查看/);
      expect(dialogOpen()).toBe(false);
      expect(decided).toEqual(["untrusted"]);
      expect(textOf(container)).toContain("EACCES");
      expect(knownTrustLevel(project)).toBeUndefined();

      // The answer holds while this window is open instead of blocking it on every visit.
      await mount(null);
      await mount(project);
      expect(dialogOpen()).toBe(false);
      expect(saved()).toEqual({ [other]: "trusted" });
    });
  },
);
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
