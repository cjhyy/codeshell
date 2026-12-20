import { test, expect } from "bun:test";
import {
  type SessionDirectoryEntry,
  sessionAccessRevoked,
} from "@cjhyy/code-shell-core/session-v2";
import { DirectoryError } from "@cjhyy/code-shell-host/session-v2";
import {
  readWorkbenchSnapshot,
  workbenchContext,
  workbenchDirectoryOperation,
} from "./workbench-directory.js";

test("a scoped workbench request never replays a revoked read when visibility changes", async () => {
  const revoked = new DirectoryError(sessionAccessRevoked, "revoked");
  let reads = 0;
  const operation = workbenchDirectoryOperation(
    {
      async directorySnapshot(authority, project) {
        expect(authority.key).toBe("desktop");
        expect(authority.principal).toBe("desktop");
        expect(project).toBe("p");
        reads++;
        throw revoked;
      },
    },
    (key, assertCurrent) => ({
      key,
      principal: key,
      assertCurrent,
      projects: async () => [],
      visible: () => true,
    }),
    () => reads,
    async () => {
      throw Error("No session can be captured after revocation");
    },
  );
  const grant = {
    requestId: "read",
    permit: new Int32Array(1),
    signal: new AbortController().signal,
    assertCurrent() {},
  };
  await expect(operation["session/workbenchDirectory"]({ projectId: "p" }, grant)).rejects.toBe(
    revoked,
  );
  expect(reads).toBe(1);
});

test("Main reauthorizes a snapshot once if the visibility revision changed during the read", async () => {
  let revision = 0;
  const revoked = new DirectoryError(sessionAccessRevoked, "revoked");
  const snapshot = () =>
    readWorkbenchSnapshot(
      async () => {
        if (++revision === 1) throw revoked;
        return ["visible"];
      },
      () => revision,
    );
  expect(await snapshot()).toEqual(["visible"]);
  expect(revision).toBe(2);
});

test("stable denial, repeated revocation and other errors propagate", async () => {
  const revoked = new DirectoryError(sessionAccessRevoked, "revoked");
  for (const [error, changes, expected] of [
    [revoked, false, 1],
    [revoked, true, 2],
    [new DirectoryError(-32012, "busy"), true, 1],
  ] as const) {
    let reads = 0;
    await expect(
      readWorkbenchSnapshot(
        async () => {
          reads++;
          throw error;
        },
        () => (changes ? reads : 0),
      ),
    ).rejects.toBe(error);
    expect(reads).toBe(expected);
  }
});

const row = { projectId: "p", sessionId: "s", createdAt: 10 } as SessionDirectoryEntry;
const scope = { projectId: "p", sessionId: "s" };
test("only the current, authorized incarnation receives its private brief", async () => {
  const state = { startedAt: 10, sessionBrief: "team" };
  let reads = 0,
    revoked = false;
  const load = (rows: SessionDirectoryEntry[], projectId = "p", sessionId?: string) =>
    workbenchContext(
      rows,
      { projectId, sessionId },
      async () => ({
        assertCurrent() {
          if (revoked) throw Error("revoked");
        },
      }),
      () => {
        reads++;
        return state;
      },
    );
  expect(await load([row])).toEqual({ rows: [row] });
  expect((await load([row], "another", "s")).brief).toBeUndefined();
  expect((await load([{ ...row, archivedAt: 2 }], "p", "s")).brief).toBeUndefined();
  expect(reads).toBe(0);
  expect((await load([row], scope.projectId, scope.sessionId)).brief).toBe("team");
  state.startedAt++;
  expect((await load([row], "p", "s")).brief).toBeUndefined();
  revoked = true;
  await expect(load([row], "p", "s")).rejects.toThrow("revoked");
});
