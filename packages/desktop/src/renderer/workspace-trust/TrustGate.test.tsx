import { afterEach, beforeEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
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
let answer: () => Promise<"trusted" | "untrusted" | "unknown">;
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

async function settle() {
  for (let i = 0; i < 4; i += 1) await flushMicrotasks();
}

async function mount(projectPath: string | null, promptWhenUntrusted = false) {
  await act(async () => {
    root?.render(
      <TrustGate
        projectPath={projectPath}
        promptWhenUntrusted={promptWhenUntrusted}
        onDecide={() => undefined}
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
  answer = async () => "trusted";
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    writable: true,
    value: {
      getTrust: (path: string) => {
        reads.push(path);
        return answer();
      },
      getTrustRisks: async () => ({
        permissionRules: 0,
        envKeys: [],
        hooks: 0,
        mcpServers: [],
        setupScripts: false,
      }),
      setTrust: async () => undefined,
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
