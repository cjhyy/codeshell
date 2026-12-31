import { expect, test } from "bun:test";
import { act } from "react";
import type { MobileClientEvent } from "@cjhyy/code-shell-core";
import { ensureMiniDom, renderHook } from "../test-utils/renderHook.js";
import { useRuntimeModelCatalog } from "./useRuntimeModelCatalog.js";

test("native model results are bound to the latest request and selected Session", async () => {
  ensureMiniDom();
  const hook = await renderHook(useRuntimeModelCatalog);
  const requests: Extract<MobileClientEvent, { type: "runtime.models" }>[] = [];
  const send = (frame: (typeof requests)[number]) => {
    requests.push(frame);
    return true;
  };
  try {
    await act(async () => {
      hook.result.current.request(send, "old");
      hook.result.current.request(send, "next");
    });
    const oldReply = {
      type: "runtime.models.ok" as const,
      models: [],
      requestId: requests[0]!.requestId,
      nativeCatalog: { sessionId: "old", connections: [{ id: "old-text", label: "Old" }] },
    };
    const newReply = {
      type: "runtime.models.ok" as const,
      models: [],
      requestId: requests[1]!.requestId,
      nativeCatalog: { sessionId: "next", connections: [{ id: "new-text", label: "New" }] },
    };
    await act(async () => hook.result.current.accept(oldReply, "next"));
    expect(hook.result.current.nativeModelCatalog).toBeUndefined();
    expect(hook.result.current.runtimeModelsLoading).toBe(true);
    await act(async () => hook.result.current.accept(newReply, "next"));
    expect(hook.result.current.nativeModelCatalog).toEqual(newReply.nativeCatalog);
    await act(async () => {
      hook.result.current.request(send, "next");
      hook.result.current.request(send, "next");
    });
    expect(requests).toHaveLength(2);
    expect(hook.result.current.runtimeModelsLoading).toBe(false);
    await act(async () => {
      hook.result.current.request(send, "next", true);
      hook.result.current.request(send, "next", true);
    });
    expect(requests).toHaveLength(3);
    expect(hook.result.current.nativeModelCatalog).toEqual(newReply.nativeCatalog);
    await act(async () => hook.result.current.reset());
    await act(async () => hook.result.current.accept(newReply, "next"));
    expect(hook.result.current.nativeModelCatalog).toBeUndefined();
  } finally {
    await hook.unmount();
  }
});

test("reopening a rebound Session reuses its catalog only for the same Host row and connection", async () => {
  ensureMiniDom();
  const hook = await renderHook(useRuntimeModelCatalog);
  const requests: Extract<MobileClientEvent, { type: "runtime.models" }>[] = [];
  const send = (frame: (typeof requests)[number]) => {
    requests.push(frame);
    return true;
  };
  const read = (scope: string) =>
    act(async () => hook.result.current.request(send, "s", false, scope));
  try {
    await read("host-A/project-A/creation-A");
    const native = { sessionId: "s", connections: [{ id: "a", label: "A" }] };
    await act(async () =>
      hook.result.current.accept({ type: "runtime.models.ok", models: [] }, "s"),
    );
    expect(hook.result.current.runtimeModelsLoading).toBe(true);
    await act(async () =>
      hook.result.current.accept(
        {
          type: "runtime.models.ok",
          models: [],
          nativeCatalog: native,
          requestId: requests[0]!.requestId,
        },
        "s",
      ),
    );
    await act(async () => hook.result.current.forgetNative());
    expect(hook.result.current.nativeModelCatalog).toBeUndefined();
    await read("host-A/project-A/creation-A");
    expect(hook.result.current.nativeModelCatalog).toEqual(native);
    expect(requests).toHaveLength(1);
    await read("host-A/project-A/creation-B");
    expect(hook.result.current.nativeModelCatalog).toBeUndefined();
    expect(requests).toHaveLength(2);
    await act(async () =>
      hook.result.current.accept(
        {
          type: "runtime.models.ok",
          models: [],
          nativeCatalog: native,
          requestId: requests[1]!.requestId,
        },
        "s",
      ),
    );
    await act(async () => hook.result.current.reset());
    await read("host-A/project-A/creation-B");
    expect(requests).toHaveLength(3);
  } finally {
    await hook.unmount();
  }
});

test("legacy external models load without accepting an uncorrelated native catalog", async () => {
  ensureMiniDom();
  const hook = await renderHook(useRuntimeModelCatalog);
  try {
    const model = {
      key: "codex/test",
      label: "Test",
      provider: "codex",
      kind: "codex" as const,
      maxContextTokens: 1000,
    };
    await act(async () => hook.result.current.request(() => true, "active"));
    await act(async () =>
      hook.result.current.accept(
        {
          type: "runtime.models.ok",
          models: [model],
          nativeCatalog: { sessionId: "active", connections: [{ id: "other", label: "Other" }] },
        },
        "active",
      ),
    );
    expect(hook.result.current.nativeModelCatalog).toBeUndefined();
    expect(hook.result.current.runtimeModels).toEqual([model]);
    expect(hook.result.current.runtimeModelsLoading).toBe(false);
    await act(async () => hook.result.current.reset());
    expect(hook.result.current.runtimeModels).toEqual([]);
  } finally {
    await hook.unmount();
  }
});

import { useComposerCatalog, type ComposerReceiver } from "./useComposerCatalog.js";
test("composer only commits correlated live changes, hides on reconnect and ignores replay", async () => {
  ensureMiniDom();
  const receive: { current: ComposerReceiver | undefined } = { current: undefined };
  const sent: MobileClientEvent[] = [];
  const commits: string[] = [];
  const notices: string[] = [];
  const args: Parameters<typeof useComposerCatalog>[0] = {
    selection: "one",
    state: "idle",
    receive,
    pending: { current: false },
    send: (e) => {
      sent.push(e);
      return true;
    },
    notice: (t) => notices.push(t),
    commit: (target, mode) => commits.push(target.id + mode),
    target: { kind: "work", id: "s" },
  };
  const hook = await renderHook(() => useComposerCatalog(args));
  const optionsRevision = "d".repeat(64);
  const respond = () => {
    const request = sent.at(-1)!;
    if (request.type !== "composer.read" && request.type !== "composer.setMode")
      throw Error("missing request");
    const reply = receive.current!;
    return (generation = 1, error?: string) =>
      act(async () =>
        reply(
          {
            type: "composer.result",
            requestId: request.requestId,
            error,
            catalog: {
              target: request.target,
              optionsRevision,
              ...(request.type === "composer.read" && !request.optionsRevision
                ? { commands: [], models: [] }
                : {}),
              approval: {
                current: request.type === "composer.read" ? "default" : request.mode,
                revision: "rev",
                options: [{ value: "acceptEdits", label: "a", description: "a", risk: "elevated" }],
              },
            },
          },
          generation,
        ),
      );
  };
  const change = () =>
    act(async () => hook.result.current.composerApproval!.request("acceptEdits"));
  try {
    expect(sent).toHaveLength(0);
    args.generation = 1;
    await hook.rerender();
    await act(async () => hook.result.current.refreshComposer());
    expect(sent).toHaveLength(1);
    await respond()();
    await act(async () => hook.result.current.refreshComposer());
    expect(sent).toHaveLength(1);
    await act(async () => hook.result.current.refreshComposer(true));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ type: "composer.read", optionsRevision });
    const prior = hook.result.current.composerCatalog;
    await respond()();
    expect(hook.result.current.composerCatalog?.commands).toBe(prior?.commands);
    expect(hook.result.current.composerCatalog?.models).toBe(prior?.models);
    expect(hook.result.current.composerCatalog?.approval).not.toBe(prior?.approval);
    await change();
    const stale = respond();
    await stale(2);
    expect(commits).toEqual([]);
    expect(hook.result.current.composerChanging).toBe(true);
    args.target = { kind: "codex", id: "room", sessionId: "c" };
    await hook.rerender();
    await stale();
    expect(commits).toEqual([]);
    await respond()();
    await change();
    await respond()(1, "denied");
    expect(notices).toEqual(["denied"]);
    expect(commits).toEqual([]);
    await respond()();
    await change();
    const success = respond();
    await success();
    await success();
    expect(commits).toEqual(["roomacceptEdits"]);
    args.generation = 2;
    await hook.rerender();
    expect(sent.at(-1)).not.toHaveProperty("optionsRevision");
    expect(hook.result.current.composerCatalog).toBeUndefined();
  } finally {
    await hook.unmount();
  }
});
