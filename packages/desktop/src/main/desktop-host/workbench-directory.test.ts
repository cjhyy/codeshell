import { test, expect } from "bun:test";
import type { SessionDirectoryEntry } from "@cjhyy/code-shell-core/session-v2";
import { workbenchContext } from "./workbench-directory.js";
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
