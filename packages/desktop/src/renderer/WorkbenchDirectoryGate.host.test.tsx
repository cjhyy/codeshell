import { expect, test } from "bun:test";
import React, { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { projectHost, until } from "../main/desktop-host/project-host.fixture";
import { historyPorts } from "../main/desktop-host/session-history-ports.fixture";
import { getProjectStore } from "../main/project-store";
import type { LocalProject } from "../preload/project-authority-types";
import { useProjectRegistrySync } from "./app/useProjectRegistrySync";
import { ensureMiniDom } from "./test-utils/renderHook";
import { WorkbenchDirectoryGate } from "./WorkbenchDirectoryGate";
import { workbenchDirectory as directory } from "./workbenchDirectory";

ensureMiniDom();
const ports = historyPorts();
const { host } = projectHost(ports);
type Fixture = Awaited<ReturnType<typeof ports.fixture>>;
type Hooks = NonNullable<Parameters<typeof host>[1]>;

/** Two projects in a mounted workbench, over the real Host, port, client and gate. */
async function workbench(hooks: Hooks = {}) {
  const open = await ports.fixture();
  const other = await ports.fixture();
  open.turn("one", "open answer");
  other.turn("one", "other answer");
  let broadcast: ((projects: LocalProject[]) => void) | undefined;
  const h = await host([open, other], { ...hooks, registry: (projects) => broadcast?.(projects) });
  const { client, desktop } = await h.workbench();
  const before = Object.getOwnPropertyDescriptor(window, "codeshell");
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: {
      sessionV3: desktop.sessionV3,
      workbenchSlot: "fixture",
      log() {},
      projectRegistry: {
        list: () => getProjectStore().list(),
        beginLegacyMigration: async () => ({ completed: true }),
        onChanged(listener: typeof broadcast) {
          broadcast = listener;
          return () => (broadcast = undefined);
        },
      },
    },
  });
  const lifecycle: string[] = [];
  function Workbench() {
    useProjectRegistrySync({
      setProjects() {},
      setActiveProjectId() {},
      setPermissionOverrides() {},
      setModelOverrides() {},
      setGoalOverrides() {},
    });
    useEffect(() => {
      lifecycle.push("mount");
      return () => void lifecycle.push("close");
    }, []);
    return <div>workbench</div>;
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  ports.cleanup.push(async () => {
    await act(async () => root.unmount());
    document.body.removeChild(container);
    directory.disconnect();
    if (before) Object.defineProperty(window, "codeshell", before);
    else Reflect.deleteProperty(window, "codeshell");
  });
  const settle = (done: () => boolean) => act(() => until(done));
  const listed = ({ scope }: Fixture) =>
    directory.project(scope.projectId).sessions.map((s) => s.id);
  await act(async () =>
    root.render(
      <WorkbenchDirectoryGate>
        <Workbench />
      </WorkbenchDirectoryGate>,
    ),
  );
  await settle(() => listed(open).length > 0 && listed(other).length > 0);
  const text = async ({ scope }: Fixture) => {
    const view = await act(() => client.open(scope.sessionId));
    return JSON.stringify(view.state.items);
  };
  expect(await text(open)).toContain("open answer");
  const draft = ({ scope }: Fixture) => {
    const id = "draft-" + scope.sessionId;
    const row = { id, createdAt: 1, updatedAt: 1, title: "unsent", pendingFirstRun: true };
    act(() => void directory.addDraft(scope.projectId, row, false));
    return id;
  };
  /** Mounted once since the start, and usable: nothing covers or replaces it. */
  const usable = () => {
    expect(lifecycle).toEqual(["mount"]);
    expect((container.children[0] as HTMLElement).getAttribute("inert")).toBeNull();
    expect(container.children).toHaveLength(1);
  };
  const remove = ({ scope }: Fixture) =>
    act(() => h.change("projects/remove", { projectId: scope.projectId }));
  const add = ({ main }: Fixture) =>
    act(() => h.change("projects/createPicked", { pickedPath: main }));
  usable();
  return { ...h, open, other, client, settle, listed, text, draft, usable, remove, add };
}

for (const change of ["remove", "view only"])
  test(`"${change}" on another project leaves the workbench as it was`, async () => {
    const w = await workbench();
    const { sessionId } = w.open.scope;
    const view = w.client.current;
    const draft = w.draft(w.open);
    if (change === "remove") await w.remove(w.other);
    else await act(() => w.change("trust/set", { path: w.other.main, level: "untrusted" }));
    await w.settle(() => w.listed(w.other).length === 0);
    expect(w.listed(w.other)).toEqual([]);
    expect(w.listed(w.open)).toEqual([draft, sessionId]);
    expect(w.client.current).toBe(view);
    expect(JSON.stringify(view?.state.items)).toContain("open answer");
    w.usable();
  });

test("removing the open project takes only its Sessions, and adding it again brings them back", async () => {
  const w = await workbench();
  const { sessionId } = w.open.scope;
  const kept = w.draft(w.other);
  w.draft(w.open);
  await w.remove(w.open);
  await w.settle(() => w.listed(w.open).length === 0);
  expect(w.listed(w.open)).toEqual([]);
  expect(w.client.current).toBeUndefined();
  expect(w.listed(w.other)).toEqual([kept, w.other.scope.sessionId]);
  expect(await w.text(w.other)).toContain("other answer");
  w.usable();

  await w.add(w.open);
  await w.settle(() => w.listed(w.open).length > 0);
  expect(w.listed(w.open)).toEqual([sessionId]);
  expect(await w.text(w.open)).toContain("open answer");
  expect(w.listed(w.other)).toEqual([kept, w.other.scope.sessionId]);
  w.usable();
});

test("a project added again while the list of its removal is still read comes back", async () => {
  let gate: Promise<void> | undefined;
  let waiting = 0;
  const w = await workbench({
    async projects(id) {
      if (!gate || id !== undefined) return;
      waiting++;
      await gate;
    },
  });
  const { sessionId } = w.open.scope;
  const release = Promise.withResolvers<void>();
  gate = release.promise;
  await w.remove(w.open);
  await w.settle(() => waiting > 0 && w.client.isRevoked(sessionId));
  expect(waiting).toBe(1);
  await w.add(w.open);
  gate = undefined;
  release.resolve();
  // The client knows it is back a moment before the workbench shows its row.
  await w.settle(() => !w.client.isRevoked(sessionId) && w.listed(w.open).length > 0);
  expect(w.listed(w.open)).toEqual([sessionId]);
  expect(await w.text(w.open)).toContain("open answer");
  w.usable();
});
