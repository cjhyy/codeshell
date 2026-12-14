import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import type { ExternalRuntimeModelEntry } from "../../shared/external-runtime-models";
import type { RendererConfigurationTarget } from "../../shared/renderer-configuration";
import { ensureMiniDom, renderHook } from "../test-utils/renderHook";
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
    expect(f.commit.mock.calls).toEqual([[row]]);
  } finally {
    await f.hook.unmount();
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
    expect(f.choice(native)).toBe(true);
    pending.resolve(row);
    expect(await older).toBe(false);
    expect(f.commit.mock.calls).toEqual([[native]]);
  } finally {
    await f.hook.unmount();
  }
});
