import { test, expect } from "bun:test";
import {
  type SessionDirectoryEntry,
  sessionAccessRevoked,
} from "@cjhyy/code-shell-core/session-v2";
import { DirectoryError } from "@cjhyy/code-shell-host/session-v2";
import { workbenchContext, workbenchDirectoryOperation } from "./workbench-directory.js";

test("a scoped workbench request never replays a revoked read", async () => {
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
