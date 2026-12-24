import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act } from "react";
import type { ExternalRuntimeModelEntry } from "@cjhyy/code-shell-core/browser/session";
import type { RendererConfigurationTarget } from "../../shared/renderer-configuration";
import { ensureMiniDom, renderHook } from "../test-utils/renderHook";
import {
  useExternalRuntimeModelCatalog,
  useExternalRuntimeModels,
  withCurrentModelOption,
} from "./useExternalRuntimeModels";

const oldModels: ExternalRuntimeModelEntry[] = [
  {
    key: "codex/old-model",
    label: "Old model",
    provider: "codex",
    kind: "codex",
    maxContextTokens: 100_000,
  },
];
const newModels: ExternalRuntimeModelEntry[] = [
  { ...oldModels[0], key: "codex/new-model", label: "New model" },
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("external runtime model refresh", () => {
  let hook: Awaited<ReturnType<typeof renderHook<ExternalRuntimeModelEntry[]>>> | null;
  let enabled: boolean;
  let revision: number;
  let open: boolean;
  let refreshRevision: number;
  let target: RendererConfigurationTarget | undefined;
  let bridgeBefore: PropertyDescriptor | undefined;
  let hiddenBefore: PropertyDescriptor | undefined;
  let fetchModels: ReturnType<typeof mock<() => Promise<ExternalRuntimeModelEntry[]>>>;
  let pollCallback: () => Promise<void>;
  let timeoutSpy: ReturnType<typeof spyOn<typeof globalThis, "setTimeout">>;
  let clearTimeoutSpy: ReturnType<typeof spyOn<typeof globalThis, "clearTimeout">>;

  beforeEach(() => {
    ensureMiniDom();
    hook = null;
    enabled = true;
    revision = 0;
    open = true;
    refreshRevision = 0;
    target = undefined;
    bridgeBefore = Object.getOwnPropertyDescriptor(window, "codeshell");
    hiddenBefore = Object.getOwnPropertyDescriptor(document, "hidden");
    Object.defineProperty(document, "hidden", {
      configurable: true,
      writable: true,
      value: false,
    });
    fetchModels = mock(async () => oldModels);
    Object.defineProperty(window, "codeshell", {
      configurable: true,
      value: { externalRuntime: { models: fetchModels } },
    });
    timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation((handler) => {
      pollCallback = handler as () => Promise<void>;
      return 42 as unknown as ReturnType<typeof setTimeout>;
    });
    clearTimeoutSpy = spyOn(globalThis, "clearTimeout").mockImplementation(() => {});
  });

  afterEach(async () => {
    await hook?.unmount();
    timeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
    if (bridgeBefore) Object.defineProperty(window, "codeshell", bridgeBefore);
    else Reflect.deleteProperty(window, "codeshell");
    if (hiddenBefore) Object.defineProperty(document, "hidden", hiddenBefore);
    else Reflect.deleteProperty(document, "hidden");
  });

  const mount = async () => {
    hook = await renderHook(() =>
      useExternalRuntimeModels(enabled, revision, open, refreshRevision, target),
    );
  };
  /** A first targeted open reads the Host's known list, then discovers. */
  const answerFirstOpen = (models: ExternalRuntimeModelEntry[]) =>
    fetchModels.mockResolvedValueOnce(models).mockResolvedValueOnce(models);
  const focus = async () => {
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
  };

  test("closed workspace does no discovery until open or explicit refresh", async () => {
    open = false;
    await mount();
    await focus();
    revision++;
    await hook!.rerender();
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(fetchModels).not.toHaveBeenCalled();
    expect(timeoutSpy).not.toHaveBeenCalled();
    open = true;
    await hook!.rerender();
    expect(fetchModels).toHaveBeenCalledTimes(1);
    expect(hook!.result.current).toEqual(oldModels);
    open = false;
    await hook!.rerender();
    await focus();
    await act(async () => pollCallback());
    expect(fetchModels).toHaveBeenCalledTimes(1);
    expect(hook!.result.current).toEqual(oldModels);
    fetchModels.mockResolvedValueOnce(newModels);
    refreshRevision++;
    await hook!.rerender();
    expect(fetchModels).toHaveBeenCalledTimes(2);
    expect(hook!.result.current).toEqual(newModels);
    expect(timeoutSpy).toHaveBeenCalledTimes(1);
  });

  test("a catalog change keeps the list until the re-read answers and fences earlier discovery", async () => {
    const local = {
      ...oldModels[0],
      key: "external-runtime/codex-app-server/local/pick",
      provider: "local",
    };
    let invalidate: () => void = () => {};
    Object.defineProperty(window, "codeshell", {
      configurable: true,
      value: {
        externalRuntime: {
          models: fetchModels,
          onCatalogChanged: (listener: () => void) => {
            invalidate = listener;
            return () => {};
          },
        },
      },
    });
    fetchModels.mockResolvedValueOnce([...oldModels, local]);
    await mount();
    expect(hook!.result.current).toEqual([...oldModels, local]);
    const pending = deferred<ExternalRuntimeModelEntry[]>();
    fetchModels.mockImplementationOnce(() => pending.promise);
    await focus();
    await act(async () => invalidate());
    // Never blank: the last list stays until the Host answers again.
    expect(hook!.result.current).toEqual([...oldModels, local]);
    await act(async () => pending.resolve([...oldModels, local]));
    // The answer from before the change is not applied; the re-read is.
    expect(hook!.result.current).toEqual(oldModels);
    expect(fetchModels).toHaveBeenCalledTimes(3);
  });

  test("an open workbench drops a qualified row at its deadline without discovering again", async () => {
    target = { projectId: "first" };
    const now = Date.now();
    const local = {
      ...oldModels[0],
      key: "external-runtime/codex-app-server/local/pick",
      workspaceVersionExpiresAt: now + 30_000,
    };
    answerFirstOpen([...oldModels, local]);
    await mount();
    expect(hook!.result.current).toEqual([...oldModels, local]);

    const expiry = timeoutSpy.mock.calls.find(([, delay]) => delay! <= 30_000);
    expect(expiry).toBeDefined();
    const clock = spyOn(Date, "now").mockReturnValue(local.workspaceVersionExpiresAt);
    try {
      const expire = expiry?.[0] as () => void;
      await act(async () => expire());
      expect(hook!.result.current).toEqual(oldModels);
      expect(fetchModels).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  test("deadlines remove only dependent local rows from an open picker", async () => {
    target = { projectId: "first" };
    const clock = spyOn(Date, "now");
    const now = Date.now();
    const stable = { ...oldModels[0], key: "external-runtime/codex-app-server/stable/pick" };
    const first = {
      ...stable,
      key: "external-runtime/codex-app-server/first/pick",
      workspaceVersionExpiresAt: now + 10_000,
    };
    const second = {
      ...stable,
      key: "external-runtime/codex-app-server/second/pick",
      workspaceVersionExpiresAt: now + 20_000,
    };
    clock.mockReturnValue(now);
    try {
      answerFirstOpen([...oldModels, stable, first, second]);
      await mount();
      expect(hook!.result.current).toEqual([...oldModels, stable, first, second]);

      for (const [deadline, remaining] of [
        [first, [second]],
        [second, []],
      ] as const) {
        const timer = timeoutSpy.mock.calls.find(([, delay]) => delay === 10_000);
        expect(timer).toBeDefined();
        timeoutSpy.mockClear();
        clock.mockReturnValue(deadline.workspaceVersionExpiresAt);
        await act(async () => (timer![0] as () => void)());
        expect(hook!.result.current).toEqual([...oldModels, stable, ...remaining]);
      }
      expect(fetchModels).toHaveBeenCalledTimes(2);
      expect(timeoutSpy.mock.calls.every(([, delay]) => delay !== 10_000)).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  test("an open workspace passively re-reads changed eligibility and restores the qualified row", async () => {
    target = { projectId: "first" };
    const local = { ...oldModels[0], key: "external-runtime/codex-app-server/local/pick" };
    let invalidate = () => {};
    Object.defineProperty(window, "codeshell", {
      configurable: true,
      value: {
        externalRuntime: {
          models: fetchModels,
          onCatalogChanged: (listener: () => void) => {
            invalidate = listener;
            return () => {};
          },
        },
      },
    });
    answerFirstOpen([local]);
    await mount();
    expect(hook!.result.current).toEqual([local]);
    const late = deferred<ExternalRuntimeModelEntry[]>();
    fetchModels.mockReturnValueOnce(late.promise).mockResolvedValueOnce([]);
    await act(async () => invalidate());
    expect(hook!.result.current).toEqual([local]);
    expect(fetchModels).toHaveBeenLastCalledWith(false, target, true);
    await act(async () => invalidate());
    await act(async () => late.resolve([local]));
    expect(hook!.result.current).toEqual([]);
    fetchModels.mockResolvedValueOnce([local]);
    await act(async () => invalidate());
    expect(fetchModels).toHaveBeenLastCalledWith(false, target, true);
    expect(hook!.result.current).toEqual([local]);
  });

  test("switching workspaces keeps built-in rows, drops prior local availability and fences an outstanding refresh", async () => {
    target = { projectId: "first" };
    const local = { ...oldModels[0], key: "external-runtime/codex-app-server/local/pick" };
    answerFirstOpen([...oldModels, local]);
    await mount();
    expect(fetchModels).toHaveBeenLastCalledWith(false, target);
    expect(hook!.result.current).toEqual([...oldModels, local]);

    const previous = deferred<ExternalRuntimeModelEntry[]>();
    fetchModels.mockReturnValueOnce(previous.promise);
    await focus();

    target = { projectId: "second" };
    answerFirstOpen(newModels);
    await hook!.rerender();
    // Codex / Claude Code rows stay listed while the new workspace is read.
    expect(hook!.result.current).toEqual(oldModels);
    await act(async () => previous.resolve(oldModels));
    expect(fetchModels).toHaveBeenLastCalledWith(false, target);
    expect(hook!.result.current).toEqual(newModels);
  });

  test("renders immediately while discovery is pending and coalesces focus events", async () => {
    const pending = deferred<ExternalRuntimeModelEntry[]>();
    fetchModels.mockImplementationOnce(() => pending.promise);
    await mount();
    expect(hook!.result.current).toEqual([]);
    expect(timeoutSpy).not.toHaveBeenCalled();
    await focus();
    await focus();
    expect(fetchModels).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve(oldModels));
    expect(hook!.result.current).toEqual(oldModels);
    expect(timeoutSpy).toHaveBeenCalledTimes(1);

    fetchModels.mockResolvedValueOnce(newModels);
    await focus();
    expect(hook!.result.current).toEqual(newModels);
    expect(timeoutSpy).toHaveBeenCalledTimes(1);
  });

  test("preserves the last usable list on a failed refresh", async () => {
    await mount();
    fetchModels.mockRejectedValueOnce(new Error("bridge unavailable"));
    await focus();
    expect(hook!.result.current).toEqual(oldModels);
    fetchModels.mockResolvedValueOnce(newModels);
    await focus();
    expect(hook!.result.current).toEqual(newModels);
  });

  test("settings changes ignore stale responses and wait before querying again", async () => {
    const pending = deferred<ExternalRuntimeModelEntry[]>();
    const next = deferred<ExternalRuntimeModelEntry[]>();
    fetchModels.mockImplementationOnce(() => pending.promise);
    fetchModels.mockImplementationOnce(() => next.promise);
    await mount();
    revision++;
    await hook!.rerender();
    await focus();
    expect(fetchModels).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve(oldModels));
    expect(hook!.result.current).toEqual([]);
    expect(fetchModels).toHaveBeenCalledTimes(2);
    await act(async () => next.resolve(newModels));
    expect(hook!.result.current).toEqual(newModels);
  });

  test("polls every five minutes only while visible and refreshes when shown", async () => {
    await mount();
    expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), 300_000);
    Object.assign(document, { hidden: true });
    await act(async () => pollCallback());
    await focus();
    expect(fetchModels).toHaveBeenCalledTimes(1);
    Object.assign(document, { hidden: false });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(fetchModels).toHaveBeenCalledTimes(2);
    await act(async () => pollCallback());
    expect(fetchModels).toHaveBeenCalledTimes(3);
  });

  test("waits for discovery completion before scheduling the next five-minute poll", async () => {
    await mount();
    const pending = deferred<ExternalRuntimeModelEntry[]>();
    fetchModels.mockImplementationOnce(() => pending.promise);
    let polling!: Promise<void>;
    await act(async () => {
      polling = pollCallback();
    });
    expect(fetchModels).toHaveBeenCalledTimes(2);
    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    await focus();
    expect(fetchModels).toHaveBeenCalledTimes(2);
    await act(async () => {
      pending.resolve(newModels);
      await polling;
    });
    expect(hook!.result.current).toEqual(newModels);
    expect(timeoutSpy).toHaveBeenCalledTimes(2);
    expect(timeoutSpy).toHaveBeenLastCalledWith(expect.any(Function), 300_000);
  });

  test("disabling clears choices and ignores an outstanding response", async () => {
    await mount();
    const pending = deferred<ExternalRuntimeModelEntry[]>();
    fetchModels.mockImplementationOnce(() => pending.promise);
    await focus();
    enabled = false;
    await hook!.rerender();
    expect(hook!.result.current).toEqual([]);
    await act(async () => pending.resolve(newModels));
    expect(hook!.result.current).toEqual([]);
    await focus();
    expect(fetchModels).toHaveBeenCalledTimes(2);
    enabled = true;
    await hook!.rerender();
    expect(fetchModels).toHaveBeenCalledTimes(3);
    expect(hook!.result.current).toEqual(oldModels);
  });

  test("a closed picker re-reads Main's cache on a catalog change without blanking or discovering", async () => {
    open = false;
    target = { projectId: "first" };
    let invalidate = () => {};
    Object.defineProperty(window, "codeshell", {
      configurable: true,
      value: {
        externalRuntime: {
          models: fetchModels,
          onCatalogChanged: (listener: () => void) => {
            invalidate = listener;
            return () => {};
          },
        },
      },
    });
    await mount();
    expect(fetchModels).not.toHaveBeenCalled();
    refreshRevision++;
    await hook!.rerender();
    expect(hook!.result.current).toEqual(oldModels);
    const passive = deferred<ExternalRuntimeModelEntry[]>();
    fetchModels.mockReturnValueOnce(passive.promise);
    await act(async () => invalidate());
    expect(fetchModels).toHaveBeenLastCalledWith(false, target, true);
    expect(hook!.result.current).toEqual(oldModels);
    await act(async () => passive.resolve(newModels));
    expect(hook!.result.current).toEqual(newModels);
  });

  test("the first open shows the Host's known list while discovery is still running", async () => {
    target = { projectId: "first" };
    const discovery = deferred<ExternalRuntimeModelEntry[]>();
    fetchModels.mockResolvedValueOnce(oldModels).mockReturnValueOnce(discovery.promise);
    await mount();
    expect(fetchModels.mock.calls as unknown[]).toEqual([
      [false, target, true],
      [false, target],
    ]);
    expect(hook!.result.current).toEqual(oldModels);
    await act(async () => discovery.resolve(newModels));
    expect(hook!.result.current).toEqual(newModels);

    // Opening again already has a list, so it only asks for the current one.
    open = false;
    await hook!.rerender();
    open = true;
    await hook!.rerender();
    expect(fetchModels).toHaveBeenCalledTimes(3);
    expect(fetchModels).toHaveBeenLastCalledWith(false, target);
  });

  test("a failed first presentation read does not stop discovery", async () => {
    target = { projectId: "first" };
    fetchModels.mockRejectedValueOnce(new Error("busy")).mockResolvedValueOnce(newModels);
    await mount();
    expect(hook!.result.current).toEqual(newModels);
  });

  test("a settings revision keeps the shown list and refreshes it from Main's cache while closed", async () => {
    target = { projectId: "first" };
    await mount();
    open = false;
    await hook!.rerender();
    const passive = deferred<ExternalRuntimeModelEntry[]>();
    fetchModels.mockReturnValueOnce(passive.promise);
    revision++;
    await hook!.rerender();
    expect(fetchModels).toHaveBeenLastCalledWith(false, target, true);
    expect(hook!.result.current).toEqual(oldModels);
    await act(async () => passive.resolve(newModels));
    expect(hook!.result.current).toEqual(newModels);
  });

  test("unmount cancels pending updates and removes timers and listeners", async () => {
    await mount();
    const pending = deferred<ExternalRuntimeModelEntry[]>();
    fetchModels.mockImplementationOnce(() => pending.promise);
    await focus();
    await hook!.unmount();
    expect(clearTimeoutSpy).toHaveBeenCalledWith(42);
    await focus();
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await pollCallback();
      pending.resolve(newModels);
    });
    expect(fetchModels).toHaveBeenCalledTimes(2);
    expect(hook!.result.current).toEqual(oldModels);
    expect(timeoutSpy).toHaveBeenCalledTimes(1);
  });
});

test("a failed read keeps the list, reports it, and retry asks the Host again", async () => {
  ensureMiniDom();
  const before = Object.getOwnPropertyDescriptor(window, "codeshell");
  const models = mock(async (): Promise<ExternalRuntimeModelEntry[]> => oldModels);
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: { externalRuntime: { models } },
  });
  const hook = await renderHook(() => useExternalRuntimeModelCatalog(true, 0, true));
  try {
    expect(hook.result.current.models).toEqual(oldModels);
    expect(hook.result.current.failed).toBe(false);
    models.mockRejectedValueOnce(new Error("bridge unavailable"));
    await act(async () => hook.result.current.retry());
    expect(hook.result.current.models).toEqual(oldModels);
    expect(hook.result.current.failed).toBe(true);
    models.mockResolvedValueOnce(newModels);
    await act(async () => hook.result.current.retry());
    expect(models).toHaveBeenLastCalledWith(true);
    expect(hook.result.current.models).toEqual(newModels);
    expect(hook.result.current.failed).toBe(false);
  } finally {
    await hook.unmount();
    if (before) Object.defineProperty(window, "codeshell", before);
    else Reflect.deleteProperty(window, "codeshell");
  }
});

test("the Session's current model stays in the menu with its last label when the catalog lacks it", () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const labels = JSON.stringify([
    { key: "codex/gpt-6.3-astra", revision: "r1", label: "Codex · Astra" },
  ]);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => (key.endsWith("modelLabels.v1") ? labels : null) },
  });
  try {
    const extra = (key: string, label: string) => ({ key, label, provider: "" });
    const listed = [{ key: "native", label: "Native", provider: "p" }];
    expect(withCurrentModelOption(listed, "native", extra)).toBe(listed);
    expect(withCurrentModelOption(listed, null, extra)).toBe(listed);
    expect(withCurrentModelOption(listed, "codex/gpt-6.3-astra", extra)).toEqual([
      ...listed,
      { key: "codex/gpt-6.3-astra", label: "Codex · Astra", provider: "" },
    ]);
    expect(withCurrentModelOption(listed, "claude-code/opus", extra)).toEqual([
      ...listed,
      { key: "claude-code/opus", label: "claude-code/opus", provider: "" },
    ]);
  } finally {
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("model picker hook discovers through the production Host catalog and shares its cache", async () => {
  const { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ExternalRuntimeDirectory } =
    await import("@cjhyy/code-shell-capability-coding/external-runtimes/host");
  const { externalRuntimeCatalogOperations } =
    await import("../../host/composition/external-runtime-catalog");
  ensureMiniDom();
  const root = mkdtempSync(join(tmpdir(), "codeshell-model-picker-"));
  const calls = join(root, "calls");
  const previous = Object.getOwnPropertyDescriptor(window, "codeshell");
  let hook: Awaited<ReturnType<typeof renderHook<ExternalRuntimeModelEntry[]>>> | undefined;
  try {
    writeFileSync(
      join(root, "codex"),
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") console.log(JSON.stringify({ id, result: { userAgent: "fixture/0.200.0" } }));
  if (method === "model/list") {
    appendFileSync(${JSON.stringify(calls)}, "list\\n");
    console.log(JSON.stringify({ id, result: { data: [{ model: "picker", displayName: "Fixture picker" }], nextCursor: null } }));
  }
});
`,
      { mode: 0o700 },
    );
    const directory = new ExternalRuntimeDirectory(root, { PATH: root });
    const host = externalRuntimeCatalogOperations(directory, () => true);
    const models = mock(() => host["external-runtime/models"]({ searchPath: root }));
    Object.defineProperty(window, "codeshell", {
      configurable: true,
      value: { externalRuntime: { models } },
    });
    let open = false;
    let revision = 0;
    hook = await renderHook(() => useExternalRuntimeModels(true, revision, open));
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(models).not.toHaveBeenCalled();
    expect(existsSync(calls)).toBe(false);
    open = true;
    await hook.rerender();
    const complete = async () => {
      await act(async () => {
        await models.mock.results.at(-1)?.value;
      });
    };
    await complete();
    expect(hook.result.current.map(({ key }) => key)).toEqual(["codex/picker"]);
    expect(readFileSync(calls, "utf8")).toBe("list\n");
    expect(await host["external-runtime/models"]({ searchPath: root })).toEqual(
      hook.result.current,
    );
    expect(readFileSync(calls, "utf8")).toBe("list\n");
    directory.models.invalidate();
    revision++;
    await hook.rerender();
    await complete();
    expect(readFileSync(calls, "utf8")).toBe("list\nlist\n");
  } finally {
    await hook?.unmount();
    if (previous) Object.defineProperty(window, "codeshell", previous);
    else Reflect.deleteProperty(window, "codeshell");
    rmSync(root, { recursive: true, force: true });
  }
});
