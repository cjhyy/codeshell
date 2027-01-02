import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import type { ExternalRuntimeModelEntry } from "@cjhyy/code-shell-core/browser/session";
import type { RendererConfigurationTarget } from "../../shared/renderer-configuration";
import { ensureMiniDom, renderHook } from "../test-utils/renderHook";
import { useSessionCapabilities } from "./useSessionCapabilities";
import { installDesktopSessions } from "../session-connection";
import { historyBridge } from "../../../scripts/history-page-fixture";
import { connectDesktopSessions } from "../test-utils/connectSessions.fixture";
import { useWorkbenchModelSelection } from "./useWorkbenchModelSelection";

const row: ExternalRuntimeModelEntry = {
  key: "external-runtime/codex-app-server/local/demo",
  label: "Local",
  provider: "local",
  kind: "codex",
  maxContextTokens: 1000,
  supportsVision: false,
  presentationRevision: "approved",
};
const a = { projectId: "a" };
const b = { projectId: "b" };
let stored: PropertyDescriptor | undefined;
beforeEach(() => {
  ensureMiniDom();
  stored = Object.getOwnPropertyDescriptor(window, "codeshell");
});
afterEach(() => {
  if (stored) Object.defineProperty(window, "codeshell", stored);
  else Reflect.deleteProperty(window, "codeshell");
});

async function fixture() {
  const modelInfo = mock(
    async (_key: string, _target: RendererConfigurationTarget) =>
      row as ExternalRuntimeModelEntry | undefined,
  );
  let invalidate = () => {};
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: {
      externalRuntime: {
        modelInfo,
        onCatalogChanged: (listener: () => void) => {
          invalidate = listener;
          return () => {};
        },
      },
    },
  });
  const sessions = await connectDesktopSessions();
  const commit = mock((_option: { key: string }) => true);
  const unavailable = mock((_key: string) => {});
  let target: RendererConfigurationTarget = a;
  let available = true;
  const hook = await renderHook(() =>
    useWorkbenchModelSelection({
      target,
      available,
      bucket: "projectId" in target ? target.projectId : "draft",
      commit,
      unavailable,
    }),
  );
  const defer = () => {
    const pending = Promise.withResolvers<ExternalRuntimeModelEntry | undefined>();
    modelInfo.mockReturnValueOnce(pending.promise);
    return pending;
  };
  const choice = (option = row, signal = new AbortController().signal) =>
    hook.result.current(option, signal);
  return {
    hook,
    commit,
    modelInfo,
    unavailable,
    defer,
    choice,
    async close() {
      await hook.unmount();
      sessions.dispose();
    },
    invalidate: () => invalidate(),
    async change(next: RendererConfigurationTarget, enabled = true) {
      target = next;
      available = enabled;
      await hook.rerender();
    },
  };
}

test("selection reads the current workspace and preserves the saved choice on old or unqualified options", async () => {
  const f = await fixture();
  try {
    expect(await f.choice({ ...row, workspaceVersionExpiresAt: Date.now() - 1 })).toBe(false);
    expect(f.modelInfo).not.toHaveBeenCalled();
    for (const current of [undefined, { ...row, presentationRevision: "new-approval" }]) {
      f.modelInfo.mockResolvedValueOnce(current);
      expect(await f.choice()).toBe(false);
    }
    expect(f.commit).not.toHaveBeenCalled();
    expect(f.unavailable.mock.calls).toEqual([[row.key], [row.key], [row.key]]);
    expect(await f.choice()).toBe(true);
    expect(f.modelInfo).toHaveBeenLastCalledWith(row.key, a);
    expect(f.commit.mock.calls.map(([option]) => option)).toEqual([row]);
  } finally {
    await f.close();
  }
});

test("a round trip, canceled menu, revoked observation and superseding intent discard late reads", async () => {
  const f = await fixture();
  try {
    const first = f.defer();
    const inA = f.choice();
    await act(async () => {});
    await f.change(b);
    await f.change(a);
    first.resolve(row);
    expect(await inA).toBe(false);

    const canceled = f.defer();
    const menu = new AbortController();
    const waiting = f.choice(row, menu.signal);
    await act(async () => {});
    menu.abort();
    canceled.resolve(row);
    expect(await waiting).toBe(false);

    const revoked = f.defer();
    const awaitingRevocation = f.choice();
    await act(async () => {});
    f.invalidate();
    revoked.resolve(row);
    expect(await awaitingRevocation).toBe(false);
    expect(f.commit).not.toHaveBeenCalled();

    const pending = f.defer();
    const older = f.choice();
    await act(async () => {});
    const native = { ...row, key: "a-configured-model" };
    expect(await f.choice(native)).toBe(true);
    pending.resolve(row);
    expect(await older).toBe(false);
    expect(f.commit.mock.calls.map(([option]) => option)).toEqual([native]);
  } finally {
    await f.close();
  }
});

test("only a team lead requests cross-Session capabilities and a model switch replaces the hint", async () => {
  const requested: (boolean | undefined)[] = [];
  const h = historyBridge({
    rows: () => [],
    read(method, params) {
      if (method === "session-v2/sessions/runtimeCapabilities") requested.push(params.includeSessionMessages);
    },
  });
  Object.defineProperty(window, "codeshell", { configurable: true, value: { sessionV3: h.bridge } });
  const shell = installDesktopSessions(h.bridge, new EventTarget() as Document);
  await shell.ready();
  let lead = false;
  let model = "codex/test";
  const hook = await renderHook(() => useSessionCapabilities(a, model, true, 1, lead));
  try {
    expect(hook.result.current).not.toHaveProperty("sessionMessages");
    lead = true;
    await hook.rerender();
    expect(hook.result.current?.sessionMessages).toBe(false);
    model = "fixture-native";
    await hook.rerender();
    expect(hook.result.current?.sessionMessages).toBe(true);
    lead = false;
    await hook.rerender();
    expect(hook.result.current).not.toHaveProperty("sessionMessages");
    expect(requested).toEqual([undefined, true, true, undefined]);
  } finally {
    await hook.unmount();
    shell.dispose();
  }
});

test("an empty or failed inventory cannot grant capabilities, nor can a late prior binding", async () => {
  const late = Promise.withResolvers<void>();
  let calls = 0;
  let hold: Promise<void> | undefined;
  let fail = false;
  const h = historyBridge({
    rows: () => [],
    async read(method) {
      if (method !== "session-v2/sessions/runtimeCapabilities") return;
      if (++calls === 1) await late.promise;
      await hold;
      if (fail) throw Error("Host offline");
    },
  });
  const modelInfo = mock(async () => { throw Error("catalog offline"); });
  let invalidate = () => {};
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: {
      sessionV3: h.bridge,
      externalRuntime: { modelInfo, onCatalogChanged(cb: () => void) { invalidate = cb; } },
    },
  });
  const shell = installDesktopSessions(h.bridge, new EventTarget() as Document);
  await shell.ready();
  let model = "codex/test";
  const hook = await renderHook(() => useSessionCapabilities(a, model, true, 1));
  try {
    expect(hook.result.current).toBeUndefined();
    model = "fixture-native";
    await hook.rerender();
    expect(hook.result.current).toMatchObject({ handoff: false, goal: true, append: true });
    await act(async () => { late.resolve(); await late.promise; });
    expect(hook.result.current?.handoff).toBe(false);
    model = "codex/test";
    await hook.rerender();
    const refresh = Promise.withResolvers<void>();
    hold = refresh.promise;
    await act(async () => invalidate());
    // A known model keeps its last answer on screen while it is read again.
    expect(hook.result.current?.handoff).toBe(true);
    model = "fixture-native";
    await hook.rerender();
    expect(hook.result.current).toMatchObject({ handoff: false, goal: true, append: true });
    model = "codex/test";
    await hook.rerender();
    expect(hook.result.current?.handoff).toBe(true);
    await act(async () => { refresh.resolve(); });
    hold = undefined;
    expect(hook.result.current).toMatchObject({
      handoff: true, goal: true, append: false, permissionModes: ["default", "plan"],
    });
    expect(calls).toBe(6);
    fail = true;
    await act(async () => invalidate());
    expect(hook.result.current).toBeNull();
    expect(modelInfo).not.toHaveBeenCalled();
  } finally {
    await hook.unmount();
    shell.dispose();
  }
});
