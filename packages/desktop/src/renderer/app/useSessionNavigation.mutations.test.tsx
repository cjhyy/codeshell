import { spyOn } from "bun:test";
import { workbenchDirectory as view } from "../workbenchDirectory";
import { useSessionIndices } from "./useSessionIndices";
import { directoryRow } from "../test-utils/directory.fixture";
import { directoryProject, seedDirectory } from "../test-utils/directory.fixture";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import React, { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { loadProjects, saveProjects, type TrackedProject } from "../projects";
import { type SessionIndex } from "../transcripts";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { ToastProvider } from "../ui/ToastProvider";
import { useSessionNavigation } from "./useSessionNavigation";

const project: TrackedProject = {
  id: "project-a",
  name: "A",
  path: "/workspace/a",
  roots: [{ id: "root-a", path: "/workspace/a", name: "A", addedAt: 1 }],
  primaryRootId: "root-a",
  addedAt: 1,
};

const index: SessionIndex = {
  sessions: [
    { id: "ui-1", engineSessionId: "ui-1", title: "First", createdAt: 1, updatedAt: 2 },
    { id: "ui-2", title: "Second", createdAt: 1, updatedAt: 1 },
  ],
  activeSessionId: "ui-1",
};

describe("sidebar project and session mutations", () => {
  let savedStorage: PropertyDescriptor | undefined;
  let savedBridge: PropertyDescriptor | undefined;
  let savedProjects: TrackedProject[];
  let calls: string[];
  let logs: Array<{ event: string; data: unknown }>;
  let bridge: Record<string, any>;
  let root: Root | null;
  let result: { current: ReturnType<typeof useHarness> };

  function useHarness() {
    const [projects, setProjects] = useState<TrackedProject[]>([project]);
    const { sessionIndices } = useSessionIndices();
    const [activeProjectId, setActiveProjectId] = useState<string | null>(project.id);
    const activeBucketRef = useRef("");
    const navigation = useSessionNavigation({
      projects,
      setProjects,
      activeProjectId,
      setActiveProjectId,
      sessionIndices,
      setCollapsedProjects: () => {},
      setUnreadBuckets: () => {},
      setPermissionOverrides: () => {},
      setModelOverrides: () => {},
      setGoalOverrides: () => {},
      panelByBucket: {},
      setPanelByBucket: () => {},
      activeBucketRef,
      setView: () => {},
      onOpenTrace: () => {},
    });
    return { ...navigation, projects, sessionIndices };
  }

  async function mount(): Promise<void> {
    result = { current: undefined as unknown as ReturnType<typeof useHarness> };
    function Host(): null {
      result.current = useHarness();
      return null;
    }
    root = createRoot(document.createElement("div"));
    await act(async () => {
      root?.render(
        <ToastProvider>
          <Host />
        </ToastProvider>,
      );
      await flushMicrotasks();
    });
  }

  const errorToasts = () => logs.filter((entry) => entry.event === "ui.toast.error");

  beforeEach(() => {
    ensureMiniDom();
    savedStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    savedBridge = Object.getOwnPropertyDescriptor(window, "codeshell");
    savedProjects = loadProjects();
    const values = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
    });
    saveProjects([project]);
    view.disconnect();
    view.publish(index.sessions.map((s) => directoryRow(s.id, project.id)));
    view.select(project.id, "ui-1");
    spyOn(view, "meta").mockImplementation(async (projectId, id, patch) => {
      if (patch.archived) await bridge.releaseSessionWorkspace(id);
      await bridge.setSessionArchived(id, patch.archived);
      view.edit(projectId, id, (row) => ({
        ...row,
        archived: patch.archived,
        directory: { ...directoryRow(id, project.id), archivedAt: patch.archived ? 3 : undefined },
      }));
    });
    calls = [];
    logs = [];
    bridge = {
      log: (event: string, data: unknown) => logs.push({ event, data }),
      releaseSessionWorkspace: async (id: string) => {
        calls.push(`release:${id}`);
        return { sessionId: id, ok: true, status: "released" };
      },
      setSessionArchived: async (id: string, archived: boolean) => {
        calls.push(`archive:${id}:${archived}`);
      },
      deleteSession: async (id: string) => {
        calls.push(`delete:${id}`);
      },
      projectRegistry: {
        remove: async (id: string) => {
          calls.push(`remove:${id}`);
        },
        rename: async (id: string, name: string) => {
          calls.push(`rename:${id}:${name}`);
        },
      },
    };
    Object.defineProperty(window, "codeshell", {
      configurable: true,
      writable: true,
      value: bridge,
    });
    root = null;
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
      await flushMicrotasks();
    });
    view.meta.mockRestore();
    view.disconnect();
    saveProjects(savedProjects);
    if (savedStorage) Object.defineProperty(globalThis, "localStorage", savedStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
    if (savedBridge) Object.defineProperty(window, "codeshell", savedBridge);
    else Reflect.deleteProperty(window, "codeshell");
  });

  test("removing a project detaches its Sessions before tombstoning the project authority", async () => {
    await mount();
    await act(async () => {
      await result.current.handleRemoveProject(project.id);
    });

    expect(calls).toEqual([
      "release:ui-1",
      "archive:ui-1:true",
      "release:ui-2",
      "archive:ui-2:true",
      `remove:${project.id}`,
    ]);
    expect(result.current.projects).toEqual([]);
    expect(directoryProject(project.id).sessions).toEqual([]);
  });

  test("a refused project removal keeps the project row and reports the failure", async () => {
    bridge.projectRegistry.remove = async () => {
      throw new Error("EACCES: permission denied");
    };
    await mount();
    await act(async () => {
      await result.current.handleRemoveProject(project.id);
    });

    expect(result.current.projects.map((item) => item.id)).toEqual([project.id]);
    // Core archived the Sessions before the refusal; the catalog matches it.
    expect(
      result.current.sessionIndices[project.id]!.sessions.every((session) => session.archived),
    ).toBe(true);
    expect(errorToasts()).toHaveLength(1);
    expect(JSON.stringify(errorToasts()[0]!.data)).toContain("EACCES");
  });
  test("a refused project rename restores the old name and reports the failure", async () => {
    bridge.projectRegistry.rename = async () => {
      throw new Error("EACCES: permission denied");
    };
    await mount();
    await act(async () => {
      await result.current.handleRenameProject(project.id, "Renamed");
    });

    expect(result.current.projects[0]!.displayName).toBeUndefined();
    expect(errorToasts()).toHaveLength(1);
    expect(JSON.stringify(errorToasts()[0]!.data)).toContain("EACCES");
  });

  test("a saved project rename keeps the new name", async () => {
    await mount();
    await act(async () => {
      await result.current.handleRenameProject(project.id, "Renamed");
    });

    expect(calls).toEqual([`rename:${project.id}:Renamed`]);
    expect(result.current.projects[0]!.displayName).toBe("Renamed");
    expect(errorToasts()).toEqual([]);
  });
  test("discarding a draft waits for Host cleanup and never issues an ordinary delete", async () => {
    view.addDraft(project.id, {
      id: "draft", title: "draft", createdAt: 3, updatedAt: 3, pendingFirstRun: true,
    }, false);
    bridge.sessionV3 = { discardDraft: async (id: string) => {
      calls.push("discard:" + id);
      if (calls.length === 1) throw Error("First input pending");
    } };
    await mount();
    const discard = () => act(async () => {
      await result.current.handleDeleteSession(project.id, "draft");
    });
    await discard();
    expect(directoryProject(project.id).sessions.some((s) => s.id === "draft")).toBe(true);
    await discard();
    expect(directoryProject(project.id).sessions.some((s) => s.id === "draft")).toBe(false);
    expect(calls).toEqual(["discard:draft", "discard:draft"]);
  });

  test("cancelling an unresolved-write warning keeps the row and the automation", async () => {
    view.edit(project.id, "ui-1", (row) => ({
      ...row,
      source: "automation",
      cronJobId: "cron",
      runStatus: "running",
      runId: "run",
    }));
    bridge.cancelAutomationRun = async () => {
      calls.push("cancel");
    };
    bridge.deleteRun = async () => {
      calls.push("remove-run");
    };
    bridge.deleteSession = async () => false;
    await mount();
    await act(async () => {
      await result.current.handleDeleteSession(project.id, "ui-1");
    });
    expect(calls).toEqual([]);
    expect(directoryProject(project.id).activeSessionId).toBe("ui-1");
    expect(directoryProject(project.id).sessions.map((row) => row.id)).toEqual(["ui-1", "ui-2"]);
    expect(errorToasts()).toEqual([]);
  });

  test("a failed sidebar delete keeps the Session row and reports the failure", async () => {
    bridge.deleteSession = async () => {
      throw new Error("EACCES: permission denied");
    };
    await mount();
    await act(async () => {
      await result.current.handleDeleteSession(project.id, "ui-1");
    });

    const ids = (value: SessionIndex) => value.sessions.map((session) => session.id);
    expect(ids(result.current.sessionIndices[project.id]!)).toEqual(["ui-1", "ui-2"]);
    expect(ids(directoryProject(project.id))).toEqual(["ui-1", "ui-2"]);
    expect(directoryProject(project.id).activeSessionId).toBe("ui-1");
    expect(errorToasts()).toHaveLength(1);
    expect(JSON.stringify(errorToasts()[0]!.data)).toContain("EACCES");
  });

  test("a sidebar delete removes the row once Main has deleted the Session", async () => {
    await mount();
    await act(async () => {
      await result.current.handleDeleteSession(project.id, "ui-1");
    });

    expect(calls).toEqual(["delete:ui-1"]);
    expect(
      result.current.sessionIndices[project.id]!.sessions.map((session) => session.id),
    ).toEqual(["ui-2"]);
    expect(errorToasts()).toEqual([]);
  });
  test("archiving hides the Session before the worker and Core finish", async () => {
    let releaseWorkspace!: () => void;
    bridge.releaseSessionWorkspace = (id: string) => {
      calls.push(`release:${id}`);
      return new Promise((resolve) => {
        releaseWorkspace = () => resolve({ sessionId: id, ok: true, status: "released" });
      });
    };
    await mount();
    let archived!: Promise<void>;
    await act(async () => {
      archived = result.current.handleArchiveSession(project.id, "ui-1", true);
      await flushMicrotasks();
    });

    const row = () =>
      result.current.sessionIndices[project.id]!.sessions.find((s) => s.id === "ui-1");
    expect(row()?.archived).toBe(true);
    expect(calls).toEqual(["release:ui-1"]);

    await act(async () => {
      releaseWorkspace();
      await archived;
    });
    expect(calls).toEqual(["release:ui-1", "archive:ui-1:true"]);
    expect(row()?.archived).toBe(true);
    expect(errorToasts()).toEqual([]);
  });

  test("restore waits for a pending archive release before clearing the Core marker", async () => {
    let release!: () => void;
    bridge.releaseSessionWorkspace = (id: string) => {
      calls.push(`release:${id}`);
      return new Promise((resolve) => {
        release = () => resolve({ sessionId: id, ok: true, status: "released" });
      });
    };
    await mount();
    let archived!: Promise<void>;
    let restored!: Promise<void>;
    await act(async () => {
      archived = result.current.handleArchiveSession(project.id, "ui-1", true);
      await flushMicrotasks();
      restored = result.current.handleRestoreArchivedSession(project.id, "ui-1");
      await flushMicrotasks();
    });
    expect(calls).toEqual(["release:ui-1"]);
    expect(directoryProject(project.id).sessions.find((s) => s.id === "ui-1")?.archived).toBe(true);
    await act(async () => {
      release();
      await Promise.all([archived, restored]);
    });
    expect(calls).toEqual(["release:ui-1", "archive:ui-1:true", "archive:ui-1:false"]);
    expect(directoryProject(project.id).sessions.find((s) => s.id === "ui-1")?.archived).toBe(
      false,
    );
  });

  test("a refused archive shows the Session again and reports the failure", async () => {
    bridge.setSessionArchived = async () => {
      throw new Error("EACCES: permission denied");
    };
    await mount();
    await act(async () => {
      await result.current.handleArchiveSession(project.id, "ui-1", true);
    });

    const row = () =>
      result.current.sessionIndices[project.id]!.sessions.find((s) => s.id === "ui-1");
    expect(row()?.archived).toBeFalsy();
    expect(
      directoryProject(project.id).sessions.find((s) => s.id === "ui-1")?.archived,
    ).toBeFalsy();
    expect(errorToasts()).toHaveLength(1);
  });

  test("a stale archive failure does not undo a newer restore", async () => {
    let failArchive!: () => void;
    bridge.setSessionArchived = (id: string, archived: boolean) => {
      calls.push(`archive:${id}:${archived}`);
      if (!archived) return Promise.resolve();
      return new Promise<void>((_resolve, reject) => {
        failArchive = () => reject(new Error("EACCES: permission denied"));
      });
    };
    await mount();
    let archived!: Promise<void>;
    await act(async () => {
      archived = result.current.handleArchiveSession(project.id, "ui-1", true);
      await flushMicrotasks();
    });
    let restored!: Promise<void>;
    await act(async () => {
      restored = result.current.handleRestoreArchivedSession(project.id, "ui-1");
      await flushMicrotasks();
    });
    await act(async () => {
      failArchive();
      await Promise.all([archived, restored]);
    });

    const row = result.current.sessionIndices[project.id]!.sessions.find((s) => s.id === "ui-1");
    expect(row?.archived).toBeFalsy();
    expect(calls).toEqual(["release:ui-1", "archive:ui-1:true", "archive:ui-1:false"]);
  });

  test("restoring an archived Session clears Core's archive marker before the catalog", async () => {
    seedDirectory(project.id, {
      ...index,
      sessions: index.sessions.map((session) => ({
        ...session,
        archived: true,
        directory: { ...directoryRow(session.id, project.id), archivedAt: 1 },
      })),
    });
    await mount();
    await act(async () => {
      await result.current.handleRestoreArchivedSession(project.id, "ui-1");
    });

    expect(calls).toEqual(["archive:ui-1:false"]);
    expect(directoryProject(project.id).sessions.find((s) => s.id === "ui-1")?.archived).toBe(
      false,
    );
  });

  test("a refused restore keeps the Session archived and reports the failure", async () => {
    seedDirectory(project.id, {
      ...index,
      sessions: index.sessions.map((session) => ({
        ...session,
        archived: true,
        directory: { ...directoryRow(session.id, project.id), archivedAt: 1 },
      })),
    });
    bridge.setSessionArchived = async () => {
      throw new Error("EACCES: permission denied");
    };
    await mount();
    await act(async () => {
      await result.current.handleRestoreArchivedSession(project.id, "ui-1");
    });

    expect(directoryProject(project.id).sessions.find((s) => s.id === "ui-1")?.archived).toBe(true);
    expect(errorToasts()).toHaveLength(1);
  });
});
