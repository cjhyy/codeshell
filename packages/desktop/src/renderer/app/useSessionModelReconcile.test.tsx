import { workbenchDirectory } from "../workbenchDirectory";
import { mockDirectoryModel } from "../test-utils/directory.fixture";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, useState } from "react";
import { historyBridge } from "../../../scripts/history-page-fixture";
import { captureWorkbenchPort, installDesktopSessions } from "../session-connection";
import { ensureMiniDom, renderHook } from "../test-utils/renderHook";
import {
  markDesktopModelChoiceSent,
  noteDesktopModelChoice,
  panelBindingModelKey,
  SESSION_MODEL_RESELECT,
  reconcileModelOverride,
  useSessionModelReconcile,
} from "./useSessionModelReconcile";

import { persistedWorkbenchModelKey } from "../../shared/external-runtime-models";

describe("persistedWorkbenchModelKey", () => {
  test("reopens Claude aliases written with a legacy model prefix", () => {
    for (const model of ["claude/sonnet", "claude-code/claude/sonnet"]) {
      expect(persistedWorkbenchModelKey({ provider: "claude-code", model })).toBe(
        "claude-code/sonnet",
      );
    }
  });

  test.each([undefined, "native-id"])(
    "cannot reopen a native model as a local runtime with connection %s",
    (modelConnectionId) => {
      expect(
        persistedWorkbenchModelKey({
          provider: "openai",
          model: "external-runtime/codex-app-server/orchard/orchard-spark",
          modelConnectionId,
        }),
      ).toBe(modelConnectionId ?? null);
    },
  );
  test.each([undefined, ""])(
    "a native provider with model %s still requires reselection",
    (model) => {
      expect(persistedWorkbenchModelKey({ provider: "openai", model })).toBeNull();
    },
  );

  test("names only exact runtime or configured-connection identities", () => {
    expect(persistedWorkbenchModelKey({ provider: "codex", model: "codex/gpt-6-astra" })).toBe(
      "codex/gpt-6-astra",
    );
    expect(persistedWorkbenchModelKey({ provider: "claude-code", model: "sonnet" })).toBe(
      "claude-code/sonnet",
    );
    // Legacy codex keys normalize; a lingering connection id never beats a runtime.
    expect(
      persistedWorkbenchModelKey({
        provider: "codex",
        model: "codex/gpt-5.1",
        modelConnectionId: "conn-a",
      }),
    ).toBe("codex/gpt-5.6-sol");
    expect(persistedWorkbenchModelKey({ provider: "claude-code" })).toBeNull();
    expect(persistedWorkbenchModelKey({ model: "codex/legacy" })).toBe("codex/legacy");
    expect(
      persistedWorkbenchModelKey({ provider: "openai", model: "gpt", modelConnectionId: "conn-a" }),
    ).toBe("conn-a");
    // A native label is ambiguous across connections and is not guessed.
    expect(persistedWorkbenchModelKey({ provider: "openai", model: "codex/custom" })).toBeNull();
  });
});

describe("reconcileModelOverride", () => {
  test("adopts disk unless the bucket holds an unsent Desktop choice", () => {
    const none = new Map<string, string>();
    expect(reconcileModelOverride({}, "p::s", "codex/x", none)).toEqual({ "p::s": "codex/x" });
    expect(reconcileModelOverride({ "p::s": "old" }, "p::s", "codex/x", none)).toEqual({
      "p::s": "codex/x",
    });
    const same = { "p::s": "codex/x" };
    expect(reconcileModelOverride(same, "p::s", "codex/x", none)).toBe(same);
    const chosen = { "p::s": "conn-b" };
    expect(reconcileModelOverride(chosen, "p::s", "codex/x", new Map([["p::s", "conn-b"]]))).toBe(
      chosen,
    );
    // A later override (e.g. a live phone choice) is no longer the protected one.
    expect(
      reconcileModelOverride(
        { "p::s": "conn-c" },
        "p::s",
        "codex/x",
        new Map([["p::s", "conn-b"]]),
      ),
    ).toEqual({ "p::s": "codex/x" });
  });
});

describe("panelBindingModelKey", () => {
  test("a Session awaiting reselection binds Panel Apps without a model", () => {
    // Main accepts an absent model or a non-empty key; the marker is neither.
    expect(panelBindingModelKey(SESSION_MODEL_RESELECT, "default-model")).toBeNull();
    expect(panelBindingModelKey(SESSION_MODEL_RESELECT, null)).toBeNull();
  });

  test("a recorded Session model wins, and an unopened Session uses the default", () => {
    expect(panelBindingModelKey("codex/gpt", "default-model")).toBe("codex/gpt");
    expect(panelBindingModelKey(undefined, "default-model")).toBe("default-model");
    expect(panelBindingModelKey(undefined, null)).toBeNull();
  });
});

describe("useSessionModelReconcile", () => {
  let bridgeBefore: PropertyDescriptor | undefined;
  let restore: (() => void) | undefined;
  let records: Record<string, { provider?: string; model?: string; modelConnectionId?: string }>;
  let reads: unknown[];
  let beforeRead: ((id: string) => Promise<void>) | undefined;
  const hooks: Array<{ unmount: () => Promise<void> }> = [];

  beforeEach(() => {
    ensureMiniDom();
    reads = [];
    beforeRead = undefined;
    records = {};
    restore = mockDirectoryModel(async (id) => {
      reads.push(id);
      await beforeRead?.(id);
      return persistedWorkbenchModelKey(records[id] ?? {});
    });
    bridgeBefore = Object.getOwnPropertyDescriptor(window, "codeshell");
    Object.defineProperty(window, "codeshell", {
      configurable: true,
      value: {
        log: mock(() => {}),
      },
    });
  });

  afterEach(async () => {
    restore?.();
    restore = undefined;
    for (const hook of hooks.splice(0)) await hook.unmount();
    if (bridgeBefore) Object.defineProperty(window, "codeshell", bridgeBefore);
    else Reflect.deleteProperty(window, "codeshell");
  });

  const mount = async (initial: Record<string, string>, bucket: string, sessionId: string) => {
    const hook = await renderHook(() => {
      const [overrides, setOverrides] = useState(initial);
      useSessionModelReconcile(bucket, sessionId, setOverrides);
      return overrides;
    });
    hooks.push(hook);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return hook;
  };

  test("model inspection follows a changing first page but never retries a revoked read", async () => {
    restore?.();
    restore = undefined;
    let attempts = 0;
    let code = -32012;
    const host = historyBridge({
      rows: () => [{ id: "bound", updatedAt: 1, model: "selected" }],
      read(method) {
        if (method !== "session-v2/sessions/open") return;
        attempts++;
        if (attempts <= 2 || code !== -32012) throw Object.assign(Error("changed"), { code });
      },
    });
    Object.assign(window.codeshell, { sessionV3: host.bridge });
    const root = installDesktopSessions(
      host.bridge,
      Object.assign(new EventTarget(), { hidden: false }),
    );
    const inspect = async () => {
      let close: (() => void) | undefined;
      try {
        return await workbenchDirectory.inspectModel(
          "bound",
          "p",
          () => true,
          (dispose) => {
            close = dispose;
          },
        );
      } finally {
        close?.();
      }
    };
    try {
      await root.ready();
      expect(await inspect()).toBe("selected");
      expect(attempts).toBe(3);
      code = -32010;
      await expect(inspect()).rejects.toMatchObject({ code });
      expect(attempts).toBe(4);
      expect(root.client.current).toBeUndefined();
    } finally {
      root.dispose();
    }
  });

  test("workbench reopens against a replacement port without selecting a stream or using disk", async () => {
    restore?.();
    restore = undefined;
    let model = "selected";
    let projectionPending = true;
    const methods: string[] = [];
    const host = historyBridge({
      rows: () => [{ id: "bound", updatedAt: 1, model }],
      read(method) {
        methods.push(method);
        if (method === "session-v2/sessions/open" && projectionPending) {
          projectionPending = false;
          throw Object.assign(Error("pending"), { code: -32012 });
        }
      },
    });
    Object.assign(window.codeshell, { sessionV3: host.bridge });
    const root = installDesktopSessions(
      host.bridge,
      Object.assign(new EventTarget(), { hidden: false }),
    );
    try {
      await root.ready();
      const captured = captureWorkbenchPort()!;
      const hook = await renderHook(() => {
        const [models, setModels] = useState<Record<string, string>>({});
        const route = useSessionModelReconcile("p::bound", "bound", setModels, false, "p");
        return { models, route: route("p::bound", "bound") };
      });
      hooks.push(hook);
      expect(hook.result.current.route).toMatchObject({ key: "selected" });
      await act(async () => host.send({ type: "disconnected" }));
      expect(hook.result.current.route).toEqual({ reason: "loading" });
      expect(() => captureWorkbenchPort()).toThrow();
      model = "replacement";
      await act(async () => {
        host.ready();
        await root.ready();
      });
      expect(() => captured.verify()).toThrow();
      expect(hook.result.current.route).toMatchObject({ key: model });
      expect(hook.result.current.models["p::bound"]).toBe(model);
      expect(root.client.current).toBeUndefined();
      expect(methods.filter((m) => m === "session-v2/sessions/open")).toHaveLength(3);
      expect(methods).not.toContain("session-v2/sessions/subscribe");
      expect(reads).toEqual([]);
    } finally {
      await act(async () => root.dispose());
    }
  });

  test("opening a Session corrects a stale pill to the model it actually runs on", async () => {
    records["s1"] = { provider: "codex", model: "codex/gpt-6-astra" };
    const hook = await mount({ "p::s1": "openrouter-conn" }, "p::s1", "s1");
    expect(reads).toEqual(["s1"]);
    expect(hook.result.current).toEqual({ "p::s1": "codex/gpt-6-astra" });
  });

  test.each(["success", "failure"])(
    "rapid switches ignore stale reads and the new session resolves before %s",
    async (outcome) => {
      const first = Promise.withResolvers<void>();
      beforeRead = async (id) => {
        if (id === "first") await first.promise;
      };
      let id = "first";
      records.first = { modelConnectionId: "old" };
      records.last = { modelConnectionId: "latest" };
      const hook = await renderHook(() => {
        const [models, setModels] = useState<Record<string, string>>({});
        useSessionModelReconcile(id, id, setModels);
        return models;
      });
      hooks.push(hook);
      id = "middle";
      await hook.rerender();
      id = "last";
      await hook.rerender();
      expect(hook.result.current.last).toBe("latest");
      await act(async () => {
        if (outcome === "failure") first.reject(new Error("read failed"));
        else first.resolve();
      });
      expect(reads).toEqual(["first", "middle", "last"]);
      expect(hook.result.current).toEqual({ middle: SESSION_MODEL_RESELECT, last: "latest" });
    },
  );

  test("a model the Desktop user just picked for the next turn survives reopening", async () => {
    records["s2"] = { provider: "codex", model: "codex/gpt-6-astra" };
    noteDesktopModelChoice("p::s2", "conn-next");
    const hook = await mount({ "p::s2": "conn-next" }, "p::s2", "s2");
    expect(hook.result.current).toEqual({ "p::s2": "conn-next" });
  });

  test("a late result for an earlier activation cannot replace the current project and session confirmation", async () => {
    const first = Promise.withResolvers<void>();
    const revisit = Promise.withResolvers<void>();
    let bucket = "one::s";
    let calls = 0;
    beforeRead = async () => {
      const call = ++calls;
      if (call === 1) {
        await first.promise;
        records.same = { provider: "codex", model: "codex/legacy" };
      } else if (call === 3) {
        await revisit.promise;
        records.same = { provider: "openai", model: "" };
      } else records.same = { provider: "openai", modelConnectionId: "other-project" };
    };
    const hook = await renderHook(() => {
      const [, setOverrides] = useState<Record<string, string>>({});
      return useSessionModelReconcile(bucket, "same", setOverrides);
    });
    hooks.push(hook);
    bucket = "two::s";
    await hook.rerender();
    expect(hook.result.current(bucket, "same")).toMatchObject({ key: "other-project" });
    bucket = "one::s";
    await hook.rerender();
    expect(hook.result.current(bucket, "same")).toEqual({ reason: "loading" });
    await act(async () => first.resolve());
    expect(hook.result.current(bucket, "same")).toEqual({ reason: "loading" });
    expect(hook.result.current("two::s", "same")).toMatchObject({ key: "other-project" });
    await act(async () => revisit.resolve());
    expect(hook.result.current(bucket, "same")).toEqual({ reason: "reselect" });
  });

  test("a dispatched Desktop choice cannot authorize a later visit from the cache", async () => {
    const delayed = Promise.withResolvers<void>();
    const original = "p::sent-choice";
    let bucket = original;
    let sessionId = "sent-choice";
    records[sessionId] = { provider: "openai", model: "" };
    const hook = await renderHook(() => {
      const [, setOverrides] = useState<Record<string, string>>({});
      return useSessionModelReconcile(bucket, sessionId, setOverrides);
    });
    hooks.push(hook);
    noteDesktopModelChoice(original, "codex/explicit");
    expect(hook.result.current(bucket, sessionId, "codex/explicit")).toMatchObject({
      key: "codex/explicit",
    });
    markDesktopModelChoiceSent(original, "codex/explicit");
    expect(hook.result.current(bucket, sessionId, "codex/explicit")).toMatchObject({
      key: "codex/explicit",
    });
    beforeRead = async (id) => {
      if (id === "sent-choice") await delayed.promise;
    };
    bucket = "p::other";
    sessionId = "other";
    await hook.rerender();
    bucket = original;
    sessionId = "sent-choice";
    await hook.rerender();
    expect(hook.result.current(bucket, sessionId, "codex/explicit")).toEqual({ reason: "loading" });
    await act(async () => delayed.resolve());
    expect(hook.result.current(bucket, sessionId, "codex/explicit")).toEqual({
      reason: "reselect",
    });
  });

  test("an ambiguous native Session requires a new choice", async () => {
    records["s3"] = { provider: "openai", model: "gpt" };
    const hook = await mount({ "p::s3": "conn-a" }, "p::s3", "s3");
    expect(hook.result.current).toEqual({ "p::s3": SESSION_MODEL_RESELECT });
  });
});
