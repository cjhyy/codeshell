import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskInboxBackgroundEntry } from "../task-inbox/task-inbox-sources.js";
import { workbenchRoomActions, type WorkbenchRoomCall } from "../../host/rooms/workbench.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "linked-observation-ipc-")));
  roots.push(cwd);
  const source = { jobId: "job-1", sourceSessionId: "parent-1" };
  const job: TaskInboxBackgroundEntry = {
    kind: "job",
    jobKind: "drive-agent",
    jobId: source.jobId,
    sourceSession: { sessionId: source.sourceSessionId, shortId: "parent", current: true },
    description: "Delegated work",
    status: "running",
    startedAt: 1,
    cwd,
    cli: "codex",
    externalSessionId: "thread-1",
  };
  const calls = {
    open: [] as unknown[][],
    takeover: [] as unknown[][],
    tracked: [] as Array<[string, string]>,
    released: [] as string[],
    close: [] as string[],
  };
  let registered = false;
  let list = async (): Promise<TaskInboxBackgroundEntry[]> => [job];
  let local: TaskInboxBackgroundEntry[] = [];
  let requirePath = async (value: unknown): Promise<string> => {
    if (!registered || value !== cwd) throw new Error("path is not registered");
    return cwd;
  };
  const actions = workbenchRoomActions(
    {
      manager: {
        openLinkedSession: (...args) => {
          calls.open.push(args);
          return { roomId: "room-1", cwd, status: "observing", mode: "default" };
        },
        takeOverLinkedSession: async (...args) => {
          calls.takeover.push(args);
          return { roomId: "room-1", cwd, status: "running", mode: "default" };
        },
        close: (roomId) => {
          calls.close.push(roomId);
        },
      },
      opened: async (roomId: string, status: string) => {
        calls.tracked.push([roomId, status]);
      },
      modes: {
        cancelRequester(key: string) {
          calls.released.push(key);
        },
      },
      changed() {},
    } as unknown as Parameters<typeof workbenchRoomActions>[0],
    () => list(),
    () => {
      throw Error("no room input in this test");
    },
    { readLocal: () => local, requirePath: (value) => requirePath(value) },
  );
  function document(id: number, key: string) {
    let revoked = false;
    return {
      id,
      key,
      assertCurrent() {
        if (revoked) throw Error("window was closed");
      },
      destroy() {
        revoked = true;
        actions.release(key);
      },
    };
  }
  const owner = document(10, "desktop:10");
  const invoke = (action: WorkbenchRoomCall, caller = owner) => actions.run(action, caller);
  const target = { sessionId: "thread-1", cwd, kind: "codex" } as const;
  const roomId = "room-1";
  return {
    cwd,
    source,
    job,
    owner,
    document,
    actions,
    calls,
    invoke,
    setRegistered: (value: boolean) => (registered = value),
    setList: (value: typeof list) => (list = value),
    setLocal: (value: TaskInboxBackgroundEntry[]) => (local = value),
    setRequirePath: (value: typeof requirePath) => (requirePath = value),
    open: (caller = owner) => invoke({ op: "linked", ...target, source }, caller),
    takeOver: () => invoke({ op: "takeOver", roomId, ...target }),
  };
}

describe("linked session observation in Host", () => {
  test("opens a retained delegation when the worker cannot answer without granting takeover", async () => {
    const f = await fixture();
    f.setLocal([{ ...f.job, status: "unknown", canCancel: false }]);
    f.setList(async () => {
      throw new Error("Worker is busy");
    });
    await expect(f.open()).resolves.toMatchObject({ status: "observing" });
    expect(f.calls.tracked).toEqual([["room-1", "observing"]]);
    await expect(f.takeOver()).rejects.toThrow("not registered");
    expect(f.calls.takeover).toEqual([]);
  });

  test("a project open starts tracking and an explicit takeover checks the project again", async () => {
    const f = await fixture();
    f.setRegistered(true);
    f.setList(async () => {
      throw new Error("project sessions do not need a delegation lookup");
    });
    await f.open();
    expect(f.calls.tracked).toEqual([["room-1", "observing"]]);
    await f.takeOver();
    expect(f.calls.takeover).toHaveLength(1);
    f.setRegistered(false);
    await expect(f.takeOver()).rejects.toThrow("not registered");
    expect(f.calls.takeover).toHaveLength(1);
  });

  test("a delegated observation requires an exact CLI tuple and grants no takeover", async () => {
    const f = await fixture();
    await f.open();
    await expect(f.takeOver()).rejects.toThrow("not registered");
    expect(f.calls.takeover).toEqual([]);
    await expect(
      f.invoke({ op: "linked", sessionId: "other", kind: "codex", cwd: f.cwd, source: f.source }),
    ).rejects.toThrow();
    expect(f.calls.tracked).toEqual([["room-1", "observing"]]);
  });

  test("releasing a document cancels its requests but the room remains open", async () => {
    const f = await fixture();
    await f.open();
    f.owner.destroy();
    expect(f.calls.released).toEqual(["desktop:10"]);
    expect(f.calls.close).toEqual([]);
    expect(f.calls.tracked).toHaveLength(1);
  });

  test("close and end both close the Host room and a reopen needs fresh authority", async () => {
    const f = await fixture();
    for (const op of ["close", "end"] as const) {
      f.setList(async () => [f.job]);
      await f.open();
      await f.invoke({ op, roomId: "room-1" });
      f.setList(async () => []);
      await expect(f.open()).rejects.toThrow();
    }
    expect(f.calls.close).toEqual(["room-1", "room-1"]);
    expect(f.calls.tracked).toHaveLength(2);
  });

  test("a delayed open cannot retain a grant after its window was destroyed", async () => {
    const f = await fixture();
    let release!: (jobs: TaskInboxBackgroundEntry[]) => void;
    let started!: () => void;
    const reachedList = new Promise<void>((resolve) => (started = resolve));
    f.setList(() => {
      started();
      return new Promise((resolve) => (release = resolve));
    });
    const opening = f.open();
    await reachedList;
    f.owner.destroy();
    release([f.job]);
    await expect(opening).rejects.toThrow("window was closed");
    expect(f.calls.released).toEqual(["desktop:10"]);
    expect(f.calls.open).toEqual([]);
    expect(f.calls.tracked).toEqual([]);
  });

  test("a delayed project authorization cannot start a watcher after window destruction", async () => {
    const f = await fixture();
    let release!: (cwd: string) => void;
    f.setRequirePath(() => new Promise((resolve) => (release = resolve)));
    const opening = f.open();
    f.owner.destroy();
    release(f.cwd);
    await expect(opening).rejects.toThrow("window was closed");
    expect(f.calls.tracked).toEqual([]);
  });

  test("a replacement window must revalidate the delegation on reopen", async () => {
    const f = await fixture();
    await f.open();
    f.owner.destroy();
    const replacement = f.document(10, "desktop:10:replacement");
    f.setList(async () => []);
    await expect(f.open(replacement)).rejects.toThrow();
    expect(f.calls.tracked).toHaveLength(1);
    f.setList(async () => [f.job]);
    await f.open(replacement);
    expect(f.calls.tracked).toHaveLength(2);
  });
});
