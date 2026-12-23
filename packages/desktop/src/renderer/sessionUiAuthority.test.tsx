import { afterEach, describe, expect, test } from "bun:test";
import { act, useLayoutEffect } from "react";
import type { SessionWorkspaceAuthority, StreamEventEnvelope } from "../preload/types";
import { ensureMiniDom, flushMicrotasks, renderHook } from "./test-utils/renderHook";
import { useActiveSessionUiAuthority, useSessionUiAuthority } from "./sessionUiAuthority";
import type { SessionSummary } from "./transcripts";

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function authority(sessionId: string): SessionWorkspaceAuthority {
  return {
    workspace: { root: `/roots/${sessionId}`, kind: "main" },
    projectId: "project-1",
    mainRootId: `root-${sessionId}`,
    mainRoot: `/roots/${sessionId}`,
    mainRootName: sessionId,
    rootStatus: "ok",
  };
}

let cleanup: (() => Promise<void>) | null = null;

function streamHost(lookup: (sessionId: string) => Promise<SessionWorkspaceAuthority>) {
  const listeners = new Set<(event: StreamEventEnvelope) => void>();
  const workspaceListeners = new Set<(event: { sessionId: string }) => void>();
  Object.assign(window, {
    codeshell: {
      getSessionWorkspaceAuthority: lookup,
      onWorkspaceChanged: (callback: (event: { sessionId: string }) => void) => {
        workspaceListeners.add(callback);
        return () => workspaceListeners.delete(callback);
      },
      onStreamEvent: (callback: (event: StreamEventEnvelope) => void) => {
        listeners.add(callback);
        return () => listeners.delete(callback);
      },
    },
  });
  return {
    listeners,
    workspaceListeners,
    emit(envelope: StreamEventEnvelope) {
      for (const listener of listeners) listener(envelope);
    },
  };
}

function sessionParams(sessionId: string) {
  return {
    sessionId,
    projectId: "project-1",
    projectPrimaryRoot: "/current-primary",
    projectPrimaryRootId: "current-primary",
    projectAuthorityVersion: "revision-1",
    noRepoCwd: null,
    allowProjectFallback: false,
  };
}

afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

describe("useSessionUiAuthority", () => {
  test("restores an explicitly unstarted conversation only after Main confirms no Session exists", async () => {
    ensureMiniDom();
    const missing = deferred<SessionWorkspaceAuthority>();
    let calls = 0;
    const host = streamHost(() => {
      calls += 1;
      return calls === 1 ? missing.promise : Promise.resolve(authority("session"));
    });
    const hook = await renderHook(() =>
      useSessionUiAuthority({ ...sessionParams("session"), pendingFirstRun: true }),
    );
    cleanup = hook.unmount;
    expect(hook.result.current.configurationAvailable).toBe(false);

    await act(async () => {
      // Match the error surface delivered by Electron's invoke transport.
      missing.reject(
        new Error(
          "Error invoking remote method 'workspace:authority': Error: unknown session: session",
        ),
      );
      await flushMicrotasks();
    });
    expect(hook.result.current.configurationTarget).toEqual({ projectId: "project-1" });
    expect(hook.result.current.retryWorkspaceAuthority).toBeUndefined();
    expect(hook.result.current.configurationAvailable).toBe(true);
    expect(hook.result.current.workspaceRoot).toBe("/current-primary");

    await act(async () => {
      host.emit({
        sessionId: "session",
        event: { type: "session_started", sessionId: "session", promptTokens: 0 },
      });
      await flushMicrotasks();
    });
    expect(hook.result.current.configurationTarget).toEqual({ sessionId: "session" });
    expect(hook.result.current.workspaceRoot).toBe("/roots/session");
  });

  test.each([
    [
      "corrupt state",
      new Error("session exists but has no valid state — cannot perform workspace operations"),
    ],
    ["transport failure", new Error("IPC connection closed")],
  ])("does not restore a marked draft after %s", async (_label, error) => {
    ensureMiniDom();
    streamHost(async () => {
      throw error;
    });
    const hook = await renderHook(() =>
      useSessionUiAuthority({ ...sessionParams("session"), pendingFirstRun: true }),
    );
    cleanup = hook.unmount;
    expect(hook.result.current.configurationAvailable).toBe(false);
    expect(hook.result.current.workspaceRoot).toBeNull();
  });

  test("an authoritative removed root overrides an unstarted marker", async () => {
    ensureMiniDom();
    streamHost(async () => ({ ...authority("session"), rootStatus: "root_removed" }));
    const hook = await renderHook(() =>
      useSessionUiAuthority({ ...sessionParams("session"), pendingFirstRun: true }),
    );
    cleanup = hook.unmount;
    expect(hook.result.current.rootStatus).toBe("root_removed");
    expect(hook.result.current.configurationAvailable).toBe(false);
    expect(hook.result.current.workspaceRoot).toBeNull();
  });

  test.each([
    ["explicitly unstarted", { pendingFirstRun: true }, true],
    ["legacy without engine binding", {}, false],
    ["already bound", { pendingFirstRun: true, engineSessionId: "session" }, false],
  ])(
    "restores configuration only for an unbound marked conversation: %s",
    async (_label, fields, available) => {
      ensureMiniDom();
      streamHost(async () => {
        throw new Error("unknown session: session");
      });
      const summary: SessionSummary = {
        id: "session",
        title: "New conversation",
        createdAt: 1,
        updatedAt: 1,
        ...fields,
      };
      const hook = await renderHook(() =>
        useActiveSessionUiAuthority({
          activeProject: {
            id: "project-1",
            name: "Project",
            path: "/current-primary",
            primaryRootId: "primary",
            roots: [{ id: "primary", name: "Primary", path: "/current-primary", addedAt: 1 }],
            addedAt: 1,
          },
          activeProjectId: "project-1",
          activeSessionId: "session",
          sessions: [summary],
          noRepoCwd: null,
          locallyCreatedSessionIds: { current: new Set<string>() },
        }),
      );
      cleanup = hook.unmount;
      expect(hook.result.current.sessionUiAuthority.configurationAvailable).toBe(available);
      expect(hook.result.current.sessionUiAuthority.workspaceRoot).toBe(
        available ? "/current-primary" : null,
      );
    },
  );

  test("recovers an initially unknown Session when its top-level run starts", async () => {
    ensureMiniDom();
    const persisted = deferred<SessionWorkspaceAuthority>();
    let calls = 0;
    const host = streamHost(() => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error("unknown session")) : persisted.promise;
    });
    const hook = await renderHook(() => useSessionUiAuthority(sessionParams("session")));
    cleanup = hook.unmount;

    expect(hook.result.current.rootStatus).toBe("unavailable");
    expect(hook.result.current.rootStatusMessage).toBe("unknown session");
    expect(hook.result.current.configurationAvailable).toBe(false);

    await act(async () => {
      host.emit({
        sessionId: "session",
        event: { type: "session_started", sessionId: "session", promptTokens: 0 },
      });
      await flushMicrotasks();
    });
    expect(calls).toBe(2);
    expect(hook.result.current.rootStatus).toBe("unavailable");

    await act(async () => {
      persisted.resolve(authority("session"));
      await flushMicrotasks();
    });
    expect(hook.result.current.rootStatus).toBe("ok");
    expect(hook.result.current.configurationAvailable).toBe(true);
    expect(hook.result.current.workspaceRoot).toBe("/roots/session");
  });

  test("ignores other Sessions, ordinary stream deltas and sub-agent start events", async () => {
    ensureMiniDom();
    let calls = 0;
    const host = streamHost(async () => {
      calls += 1;
      return authority("session");
    });
    const hook = await renderHook(() => useSessionUiAuthority(sessionParams("session")));
    cleanup = hook.unmount;
    expect(host.listeners.size).toBe(1);

    await act(async () => {
      host.emit({
        sessionId: "other-session",
        event: { type: "session_started", sessionId: "session", promptTokens: 0 },
      });
      host.emit({
        sessionId: "session",
        event: { type: "session_started", sessionId: "child-session", promptTokens: 0 },
      });
      host.emit({
        sessionId: "session",
        event: { type: "text_delta", text: "working" },
      });
      host.emit({
        sessionId: "session",
        event: { type: "agent_start", agentId: "child", description: "child task" },
      });
      const childStart = {
        type: "session_started" as const,
        sessionId: "session",
        promptTokens: 0,
        agentId: "child",
      };
      host.emit({ sessionId: "session", event: childStart });
      await flushMicrotasks();
    });
    expect(calls).toBe(1);
    expect(hook.result.current.workspaceRoot).toBe("/roots/session");
  });

  test("a retry cannot query or overwrite a different Session after switching", async () => {
    ensureMiniDom();
    const retried = deferred<SessionWorkspaceAuthority>();
    const calls: string[] = [];
    streamHost(async (id) => {
      calls.push(id);
      if (calls.length === 1) throw new Error("offline");
      return id === "a" ? retried.promise : authority(id);
    });
    let id = "a";
    const hook = await renderHook(() => useSessionUiAuthority(sessionParams(id)));
    cleanup = hook.unmount;
    const retry = hook.result.current.retryWorkspaceAuthority!;
    const pending = retry();
    id = "b";
    await hook.rerender();
    await act(async () => {
      retried.resolve(authority("a"));
      await pending;
      await retry();
    });
    expect(calls).toEqual(["a", "a", "b"]);
    expect(hook.result.current.workspaceRoot).toBe("/roots/b");
    expect(hook.result.current.retryWorkspaceAuthority).toBeUndefined();
  });

  test("ignores an old subscription callback between a Session switch render and effect cleanup", async () => {
    ensureMiniDom();
    const calls: string[] = [];
    const host = streamHost(async (sessionId) => {
      calls.push(sessionId);
      return authority(sessionId);
    });
    let sessionId = "old-session";
    const hook = await renderHook(() => {
      const projection = useSessionUiAuthority(sessionParams(sessionId));
      useLayoutEffect(() => {
        if (sessionId !== "new-session") return;
        // Passive effect cleanup has not yet removed the old subscription.
        host.emit({
          sessionId: "old-session",
          event: { type: "session_started", sessionId: "old-session", promptTokens: 0 },
        });
      }, [sessionId]);
      return projection;
    });
    cleanup = hook.unmount;

    sessionId = "new-session";
    await hook.rerender();

    expect(calls).toEqual(["old-session", "new-session"]);
    expect(hook.result.current.workspaceRoot).toBe("/roots/new-session");
  });

  test("cleans stream subscriptions when switching Session and unmounting", async () => {
    ensureMiniDom();
    const oldRefresh = deferred<SessionWorkspaceAuthority>();
    const calls: string[] = [];
    const host = streamHost((sessionId) => {
      calls.push(sessionId);
      return calls.length === 2 ? oldRefresh.promise : Promise.resolve(authority(sessionId));
    });
    let sessionId = "old-session";
    const hook = await renderHook(() => useSessionUiAuthority(sessionParams(sessionId)));
    cleanup = hook.unmount;
    expect(host.listeners.size).toBe(1);

    await act(async () => {
      host.emit({
        sessionId: "old-session",
        event: { type: "session_started", sessionId: "old-session", promptTokens: 0 },
      });
      await flushMicrotasks();
    });
    sessionId = "new-session";
    await hook.rerender();
    expect(host.listeners.size).toBe(1);
    expect(hook.result.current.workspaceRoot).toBe("/roots/new-session");

    await act(async () => {
      host.emit({
        sessionId: "old-session",
        event: { type: "session_started", sessionId: "old-session", promptTokens: 0 },
      });
      oldRefresh.resolve(authority("stale-session"));
      await flushMicrotasks();
    });
    expect(calls).toEqual(["old-session", "old-session", "new-session"]);
    expect(hook.result.current.workspaceRoot).toBe("/roots/new-session");

    await hook.unmount();
    cleanup = null;
    expect(host.listeners.size).toBe(0);
    expect(host.workspaceListeners.size).toBe(0);
  });

  test("keeps a removed-root verdict distinct when a started run refreshes authority", async () => {
    ensureMiniDom();
    let calls = 0;
    const host = streamHost(async () => {
      calls += 1;
      return { ...authority("session"), rootStatus: "root_removed" };
    });
    const hook = await renderHook(() => useSessionUiAuthority(sessionParams("session")));
    cleanup = hook.unmount;
    await act(async () => {
      host.emit({
        sessionId: "session",
        event: { type: "session_started", sessionId: "session", promptTokens: 0 },
      });
      await flushMicrotasks();
    });
    expect(calls).toBe(2);
    expect(hook.result.current.rootStatus).toBe("root_removed");
    expect(hook.result.current.configurationAvailable).toBe(false);
    expect(hook.result.current.workspaceRoot).toBeNull();
  });

  test("does not let a stale authority response overwrite the newly selected Session", async () => {
    ensureMiniDom();
    const oldRequest = deferred<SessionWorkspaceAuthority>();
    const newRequest = deferred<SessionWorkspaceAuthority>();
    Object.assign(window, {
      codeshell: {
        getSessionWorkspaceAuthority: (sessionId: string) =>
          sessionId === "old-session" ? oldRequest.promise : newRequest.promise,
        onWorkspaceChanged: () => () => undefined,
      },
    });
    let sessionId = "old-session";
    const hook = await renderHook(() =>
      useSessionUiAuthority({
        sessionId,
        projectId: "project-1",
        projectPrimaryRoot: "/current-primary",
        projectPrimaryRootId: "current-primary",
        projectAuthorityVersion: "revision-1",
        noRepoCwd: null,
        allowProjectFallback: false,
      }),
    );
    cleanup = hook.unmount;

    sessionId = "new-session";
    await hook.rerender();
    await act(async () => {
      newRequest.resolve(authority("new-session"));
      await flushMicrotasks();
    });
    expect(hook.result.current.mainRootId).toBe("root-new-session");

    await act(async () => {
      oldRequest.resolve(authority("old-session"));
      await flushMicrotasks();
    });
    expect(hook.result.current.mainRootId).toBe("root-new-session");
    expect(hook.result.current.workspaceRoot).toBe("/roots/new-session");
  });

  test("masks an authority loaded for an older project authority version", async () => {
    ensureMiniDom();
    const oldRequest = deferred<SessionWorkspaceAuthority>();
    const newRequest = deferred<SessionWorkspaceAuthority>();
    const requests = [oldRequest, newRequest];
    Object.assign(window, {
      codeshell: {
        getSessionWorkspaceAuthority: () => requests.shift()!.promise,
        onWorkspaceChanged: () => () => undefined,
      },
    });
    let projectAuthorityVersion = "revision-1";
    const hook = await renderHook(() =>
      useSessionUiAuthority({
        sessionId: "session",
        projectId: "project-1",
        projectPrimaryRoot: "/current-primary",
        projectPrimaryRootId: "current-primary",
        projectAuthorityVersion,
        noRepoCwd: null,
        allowProjectFallback: false,
      }),
    );
    cleanup = hook.unmount;

    projectAuthorityVersion = "revision-2";
    await hook.rerender();
    expect(hook.result.current.rootStatus).toBe("loading");
    expect(hook.result.current.mainRootId).toBeNull();

    await act(async () => {
      oldRequest.resolve(authority("old-version"));
      await flushMicrotasks();
    });
    expect(hook.result.current.rootStatus).toBe("loading");
    expect(hook.result.current.mainRootId).toBeNull();

    await act(async () => {
      newRequest.resolve(authority("new-version"));
      await flushMicrotasks();
    });
    expect(hook.result.current.rootStatus).toBe("ok");
    expect(hook.result.current.mainRootId).toBe("root-new-version");
  });

  test("keeps same-target authority visible while workspace change refreshes it", async () => {
    ensureMiniDom();
    const refreshRequest = deferred<SessionWorkspaceAuthority>();
    let changed: ((event: { sessionId: string }) => void) | undefined;
    let calls = 0;
    Object.assign(window, {
      codeshell: {
        getSessionWorkspaceAuthority: () => {
          calls += 1;
          return calls === 1
            ? Promise.resolve(authority("before-refresh"))
            : refreshRequest.promise;
        },
        onWorkspaceChanged: (callback: (event: { sessionId: string }) => void) => {
          changed = callback;
          return () => {
            changed = undefined;
          };
        },
      },
    });
    const hook = await renderHook(() =>
      useSessionUiAuthority({
        sessionId: "session",
        projectId: "project-1",
        projectPrimaryRoot: "/current-primary",
        projectPrimaryRootId: "current-primary",
        projectAuthorityVersion: "revision-1",
        noRepoCwd: null,
        allowProjectFallback: false,
      }),
    );
    cleanup = hook.unmount;
    expect(hook.result.current.workspaceRoot).toBe("/roots/before-refresh");

    await act(async () => {
      changed?.({ sessionId: "session" });
      await flushMicrotasks();
    });
    expect(hook.result.current.workspaceRoot).toBe("/roots/before-refresh");

    await act(async () => {
      refreshRequest.resolve(authority("after-refresh"));
      await flushMicrotasks();
    });
    expect(hook.result.current.workspaceRoot).toBe("/roots/after-refresh");
  });
});

test("a directory registration supersedes an absent draft lookup even without a stream event", async () => {
  ensureMiniDom();
  const summary: SessionSummary = {
    id: "session", title: "draft", createdAt: 1, updatedAt: 1, pendingFirstRun: true,
  };
  let reads = 0;
  streamHost(async () => {
    if (++reads === 1) throw Error("unknown session: session");
    return authority("session");
  });
  const hook = await renderHook(() => useActiveSessionUiAuthority({
    activeProject: null,
    activeProjectId: null,
    activeSessionId: "session",
    sessions: [summary],
    noRepoCwd: "/draft",
    locallyCreatedSessionIds: { current: new Set<string>() },
  }));
  cleanup = hook.unmount;
  expect(hook.result.current.sessionUiAuthority.workspaceRoot).toBe("/draft");
  summary.pendingFirstRun = false;
  summary.engineSessionId = "session";
  summary.directory = { hostId: "host", sessionId: "session", createdAt: 1 } as SessionSummary["directory"];
  await hook.rerender();
  expect(hook.result.current.sessionUiAuthority.workspaceRoot).toBe("/roots/session");
  await hook.rerender();
  expect(reads).toBe(2);
});
